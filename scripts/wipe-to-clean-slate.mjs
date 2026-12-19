// Reviewable Data-Wipe Script
// Destructive and irreversible in production. Do NOT run without explicit
// verification. This script requires:
//   1. Explicit --preserve-uid and --preserve-email CLI args (or PRESERVED_UID / PRESERVED_EMAIL env vars)
//   2. --confirm CLI flag (dry-run by default)
//   3. Interactive prompt asking the user to type "DELETE EVERYTHING"
//
// Usage:
//   node scripts/wipe-to-clean-slate.mjs --preserve-uid=<uid> --preserve-email=<email>
//   node scripts/wipe-to-clean-slate.mjs --preserve-uid=<uid> --preserve-email=<email> --confirm

import { initializeApp, getApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { getDatabase } from 'firebase-admin/database';
import { getStorage } from 'firebase-admin/storage';
import { existsSync, readFileSync } from 'fs';
import { createInterface } from 'readline';

function getArg(flag) {
  const prefix = `${flag}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function printUsage() {
  console.log(`Usage:
  node scripts/wipe-to-clean-slate.mjs --preserve-uid=<uid> --preserve-email=<email> [--confirm]

Required (CLI args or env vars):
  --preserve-uid=...    (or PRESERVED_UID)    Executive UID to keep intact
  --preserve-email=...  (or PRESERVED_EMAIL)  Executive email to cross-verify

Options:
  --confirm             Execute deletion after interactive confirmation (dry-run by default)
  --help                Show this help message
`);
}

let adminInitialized = false;
let firestore, auth, database, storage, storageBucket;

function resolveStorageBucket() {
  const app = getApp();
  if (app.options.storageBucket) return app.options.storageBucket;
  const fromEnv = process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  if (fromEnv) return fromEnv;
  return null;
}

function resolveDatabaseUrl() {
  const fromEnv = process.env.FIREBASE_DATABASE_URL || process.env.NEXT_PUBLIC_FIREBASE_DATABASE_URL;
  if (fromEnv) return fromEnv;
  console.error(
    'ERROR: No Realtime Database URL configured. Set FIREBASE_DATABASE_URL or ' +
    'NEXT_PUBLIC_FIREBASE_DATABASE_URL to your project RTDB URL (e.g. ' +
    'https://<project>-default-rtdb.firebaseio.com) before running this script.'
  );
  process.exit(1);
}

function loadOptionalServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (raw) return JSON.parse(raw);
  const pathFromEnv = process.env.SERVICE_ACCOUNT_PATH;
  if (pathFromEnv && existsSync(pathFromEnv)) return JSON.parse(readFileSync(pathFromEnv, 'utf-8'));
  if (existsSync('service-account.json')) return JSON.parse(readFileSync('service-account.json', 'utf-8'));
  return null;
}

function ensureAdminInitialized() {
  if (adminInitialized) return;
  try {
    const databaseUrl = resolveDatabaseUrl();
    const sa = loadOptionalServiceAccount();
    if (sa) {
      if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
      initializeApp({ credential: cert(sa), databaseURL: databaseUrl });
    } else {
      initializeApp({ databaseURL: databaseUrl });
    }
    firestore = getFirestore();
    auth = getAuth();
    database = getDatabase();
    storage = getStorage();
    storageBucket = resolveStorageBucket();
    adminInitialized = true;
    console.log('Firebase Admin SDK initialized.');
  } catch (e) {
    console.error('Failed to initialize Firebase Admin SDK:', e);
    process.exit(1);
  }
}

function cliPrompt(query) {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(query, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function listAllCollections(db) {
  const collections = await db.listCollections();
  return collections.map((c) => c.id);
}

async function listAllStorageFiles(bucket) {
  const files = [];
  let pageToken;
  for (;;) {
    const options = { autoPaginate: false, maxResults: 1000 };
    if (pageToken) options.pageToken = pageToken;
    const [page, nextQuery] = await bucket.getFiles(options);
    files.push(...page);
    const nextToken = nextQuery && nextQuery.pageToken ? nextQuery.pageToken : null;
    if (!nextToken || nextToken === pageToken) break;
    pageToken = nextToken;
  }
  return files;
}

async function main() {
  if (hasFlag('--help') || hasFlag('-h')) {
    printUsage();
    process.exit(0);
  }

  const preservedUid = getArg('--preserve-uid') || process.env.PRESERVED_UID;
  const preservedEmailRaw = getArg('--preserve-email') || process.env.PRESERVED_EMAIL;
  const preservedEmail = preservedEmailRaw ? preservedEmailRaw.trim().toLowerCase() : '';

  if (!preservedUid || !preservedEmail) {
    console.error('ERROR: Both --preserve-uid (or PRESERVED_UID) and --preserve-email (or PRESERVED_EMAIL) are required.');
    printUsage();
    process.exit(1);
  }

  ensureAdminInitialized();

  const isConfirmMode = hasFlag('--confirm') && !hasFlag('--dry-run');
  const isDryRun = !isConfirmMode;

  console.log('=== Data-Wipe Script ===');
  console.log(`Mode: ${isConfirmMode ? 'CONFIRM (will delete)' : 'DRY-RUN (safe, no deletion)'}`);
  console.log(`Preserved Executive UID: ${preservedUid} (${preservedEmail})`);
  console.log('');

  console.log('--- Step 1: Verifying preserved Executive account ---');
  try {
    const authUser = await auth.getUser(preservedUid);
    if ((authUser.email || '').toLowerCase() !== preservedEmail) {
      console.error(`ERROR: Auth user ${preservedUid} has email "${authUser.email}", expected "${preservedEmail}". Aborting.`);
      process.exit(1);
    }

    const userDoc = await firestore.collection('users').doc(preservedUid).get();
    if (!userDoc.exists) {
      console.error(`ERROR: Preserved UID ${preservedUid} does not exist in 'users' collection. Aborting. No deletion will occur.`);
      process.exit(1);
    }

    const userData = userDoc.data();
    if (userData.role !== 'executive') {
      console.error(`ERROR: Preserved UID ${preservedUid} has role='${userData.role}', expected 'executive'. Aborting. No deletion will occur.`);
      process.exit(1);
    }

    console.log(`Verified: UID ${preservedUid} (${authUser.email}) exists with role='executive'.`);
  } catch (err) {
    console.error(`ERROR: Failed to verify preserved Executive account: ${err}`);
    process.exit(1);
  }

  console.log('');
  console.log('--- Step 2: Enumerating Firestore collections ---');
  const collectionPaths = await listAllCollections(firestore);

  let totalFirestoreDocs = 0;
  for (const collPath of collectionPaths) {
    try {
      const col = firestore.collection(collPath);
      const docs = await col.get();
      const count = docs.size;
      totalFirestoreDocs += count;
      console.log(`  ${collPath}: ${count} docs`);
    } catch (e) {
      console.log(`  ${collPath}: ERROR - ${e.message}`);
    }
  }

  console.log(`Total Firestore documents: ${totalFirestoreDocs}`);
  console.log('');

  console.log('--- Step 3: Counting Auth users ---');
  const authUsers = [];
  let pageToken;
  try {
    do {
      const page = await auth.listUsers(1000, pageToken);
      authUsers.push(...page.users);
      pageToken = page.pageToken;
    } while (pageToken);
  } catch (e) {
    console.error(`ERROR listing auth users: ${e.message}`);
  }

  const authUsersToDelete = authUsers.filter((u) => u.uid !== preservedUid).length;
  console.log(`Auth users total: ${authUsers.length} (${authUsersToDelete} to delete, 1 preserved)`);
  console.log('');

  console.log('--- Step 4: Counting RTDB top-level nodes ---');
  let rtdbTopNodes = 0;
  try {
    const presenceRef = database.ref('presence');
    const presenceSnap = await presenceRef.get();
    if (presenceSnap.exists()) {
      rtdbTopNodes = presenceSnap.numChildren();
      console.log(`  Presence nodes: ${rtdbTopNodes}`);
    } else {
      console.log('  No presence nodes found');
    }
  } catch (e) {
    console.log(`  Error counting RTDB nodes: ${e.message}`);
  }
  console.log('');

  console.log('--- Step 5: Counting Storage files ---');
  let storageFiles = 0;
  if (storageBucket) {
    try {
      const bucket = storage.bucket(storageBucket);
      const files = await listAllStorageFiles(bucket);
      storageFiles = files.length;
      console.log(`  Storage files: ${storageFiles}`);
    } catch (e) {
      console.log(`  Error counting storage files: ${e.message}`);
    }
  } else {
    console.log('  Storage: not provisioned for this project (Spark/free-tier, no bucket configured) — skipping.');
  }
  console.log('');

  const totalDeleted = totalFirestoreDocs + authUsersToDelete + rtdbTopNodes + storageFiles;
  console.log('=== WIPE SUMMARY ===');
  console.log(`Firestore documents:  ${totalFirestoreDocs} (would delete)`);
  console.log(`Auth users to delete: ${authUsersToDelete} (would delete, 1 preserved)`);
  console.log(`RTDB top-level nodes: ${rtdbTopNodes} (would delete)`);
  console.log(`Storage files:        ${storageFiles} (would delete)`);
  console.log(`TOTAL items to delete: ${totalDeleted}`);
  console.log('');

  if (isDryRun) {
    console.log('DRY-RUN MODE: No items will be deleted. Exiting.');
    console.log('Run with --confirm to actually perform deletion.');
    process.exit(0);
  }

  console.log('--- TWO-LAYER SAFETY ---');
  console.log('Layer 1: --confirm flag is present.');
  console.log('Layer 2: You must type "DELETE EVERYTHING" at the prompt below.');
  console.log('');

  const confirmation = await cliPrompt(
    'WARNING: This will PERMANENTLY delete ALL data associated with Knowledge Arena except the preserved Executive account.\n' +
    'Type "DELETE EVERYTHING" to confirm, or anything else to abort: '
  );

  if (confirmation !== 'DELETE EVERYTHING') {
    console.log('Aborted: Confirmation string did not match. No data deleted.');
    process.exit(0);
  }

  console.log('');
  console.log('--- PROCEEDING WITH DELETION ---');

  console.log('--- Deleting Firestore documents ---');
  for (const collPath of collectionPaths) {
    try {
      const col = firestore.collection(collPath);
      const docs = await col.get();
      const deletePromises = docs.docs
        .filter((d) => d.id !== preservedUid)
        .map((d) => firestore.recursiveDelete(d.ref));
      const results = await Promise.allSettled(deletePromises);
      const deletedCount = results.filter((r) => r.status === 'fulfilled').length;
      const failedCount = results.filter((r) => r.status === 'rejected').length;
      console.log(`  ${collPath}: deleted ${deletedCount}, failed ${failedCount}`);
    } catch (e) {
      console.log(`  ${collPath}: ERROR - ${e.message}`);
    }
  }

  console.log('--- Deleting Auth users (except preserved) ---');
  for (const user of authUsers) {
    if (user.uid === preservedUid) {
      console.log(`  Skipping preserved user: ${user.uid}`);
      continue;
    }
    try {
      await auth.deleteUser(user.uid);
      console.log(`  Deleted Auth user: ${user.uid}`);
    } catch (e) {
      console.log(`  Failed to delete Auth user ${user.uid}: ${e.message}`);
    }
  }

  console.log('--- Wiping RTDB root ---');
  try {
    await database.ref().remove();
    console.log('  RTDB root wiped successfully.');
  } catch (e) {
    console.log(`  ERROR wiping RTDB root: ${e.message}`);
  }

  console.log('--- Deleting Storage files ---');
  if (storageBucket) {
    try {
      const bucket = storage.bucket(storageBucket);
      const files = await listAllStorageFiles(bucket);
      const deletePromises = files.map((f) => f.delete());
      const results = await Promise.allSettled(deletePromises);
      const deletedCount = results.filter((r) => r.status === 'fulfilled').length;
      const failedCount = results.filter((r) => r.status === 'rejected').length;
      console.log(`  Deleted ${deletedCount} storage files, failed ${failedCount} (of ${files.length} scanned)`);
    } catch (e) {
      console.log(`  ERROR deleting storage files: ${e.message}`);
    }
  } else {
    console.log('  Storage: not provisioned for this project (Spark/free-tier, no bucket configured) — skipping.');
  }

  console.log('');
  console.log('=== WIPE COMPLETE ===');
  try {
    const userDoc = await firestore.collection('users').doc(preservedUid).get();
    if (userDoc.exists && userDoc.data().role === 'executive') {
      console.log(`  UID ${preservedUid} intact with role='executive'.`);
    } else {
      console.log('  WARNING: Preserved account state unexpected!');
    }
  } catch (e) {
    console.log(`  ERROR checking preserved account: ${e.message}`);
  }

  console.log('All done. Review the output above carefully.');
  process.exit(0);
}

main().catch((err) => {
  console.error(`FATAL ERROR: ${err}`);
  process.exit(1);
});

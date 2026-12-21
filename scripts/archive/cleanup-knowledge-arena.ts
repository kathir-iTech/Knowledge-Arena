import { initializeApp, getApps, cert, type ServiceAccount } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth, type Auth, type UserRecord } from 'firebase-admin/auth';
import { readFileSync, existsSync } from 'fs';

const BATCH_SIZE = 500;
const AUTH_DELETE_CHUNK = 1000;
const DEFAULT_PRESERVED_DOMAINS = ['rplcompass.test'];

let db: FirebaseFirestore.Firestore;
let auth: Auth;

function getArg(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const found = process.argv.find(arg => arg.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

function parseCsvSet(raw: string | undefined, lower = true): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map(s => (lower ? s.trim().toLowerCase() : s.trim()))
      .filter(Boolean)
  );
}

function printUsage(): void {
  console.log(`Usage:
  npx tsx scripts/cleanup-knowledge-arena.ts --preserve-uid=<uid> --preserve-email=<email> [--confirm]

Required (CLI args or env vars):
  --preserve-uid=...     (or PRESERVED_UID)     Executive UID to keep intact
  --preserve-email=...   (or PRESERVED_EMAIL)   Executive email to cross-verify

Options:
  --preserve-domain=...  (or PRESERVED_DOMAINS) Additional comma-separated domains to preserve (rplcompass.test always kept)
  --confirm                                     Execute destructive cleanup (dry-run by default)
  --dry-run                                     Force dry-run mode
  --help                                        Show this help message
`);
}

function loadServiceAccount(): string {
  const fromEnv = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (fromEnv) return fromEnv;

  const pathFromEnv = process.env.SERVICE_ACCOUNT_PATH;
  if (pathFromEnv && existsSync(pathFromEnv)) {
    return readFileSync(pathFromEnv, 'utf-8');
  }

  const localPath = 'service-account.json';
  if (existsSync(localPath)) {
    return readFileSync(localPath, 'utf-8');
  }

  console.error('\nFATAL: No Firebase service account key found.');
  console.error('Provide it via FIREBASE_SERVICE_ACCOUNT_KEY, SERVICE_ACCOUNT_PATH, or service-account.json.\n');
  process.exit(1);
}

function initAdmin(): void {
  if (!getApps().length) {
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST) {
      initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'demo-quorena' });
    } else {
      const raw = loadServiceAccount();
      let parsed: Record<string, string>;
      try {
        parsed = JSON.parse(raw);
      } catch {
        console.error('\nFATAL: FIREBASE_SERVICE_ACCOUNT_KEY contains invalid JSON.\n');
        process.exit(1);
      }

      if (!parsed.private_key) {
        console.error('\nFATAL: Service account key missing private_key.\n');
        process.exit(1);
      }
      parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');

      try {
        initializeApp({ credential: cert(parsed as ServiceAccount) });
      } catch (e) {
        console.error('\nFATAL: Admin SDK initialization failed:', (e as Error).message, '\n');
        process.exit(1);
      }
    }
  }

  db = getFirestore();
  auth = getAuth();
}

function isProtectedAuthUser(
  user: UserRecord,
  preservedUid: string,
  preservedDomains: Set<string>,
): boolean {
  if (user.uid === preservedUid) return true;
  const email = (user.email || '').trim().toLowerCase();
  const domain = email.includes('@') ? email.split('@')[1] : '';
  return Boolean(domain && preservedDomains.has(domain));
}

async function getAllAuthUsers(): Promise<UserRecord[]> {
  const users: UserRecord[] = [];
  let nextPageToken: string | undefined;
  do {
    const result = await auth.listUsers(AUTH_DELETE_CHUNK, nextPageToken);
    users.push(...result.users);
    nextPageToken = result.pageToken;
  } while (nextPageToken);
  return users;
}

async function verifyPreservedAccount(preservedUid: string, preservedEmail: string): Promise<boolean> {
  console.log('\n--- Verifying Preserved Executive Account ---');

  try {
    const record = await auth.getUser(preservedUid);
    if ((record.email || '').toLowerCase() !== preservedEmail) {
      console.error(`ABORT: Preserved UID ${preservedUid} has email "${record.email}", expected "${preservedEmail}".`);
      return false;
    }
    console.log(`  Auth user: ${record.email} (${record.uid}) — verified`);
  } catch (e) {
    console.error(`ABORT: Preserved Auth user ${preservedUid} not found.`, (e as Error).message);
    return false;
  }

  try {
    const doc = await db.collection('users').doc(preservedUid).get();
    if (!doc.exists) {
      console.error(`ABORT: Firestore document users/${preservedUid} does not exist.`);
      return false;
    }
    const data = doc.data()!;
    if (data.role !== 'executive') {
      console.error(`ABORT: Firestore document users/${preservedUid} has role "${data.role}", expected "executive".`);
      return false;
    }
    console.log(`  Firestore doc: role=${data.role}, email=${data.email} — verified`);
  } catch (e) {
    console.error(`ABORT: Failed to read Firestore document users/${preservedUid}.`, (e as Error).message);
    return false;
  }

  console.log('  All checks passed — Executive account is safe.\n');
  return true;
}

async function countDocs(collectionPath: string): Promise<number> {
  const snap = await db.collection(collectionPath).limit(10000).get();
  return snap.size;
}

async function countQuizSubcollections(quizId: string): Promise<{ questions: number; submissions: number; participants: number; answerKeys: number }> {
  const base = `quizzes/${quizId}`;

  const questionsSnap = await db.collection(`${base}/questions`).limit(10000).get();
  const questions = questionsSnap.size;

  let submissions = 0;
  for (const qDoc of questionsSnap.docs) {
    const subSnap = await db.collection(`${base}/questions/${qDoc.id}/submissions`).limit(10000).get();
    submissions += subSnap.size;
  }

  const participantsSnap = await db.collection(`${base}/participants`).limit(10000).get();
  const answerKeysSnap = await db.collection(`${base}/answerKeys`).limit(10000).get();

  return { questions, submissions, participants: participantsSnap.size, answerKeys: answerKeysSnap.size };
}

async function deleteSubcollectionsRecursive(docRef: FirebaseFirestore.DocumentReference): Promise<number> {
  let total = 0;
  const collections = await docRef.listCollections();
  for (const col of collections) {
    const docs = await col.listDocuments();
    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
      const batch = db.batch();
      const chunk = docs.slice(i, i + BATCH_SIZE);
      for (const d of chunk) {
        total += await deleteSubcollectionsRecursive(d);
        batch.delete(d);
        total++;
      }
      await batch.commit();
    }
  }
  return total;
}

async function deleteAllDocsInCollection(collectionPath: string, exceptDocId?: string): Promise<number> {
  let totalDeleted = 0;
  const docs = await db.collection(collectionPath).listDocuments();
  for (let i = 0; i < docs.length; i += BATCH_SIZE) {
    const batch = db.batch();
    const chunk = docs.slice(i, i + BATCH_SIZE);
    for (const d of chunk) {
      if (d.id === exceptDocId) continue;
      totalDeleted += await deleteSubcollectionsRecursive(d);
      batch.delete(d);
      totalDeleted++;
    }
    await batch.commit();
  }
  return totalDeleted;
}

async function dryRunAuth(preservedUid: string, preservedDomains: Set<string>): Promise<void> {
  console.log('=== AUTHENTICATION USERS (DRY RUN) ===\n');
  const users = await getAllAuthUsers();
  console.log(`Total Auth users found: ${users.length}\n`);

  let preserved = 0;
  let toDelete = 0;

  for (const u of users) {
    if (isProtectedAuthUser(u, preservedUid, preservedDomains)) {
      console.log(`  PRESERVE: ${u.email || '(no email)'} (${u.uid})`);
      preserved++;
    } else {
      console.log(`  DELETE:   ${u.email || '(no email)'} (${u.uid})`);
      toDelete++;
    }
  }

  console.log(`\nSummary: ${toDelete} users to delete, ${preserved} preserved`);
}

async function dryRunFirestore(preservedUid: string, preservedEmail: string, preservedDomains: Set<string>): Promise<void> {
  console.log('\n=== FIRESTORE COLLECTIONS (DRY RUN) ===\n');

  const collections: { path: string; purpose: string; count: number; action: string }[] = [
    { path: 'users', purpose: 'User profiles', count: 0, action: 'DELETE (except Executive)' },
    { path: 'quizzes', purpose: 'Quiz/arena metadata', count: 0, action: 'DELETE ALL' },
    { path: 'executive_requests', purpose: 'Commander-to-Executive requests', count: 0, action: 'DELETE ALL' },
    { path: 'question_bank', purpose: 'Reusable executive-managed questions', count: 0, action: 'DELETE ALL' },
    { path: 'conversations', purpose: 'Messaging conversations', count: 0, action: 'DELETE ALL' },
    { path: 'notifications', purpose: 'System notifications', count: 0, action: 'DELETE ALL' },
    { path: 'auditLogs', purpose: 'Audit trail entries', count: 0, action: 'DELETE ALL' },
    { path: 'announcements', purpose: 'Broadcast announcements', count: 0, action: 'DELETE ALL' },
    { path: 'platform_settings', purpose: 'Global platform config (single doc)', count: 0, action: 'PRESERVE' },
  ];

  for (const col of collections) {
    col.count = await countDocs(col.path);
    console.log(`  ${col.path}: ${col.count} docs (${col.action})`);
  }

  const quizSnap = await db.collection('quizzes').get();
  const quizIds = quizSnap.docs.map(d => d.id);
  let totalQuizSub = 0;

  for (const quizId of quizIds) {
    const sub = await countQuizSubcollections(quizId);
    totalQuizSub += sub.questions + sub.submissions + sub.participants + sub.answerKeys;
  }

  const userSnap = await db.collection('users').get();
  const usersExceptExecutive = userSnap.docs.filter(d => d.id !== preservedUid).length;

  const authUsers = await getAllAuthUsers();
  const authToDelete = authUsers.filter(u => !isProtectedAuthUser(u, preservedUid, preservedDomains)).length;

  console.log('\n=== DRY RUN SUMMARY ===');
  console.log(`  Auth users to delete:     ${authToDelete}`);
  console.log(`  Auth users preserved:     ${authUsers.length - authToDelete} (incl. ${preservedEmail})`);
  console.log(`  Firestore user docs del:  ${usersExceptExecutive}`);
  console.log(`  Quizzes to delete:        ${quizIds.length}`);
  console.log(`  Quiz subcollections del:  ${totalQuizSub}`);
  console.log(`  Platform settings kept:   1 (global config)\n`);
}

async function executeAuthCleanup(preservedUid: string, preservedDomains: Set<string>): Promise<void> {
  console.log('\n=== DELETING AUTH USERS ===\n');
  const users = await getAllAuthUsers();
  const toDelete = users.filter(u => !isProtectedAuthUser(u, preservedUid, preservedDomains));
  console.log(`Found ${toDelete.length} Auth users to delete...`);

  const uids = toDelete.map(u => u.uid);
  for (let i = 0; i < uids.length; i += AUTH_DELETE_CHUNK) {
    const chunk = uids.slice(i, i + AUTH_DELETE_CHUNK);
    const result = await auth.deleteUsers(chunk);
    if (result.failureCount > 0) {
      console.warn(`  ${result.failureCount} deletions failed in chunk ${i / AUTH_DELETE_CHUNK + 1}`);
      for (const err of result.errors) {
        console.warn(`    ${err.index}: ${err.error.message}`);
      }
    }
    console.log(`  Deleted ${chunk.length - result.failureCount} users (chunk ${i / AUTH_DELETE_CHUNK + 1})`);
  }
  console.log('\nAuth cleanup complete.\n');
}

async function executeFirestoreCleanup(preservedUid: string): Promise<void> {
  console.log('=== DELETING FIRESTORE DATA ===\n');

  const collections = [
    'quizzes',
    'executive_requests',
    'question_bank',
    'conversations',
    'notifications',
    'auditLogs',
    'announcements',
  ];

  for (const col of collections) {
    const deleted = await deleteAllDocsInCollection(col);
    console.log(`  ${col}: deleted ${deleted} documents`);
  }

  const deletedUsers = await deleteAllDocsInCollection('users', preservedUid);
  console.log(`  users (except ${preservedUid}): deleted ${deletedUsers} documents\n`);
}

async function verifyCleanup(preservedUid: string, preservedEmail: string): Promise<void> {
  console.log('=== VERIFICATION ===\n');

  const execDoc = await db.collection('users').doc(preservedUid).get();
  if (!execDoc.exists) {
    console.error('FAIL: Executive Firestore document missing!');
  } else {
    const data = execDoc.data()!;
    console.log(`Firestore users/${preservedUid}: exists=${execDoc.exists}, role=${data.role}, email=${preservedEmail}`);
  }

  const otherUsers = await db.collection('users').get();
  console.log(`Total users collection docs: ${otherUsers.size} (expected 1)`);

  const quizzes = await db.collection('quizzes').get();
  console.log(`Quizzes: ${quizzes.size} (expected 0)\n`);
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const preservedUid = getArg('--preserve-uid') || process.env.PRESERVED_UID;
  const preservedEmailRaw = getArg('--preserve-email') || process.env.PRESERVED_EMAIL;
  const preservedEmail = preservedEmailRaw ? preservedEmailRaw.trim().toLowerCase() : '';
  const preservedDomains = new Set([
    ...DEFAULT_PRESERVED_DOMAINS,
    ...parseCsvSet(getArg('--preserve-domain') || process.env.PRESERVED_DOMAINS, true),
  ]);

  if (!preservedUid || !preservedEmail) {
    console.error('\nFATAL: Both --preserve-uid (or PRESERVED_UID) and --preserve-email (or PRESERVED_EMAIL) are required.\n');
    printUsage();
    process.exit(1);
  }

  const isConfirm = process.argv.includes('--confirm') && !process.argv.includes('--dry-run');
  const isDryRun = !isConfirm;

  console.log('==============================================');
  console.log('  Knowledge Arena — Database Cleanup Script');
  console.log(`  Mode: ${isDryRun ? 'DRY RUN (no changes)' : 'EXECUTE (--confirm)'}`);
  console.log(`  Preserved: ${preservedEmail} (${preservedUid})`);
  console.log(`  Preserved domains: ${Array.from(preservedDomains).join(', ')}`);
  console.log('==============================================\n');

  initAdmin();

  if (!(await verifyPreservedAccount(preservedUid, preservedEmail))) {
    console.error('Safety check failed. Aborting.\n');
    process.exit(1);
  }

  if (isDryRun) {
    await dryRunAuth(preservedUid, preservedDomains);
    await dryRunFirestore(preservedUid, preservedEmail, preservedDomains);
    console.log('\n==============================================');
    console.log('  DRY RUN COMPLETE — No data was modified.');
    console.log('  To execute: re-run with --confirm');
    console.log('==============================================\n');
  } else {
    console.log('\n*** EXECUTING DESTRUCTIVE CLEANUP ***\n');
    await executeAuthCleanup(preservedUid, preservedDomains);
    await executeFirestoreCleanup(preservedUid);
    await verifyCleanup(preservedUid, preservedEmail);
    console.log('\n==============================================');
    console.log('  CLEANUP COMPLETE');
    console.log('==============================================\n');
  }
}

main().catch((e) => {
  console.error('\nFATAL:', e instanceof Error ? e.message : String(e), '\n');
  process.exit(1);
});

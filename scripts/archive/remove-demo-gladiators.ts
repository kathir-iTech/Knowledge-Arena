import { initializeApp, getApps, cert, type ServiceAccount } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth, type Auth } from 'firebase-admin/auth';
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
  npx tsx scripts/remove-demo-gladiators.ts --preserve-uids=<uid1,uid2> [--confirm]

Options / Env vars:
  --preserve-uids=...    (or PRESERVED_UIDS)     Comma-separated UIDs to preserve
  --preserve-emails=...  (or PRESERVED_EMAILS)   Comma-separated emails to preserve
  --preserve-domain=...  (or PRESERVED_DOMAINS)  Comma-separated domains to preserve (always includes rplcompass.test)
  --allow-no-preserve                            Required if neither --preserve-uids nor --preserve-emails is given
  --confirm                                      Execute deletion (dry-run by default)
  --dry-run                                      Force dry-run mode
  --help                                         Show this help message
`);
}

function loadServiceAccount(): string {
  const fromEnv = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (fromEnv) return fromEnv;
  const pathFromEnv = process.env.SERVICE_ACCOUNT_PATH;
  if (pathFromEnv && existsSync(pathFromEnv)) return readFileSync(pathFromEnv, 'utf-8');
  const localPath = 'service-account.json';
  if (existsSync(localPath)) return readFileSync(localPath, 'utf-8');
  console.error('\nFATAL: No Firebase service account key found.\n');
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
        console.error('\nFATAL: Invalid JSON.\n');
        process.exit(1);
      }
      if (!parsed.private_key) {
        console.error('\nFATAL: Missing private_key.\n');
        process.exit(1);
      }
      parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      try {
        initializeApp({ credential: cert(parsed as ServiceAccount) });
      } catch (e) {
        console.error('\nFATAL:', (e as Error).message, '\n');
        process.exit(1);
      }
    }
  }
  db = getFirestore();
  auth = getAuth();
}

interface GladiatorTarget {
  uid: string;
  email: string;
  displayName: string;
}

async function getGladiatorUsers(
  preservedUids: Set<string>,
  preservedEmails: Set<string>,
  preservedDomains: Set<string>,
): Promise<GladiatorTarget[]> {
  const snap = await db.collection('users').where('role', '==', 'gladiator').get();
  return snap.docs
    .filter(d => {
      if (preservedUids.has(d.id)) return false;
      const email = String(d.data().email || '').trim().toLowerCase();
      if (email && preservedEmails.has(email)) return false;
      const domain = email.includes('@') ? email.split('@')[1] : '';
      if (domain && preservedDomains.has(domain)) return false;
      return true;
    })
    .map(d => ({
      uid: d.id,
      email: String(d.data().email || '(no email)'),
      displayName: String(d.data().displayName || d.data().name || '(unnamed)'),
    }));
}

async function removeFromParticipants(gladiatorUids: string[]): Promise<number> {
  const uidSet = new Set(gladiatorUids);
  let total = 0;
  const quizzesSnap = await db.collection('quizzes').get();
  for (const quizDoc of quizzesSnap.docs) {
    const partsSnap = await db.collection('quizzes').doc(quizDoc.id).collection('participants').get();
    for (const partDoc of partsSnap.docs) {
      if (uidSet.has(partDoc.data().user_id) || uidSet.has(partDoc.id)) {
        await partDoc.ref.delete();
        total++;
      }
    }
  }
  return total;
}

async function removeFromRelatedCollections(gladiatorUids: string[]): Promise<number> {
  const uidSet = new Set(gladiatorUids);
  let total = 0;

  for (const uid of gladiatorUids) {
    const convSnap = await db.collection('conversations').where('participants', 'array-contains', uid).get();
    if (convSnap.empty) continue;
    const batch = db.batch();
    let ops = 0;
    convSnap.docs.forEach(d => {
      const data = d.data();
      const current = Array.isArray(data.participants) ? (data.participants as string[]) : [];
      const filtered = current.filter(p => !uidSet.has(p));
      if (filtered.length !== current.length) {
        batch.update(d.ref, { participants: filtered });
        ops++;
        total++;
      }
    });
    if (ops > 0) await batch.commit();
  }

  return total;
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const preservedUids = parseCsvSet(getArg('--preserve-uids') || process.env.PRESERVED_UIDS, false);
  const preservedEmails = parseCsvSet(getArg('--preserve-emails') || process.env.PRESERVED_EMAILS, true);
  const preservedDomains = new Set([
    ...DEFAULT_PRESERVED_DOMAINS,
    ...parseCsvSet(getArg('--preserve-domain') || process.env.PRESERVED_DOMAINS, true),
  ]);
  const allowNoPreserve = process.argv.includes('--allow-no-preserve');

  if (preservedUids.size === 0 && preservedEmails.size === 0 && !allowNoPreserve) {
    console.error('\nFATAL: Specify --preserve-uids=... or --preserve-emails=... (or pass --allow-no-preserve).\n');
    printUsage();
    process.exit(1);
  }

  const isConfirm = process.argv.includes('--confirm') && !process.argv.includes('--dry-run');
  const isDryRun = !isConfirm;

  console.log('==============================================');
  console.log('  Remove Demo Gladiators');
  console.log(`  Mode: ${isDryRun ? 'DRY RUN (no changes)' : 'EXECUTE (--confirm)'}`);
  console.log(`  Preserved domains: ${Array.from(preservedDomains).join(', ')}`);
  console.log('==============================================\n');

  initAdmin();

  const gladiators = await getGladiatorUsers(preservedUids, preservedEmails, preservedDomains);
  if (gladiators.length === 0) {
    console.log('No gladiator users found to remove.\n');
    process.exit(0);
  }

  console.log(`Found ${gladiators.length} gladiator(s) to remove:\n`);
  for (const g of gladiators) {
    console.log(`  ${g.uid} — ${g.displayName} (${g.email})`);
  }

  if (isDryRun) {
    console.log('\nDry run complete. No changes made. Pass --confirm to execute.\n');
    process.exit(0);
  }

  const uids = gladiators.map(g => g.uid);

  console.log('\nRemoving from participants...');
  const partCount = await removeFromParticipants(uids);
  console.log(`  Removed ${partCount} participant records`);

  console.log('Removing from conversations...');
  const convCount = await removeFromRelatedCollections(uids);
  console.log(`  Updated ${convCount} conversations`);

  console.log('Deleting Firestore user documents...');
  for (let i = 0; i < uids.length; i += BATCH_SIZE) {
    const batch = db.batch();
    const chunk = uids.slice(i, i + BATCH_SIZE);
    for (const uid of chunk) {
      batch.delete(db.collection('users').doc(uid));
    }
    await batch.commit();
  }
  console.log(`  Deleted ${uids.length} user documents`);

  console.log('Deleting Firebase Auth users...');
  let authDeleted = 0;
  for (let i = 0; i < uids.length; i += AUTH_DELETE_CHUNK) {
    const chunk = uids.slice(i, i + AUTH_DELETE_CHUNK);
    const result = await auth.deleteUsers(chunk);
    if (result.failureCount > 0) {
      console.warn(`  ${result.failureCount} deletions failed:`);
      for (const err of result.errors) {
        console.warn(`    ${err.index}: ${err.error.message}`);
      }
    }
    authDeleted += chunk.length - result.failureCount;
  }
  console.log(`  Deleted ${authDeleted} auth users`);

  console.log('\nCleanup complete.\n');
}

main().catch((e) => {
  console.error('\nFATAL:', e instanceof Error ? e.message : String(e), '\n');
  process.exit(1);
});

import { initializeApp, getApps, cert, type ServiceAccount } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { readFileSync, existsSync } from 'fs';
import { validatePasswordStrength } from '../src/lib/password-policy';

function getArg(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const found = process.argv.find(arg => arg.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function printUsage(): void {
  console.log(`Usage:
  npx tsx scripts/bootstrap-executive.ts --email=<email> --password=<strong-password> [--name=<display-name>]

Options / Env vars:
  --email=...      (or EXECUTIVE_EMAIL)     Full email for the executive account
  --seq=...        (or EXECUTIVE_SEQ)       Alternative to --email: builds admin_<seq>_1@<domain>
  --domain=...     (or STAFF_DOMAIN)        Domain used with --seq (default: knowledgearena.app)
  --password=...   (or EXECUTIVE_PASSWORD)  Strong initial password (required when creating new user)
  --name=...       (or EXECUTIVE_NAME)      Display name (defaults to email local-part)
  --help                                    Show this help message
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
  if (getApps().length) return;

  if (process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST) {
    initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'demo-quorena' });
    return;
  }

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

async function main() {
  if (hasFlag('--help') || hasFlag('-h')) {
    printUsage();
    process.exit(0);
  }

  console.log('==============================================');
  console.log('  Knowledge Arena — Executive Bootstrap');
  console.log('==============================================\n');

  const explicitEmail = getArg('--email') || process.env.EXECUTIVE_EMAIL;
  const seq = getArg('--seq') || process.env.EXECUTIVE_SEQ;
  const staffDomain = getArg('--domain') || process.env.STAFF_DOMAIN || 'knowledgearena.app';

  let email: string;
  let staffId: string;
  if (explicitEmail) {
    email = explicitEmail.trim().toLowerCase();
    staffId = email.split('@')[0] || email;
  } else if (seq) {
    staffId = `admin_${seq.trim()}_1`;
    email = `${staffId}@${staffDomain.trim().toLowerCase()}`;
  } else {
    console.error('FATAL: Executive email is required. Pass --email=<email> (or set EXECUTIVE_EMAIL / EXECUTIVE_SEQ).\n');
    printUsage();
    process.exit(1);
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error(`FATAL: Invalid email format "${email}".\n`);
    process.exit(1);
  }

  const password = getArg('--password') || process.env.EXECUTIVE_PASSWORD;
  const displayName = (getArg('--name') || process.env.EXECUTIVE_NAME || staffId).trim();

  initAdmin();
  const auth = getAuth();
  const db = getFirestore();

  let authUid: string | null = null;
  let authExists = false;
  try {
    const record = await auth.getUserByEmail(email);
    authUid = record.uid;
    authExists = true;
    console.log(`Auth user found: ${record.uid} (${record.email})\n`);
  } catch (err: unknown) {
    const e = err as { code?: string; message?: string };
    if (e?.code === 'auth/user-not-found') {
      console.log('Auth user not found — will create.\n');
    } else {
      console.error(`\nFATAL: Failed to look up user: ${e?.message || String(err)}\n`);
      process.exit(1);
    }
  }

  let firestoreExists = false;
  let firestoreRole: string | null = null;

  if (authUid) {
    const docRef = db.collection('users').doc(authUid);
    const snap = await docRef.get();
    if (snap.exists) {
      firestoreExists = true;
      firestoreRole = snap.data()?.role || null;
      console.log(`Firestore profile exists at users/${authUid}`);
      console.log(`  Role: ${firestoreRole}\n`);
    } else {
      console.log(`Firestore profile MISSING at users/${authUid}\n`);
    }
  }

  if (authExists && firestoreExists) {
    if (firestoreRole === 'executive') {
      await auth.setCustomUserClaims(authUid!, { role: 'executive' });
      console.log('Executive account fully set up. Nothing to do.\n');
      console.log('==============================================');
      console.log('  IDEMPOTENT — No changes made');
      console.log('==============================================');
      console.log(`\n  Login ID:   ${staffId}  (or ${email})`);
      console.log('\n  Existing password unchanged.\n');
      return;
    }

    console.error(`\nABORT: Firestore profile for ${email} has role "${firestoreRole}", expected "executive".`);
    console.error('Remove or correct the existing profile before bootstrapping.\n');
    process.exit(1);
  }

  if (authExists && !firestoreExists) {
    console.log('Creating missing Firestore profile...\n');
    await auth.setCustomUserClaims(authUid!, { role: 'executive' });
    await db.collection('users').doc(authUid!).set({
      name: displayName,
      displayName,
      email,
      role: 'executive',
      avatar: '🔮',
      mustChangePassword: true,
      disabled: false,
      createdAt: Date.now(),
    });

    console.log(`Firestore profile created at users/${authUid}\n`);
    console.log('==============================================');
    console.log('  REPAIR COMPLETE — Only Firestore doc created');
    console.log('==============================================');
    console.log(`\n  Login ID:   ${staffId}  (or ${email})`);
    console.log('  Password:   [existing — unchanged]\n');
    return;
  }

  if (!password) {
    console.error('FATAL: Password is required when creating a new Executive account.');
    console.error('Pass --password=<strong-password> or set EXECUTIVE_PASSWORD.\n');
    process.exit(1);
  }
  const pwCheck = validatePasswordStrength(password);
  if (!pwCheck.valid) {
    console.error(`FATAL: Weak password: ${pwCheck.errors.join(' ')}\n`);
    process.exit(1);
  }

  console.log('Creating Executive account...');
  console.log(`  Staff ID:  ${staffId}`);
  console.log(`  Email:     ${email}`);
  console.log(`  Name:      ${displayName}\n`);

  const userRecord = await auth.createUser({
    email,
    password,
    displayName,
  });

  try {
    await auth.setCustomUserClaims(userRecord.uid, { role: 'executive' });
    await db.collection('users').doc(userRecord.uid).set({
      name: displayName,
      displayName,
      email,
      role: 'executive',
      avatar: '🔮',
      mustChangePassword: true,
      disabled: false,
      createdAt: Date.now(),
    });
  } catch (err) {
    await auth.deleteUser(userRecord.uid).catch(() => {});
    throw err;
  }

  console.log(`Auth user created: ${userRecord.uid}`);
  console.log('Firestore profile created.\n');
  console.log('==============================================');
  console.log('  BOOTSTRAP COMPLETE');
  console.log('==============================================');
  console.log(`\n  Login ID:   ${staffId}  (or ${email})`);
  console.log('  Sign in via Dedicated Credentials Sign-In (/login).');
  console.log('  You will be prompted to change your password on first login.\n');
}

main().catch((e) => {
  console.error('\nFATAL:', e instanceof Error ? e.message : String(e), '\n');
  process.exit(1);
});

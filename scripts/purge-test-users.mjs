// Safe Spam/Test User & Dangling Battle Cleanup Tool for Knowledge Arena.
// Dry-run by default; requires --confirm to mutate Firebase Auth / Firestore.
// Shared hackathon @rplcompass.test accounts (and any --preserve-domain /
// --keep-emails / --keep-uids) are NEVER modified or deleted.
//
// Usage:
//   node scripts/purge-test-users.mjs --keep-emails=exec@knowledgearena.app --preserve-domain=rplcompass.test
//   node scripts/purge-test-users.mjs --keep-emails=exec@knowledgearena.app --preserve-domain=rplcompass.test --confirm

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { existsSync, readFileSync } from 'fs';

const BATCH_SIZE = 450;
const AUTH_DELETE_CHUNK = 1000;
const ALWAYS_PROTECTED_DOMAINS = ['rplcompass.test'];
const DEFAULT_TEST_AND_GMAIL_DOMAINS = [
  'gmail.com',
  'googlemail.com',
  'test.local',
  'example.com',
  'example.org',
  'example.net',
  'mailinator.com',
  'tempmail.com',
];

function getArg(flag) {
  const prefix = `${flag}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function parseCsvSet(raw, lower = true) {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => (lower ? s.trim().toLowerCase() : s.trim()))
      .filter(Boolean),
  );
}

function printUsage() {
  console.log(`Usage:
  node scripts/purge-test-users.mjs [options]

Safety & Preservation Options:
  --confirm                    Mutate Auth/Firestore (DRY-RUN by default when omitted)
  --dry-run                    Force dry-run even if --confirm is present
  --keep-emails=a@b.com,...    Comma-separated emails to preserve (or KEEP_EMAILS env)
  --keep-uids=uid1,uid2        Comma-separated UIDs to preserve (or KEEP_UIDS env)
  --preserve-domain=dom1,...   Comma-separated domains to preserve (ALWAYS includes rplcompass.test)
  --target-domains=dom1,...    Additional email domains to treat as test/spam targets
  --all-non-preserved          Also purge non-preserved Knowledge-Arena Firestore users (non-executive)
  --include-executives         Allow purging executive accounts if not kept/preserved (disabled by default)
  --help                       Show this help message
`);
}

function loadOptionalServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (raw) return JSON.parse(raw);
  const pathFromEnv = process.env.SERVICE_ACCOUNT_PATH;
  if (pathFromEnv && existsSync(pathFromEnv)) return JSON.parse(readFileSync(pathFromEnv, 'utf-8'));
  if (existsSync('service-account.json')) return JSON.parse(readFileSync('service-account.json', 'utf-8'));
  return null;
}

function initAdmin() {
  if (getApps().length) return;
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST) {
    initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'demo-quorena' });
    return;
  }
  const sa = loadOptionalServiceAccount();
  if (sa) {
    if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
    initializeApp({ credential: cert(sa) });
  } else {
    initializeApp();
  }
}

function getEmailDomain(email) {
  if (typeof email !== 'string') return '';
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf('@');
  return at !== -1 ? lower.slice(at + 1) : '';
}

function isDomainProtected(email, preserveDomains) {
  const domain = getEmailDomain(email);
  if (!domain) return false;
  for (const protectedDom of preserveDomains) {
    if (domain === protectedDom || domain.endsWith(`.${protectedDom}`)) {
      return true;
    }
  }
  return false;
}

function isJunkOrTestEmail(email, targetDomains) {
  if (typeof email !== 'string' || !email.trim()) return false;
  const lower = email.trim().toLowerCase();
  const domain = getEmailDomain(lower);
  if (targetDomains.has(domain)) return true;
  if (/^deleted_[a-f0-9]+@knowledgearena\.app$/i.test(lower)) return true;
  if (/^(spam|fake|dummy|test[-_.]?user)[a-z0-9._+-]*@/i.test(lower)) return true;
  return false;
}

function assertNotProtected(candidate, opts) {
  const { preserveDomains, keepEmails, keepUids, includeExecutives } = opts;
  if (keepUids.has(candidate.uid)) {
    throw new Error(`Safety invariant violated: attempted to purge keep-uid ${candidate.uid}`);
  }
  if (candidate.email && keepEmails.has(candidate.email.toLowerCase())) {
    throw new Error(`Safety invariant violated: attempted to purge keep-email ${candidate.email}`);
  }
  if (candidate.email && isDomainProtected(candidate.email, preserveDomains)) {
    throw new Error(`Safety invariant violated: attempted to purge protected domain user ${candidate.email}`);
  }
  if (!includeExecutives && candidate.role === 'executive') {
    throw new Error(`Safety invariant violated: attempted to purge executive account ${candidate.uid}`);
  }
}

async function listAllAuthUsers(auth) {
  const users = [];
  let pageToken;
  do {
    const res = await auth.listUsers(1000, pageToken);
    users.push(...res.users);
    pageToken = res.pageToken;
  } while (pageToken);
  return users;
}

async function commitDeletes(db, refs) {
  let deleted = 0;
  for (let i = 0; i < refs.length; i += BATCH_SIZE) {
    const batch = db.batch();
    const chunk = refs.slice(i, i + BATCH_SIZE);
    for (const ref of chunk) batch.delete(ref);
    await batch.commit();
    deleted += chunk.length;
  }
  return deleted;
}

async function deleteDocAndSubcollections(db, docRef) {
  if (typeof db.recursiveDelete === 'function') {
    await db.recursiveDelete(docRef);
    return;
  }
  const cols = await docRef.listCollections();
  for (const col of cols) {
    const docs = await col.listDocuments();
    for (const d of docs) {
      await deleteDocAndSubcollections(db, d);
    }
  }
  await docRef.delete();
}

async function main() {
  if (hasFlag('--help') || hasFlag('-h')) {
    printUsage();
    process.exit(0);
  }

  const isConfirm = hasFlag('--confirm') && !hasFlag('--dry-run');
  const isDryRun = !isConfirm;

  const keepEmails = parseCsvSet(getArg('--keep-emails') || process.env.KEEP_EMAILS, true);
  const keepUids = parseCsvSet(getArg('--keep-uids') || process.env.KEEP_UIDS, false);
  const preserveDomains = new Set([
    ...ALWAYS_PROTECTED_DOMAINS,
    ...parseCsvSet(getArg('--preserve-domain') || process.env.PRESERVE_DOMAINS, true),
  ]);
  const targetDomains = new Set([
    ...DEFAULT_TEST_AND_GMAIL_DOMAINS,
    ...parseCsvSet(getArg('--target-domains'), true),
  ]);
  const allNonPreserved = hasFlag('--all-non-preserved');
  const includeExecutives = hasFlag('--include-executives');

  console.log('======================================================');
  console.log('  Knowledge Arena — Purge Test/Spam Users & Dangling Data');
  console.log(`  Mode:              ${isDryRun ? 'DRY RUN (no changes)' : 'CONFIRM (MUTATING)'}`);
  console.log(`  Preserved domains: ${Array.from(preserveDomains).join(', ')}`);
  console.log(`  Kept emails:       ${keepEmails.size > 0 ? Array.from(keepEmails).join(', ') : '(none)'}`);
  console.log(`  Target domains:    ${Array.from(targetDomains).join(', ')}`);
  console.log('======================================================\n');

  initAdmin();
  const auth = getAuth();
  const db = getFirestore();

  const [authUsers, usersSnap] = await Promise.all([
    listAllAuthUsers(auth),
    db.collection('users').get(),
  ]);

  const userDocByUid = new Map();
  for (const doc of usersSnap.docs) {
    userDocByUid.set(doc.id, { id: doc.id, ref: doc.ref, data: doc.data() });
  }

  const allUids = new Set([
    ...authUsers.map((u) => u.uid),
    ...userDocByUid.keys(),
  ]);

  const protectedUsers = [];
  const purgeTargets = [];

  for (const uid of allUids) {
    const authUser = authUsers.find((u) => u.uid === uid);
    const fsEntry = userDocByUid.get(uid);
    const email = String(authUser?.email || fsEntry?.data?.email || '').trim().toLowerCase();
    const claimRole = authUser?.customClaims?.role;
    const role = String(fsEntry?.data?.role || claimRole || '');
    const displayName = String(fsEntry?.data?.displayName || fsEntry?.data?.name || authUser?.displayName || '');

    // Strict preservation checks first
    if (keepUids.has(uid)) {
      protectedUsers.push({ uid, email, role, reason: 'keep-uids' });
      continue;
    }
    if (email && keepEmails.has(email)) {
      protectedUsers.push({ uid, email, role, reason: 'keep-emails' });
      continue;
    }
    if (email && isDomainProtected(email, preserveDomains)) {
      protectedUsers.push({ uid, email, role, reason: `preserve-domain:${getEmailDomain(email)}` });
      continue;
    }
    if (!includeExecutives && role === 'executive') {
      protectedUsers.push({ uid, email, role, reason: 'executive-role' });
      continue;
    }

    // Target evaluation
    const matchedTestEmail = isJunkOrTestEmail(email, targetDomains);
    const matchedAllKa = allNonPreserved && Boolean(fsEntry);
    if (!matchedTestEmail && !matchedAllKa) {
      protectedUsers.push({ uid, email, role, reason: 'non-target' });
      continue;
    }

    const candidate = {
      uid,
      email,
      role,
      displayName,
      hasAuth: Boolean(authUser),
      hasFirestore: Boolean(fsEntry),
      reason: matchedTestEmail ? `test/gmail-match (${getEmailDomain(email) || 'pattern'})` : 'all-non-preserved',
    };
    assertNotProtected(candidate, { preserveDomains, keepEmails, keepUids, includeExecutives });
    purgeTargets.push(candidate);
  }

  const purgedUidSet = new Set(purgeTargets.map((u) => u.uid));
  const purgedEmailSet = new Set(purgeTargets.map((u) => u.email).filter(Boolean));
  const remainingValidUids = new Set(
    Array.from(userDocByUid.keys()).filter((uid) => !purgedUidSet.has(uid)),
  );
  for (const p of protectedUsers) remainingValidUids.add(p.uid);

  // Scan dangling battles & logs
  const quizzesSnap = await db.collection('quizzes').get();
  const quizzesToDelete = [];
  const participantRefsToDelete = [];
  const submissionRefsToDelete = [];

  for (const qDoc of quizzesSnap.docs) {
    const qData = qDoc.data();
    const creator = typeof qData.created_by === 'string' ? qData.created_by : '';
    const targetUid = typeof qData.target_uid === 'string' ? qData.target_uid : '';
    const isCreatorPurged = Boolean(creator && purgedUidSet.has(creator));
    const isCreatorOrphaned = Boolean(creator && !remainingValidUids.has(creator));
    const isSpacedRepPurgedOrOrphaned =
      qData.source === 'spaced_repetition' &&
      Boolean(targetUid && (purgedUidSet.has(targetUid) || !remainingValidUids.has(targetUid)));

    if (isCreatorPurged || isCreatorOrphaned || isSpacedRepPurgedOrOrphaned) {
      quizzesToDelete.push({
        id: qDoc.id,
        ref: qDoc.ref,
        title: qData.title || '(untitled)',
        reason: isCreatorPurged
          ? 'creator-purged'
          : isCreatorOrphaned
            ? 'dangling-creator'
            : 'spaced-rep-target-missing',
      });
      continue;
    }

    // For remaining active/kept quizzes, clean participant/submission refs belonging to purged users
    const partsSnap = await qDoc.ref.collection('participants').get();
    for (const pDoc of partsSnap.docs) {
      const pid = String(pDoc.data().user_id || pDoc.id);
      if (purgedUidSet.has(pid)) {
        participantRefsToDelete.push(pDoc.ref);
      }
    }

    const qQuestionsSnap = await qDoc.ref.collection('questions').get();
    for (const questionDoc of qQuestionsSnap.docs) {
      const subsSnap = await questionDoc.ref.collection('submissions').get();
      for (const sDoc of subsSnap.docs) {
        const sid = String(sDoc.data().user_id || sDoc.id);
        if (purgedUidSet.has(sid)) {
          submissionRefsToDelete.push(sDoc.ref);
        }
      }
    }
  }

  const purgedQuizIdSet = new Set(quizzesToDelete.map((q) => q.id));

  // Scan related top-level collections for purged users or dangling battles
  const [convsSnap, notifsSnap, reqsSnap, battleLogsSnap, secLogsSnap, auditLogsSnap, aiLogsSnap] =
    await Promise.all([
      db.collection('conversations').get(),
      db.collection('notifications').get(),
      db.collection('executive_requests').get(),
      db.collection('battle_logs').get(),
      db.collection('security_logs').get(),
      db.collection('auditLogs').get(),
      db.collection('ai_logs').get(),
    ]);

  const convsToDelete = convsSnap.docs.filter((d) => {
    const parts = Array.isArray(d.data().participants) ? d.data().participants : [];
    return parts.some((uid) => purgedUidSet.has(uid) || !remainingValidUids.has(uid));
  });

  const notifRefsToDelete = notifsSnap.docs
    .filter((d) => {
      const uid = d.data().userId;
      return typeof uid === 'string' && (purgedUidSet.has(uid) || !remainingValidUids.has(uid));
    })
    .map((d) => d.ref);

  const reqRefsToDelete = reqsSnap.docs
    .filter((d) => {
      const uid = d.data().commanderId;
      return typeof uid === 'string' && (purgedUidSet.has(uid) || !remainingValidUids.has(uid));
    })
    .map((d) => d.ref);

  const battleLogRefsToDelete = battleLogsSnap.docs
    .filter((d) => {
      const data = d.data();
      return (
        (typeof data.actor === 'string' && (purgedUidSet.has(data.actor) || !remainingValidUids.has(data.actor))) ||
        (typeof data.quizId === 'string' && purgedQuizIdSet.has(data.quizId))
      );
    })
    .map((d) => d.ref);

  const secLogRefsToDelete = secLogsSnap.docs
    .filter((d) => {
      const actor = String(d.data().actor || '').toLowerCase();
      return purgedUidSet.has(d.data().actor) || (actor && purgedEmailSet.has(actor));
    })
    .map((d) => d.ref);

  const auditLogRefsToDelete = auditLogsSnap.docs
    .filter((d) => {
      const data = d.data();
      return purgedUidSet.has(data.actor) || purgedUidSet.has(data.target);
    })
    .map((d) => d.ref);

  const aiLogRefsToDelete = aiLogsSnap.docs
    .filter((d) => {
      const uid = d.data().userId;
      return typeof uid === 'string' && purgedUidSet.has(uid);
    })
    .map((d) => d.ref);

  // Report summary
  const preservedProtectedDomainCount = protectedUsers.filter((p) =>
    p.reason.startsWith('preserve-domain:'),
  ).length;
  console.log(`Protected accounts (untouched): ${protectedUsers.length} (${preservedProtectedDomainCount} on preserved domains)`);
  console.log(`Target users to purge:          ${purgeTargets.length}`);
  for (const t of purgeTargets.slice(0, 50)) {
    console.log(`  - ${t.uid} | ${t.email || '(no email)'} | role=${t.role || 'none'} | auth=${t.hasAuth} | fs=${t.hasFirestore} | ${t.reason}`);
  }
  if (purgeTargets.length > 50) {
    console.log(`  ...and ${purgeTargets.length - 50} more user(s)`);
  }

  console.log('\nDangling / Associated Records:');
  console.log(`  Quizzes (+ subcollections): ${quizzesToDelete.length}`);
  console.log(`  Participant records:        ${participantRefsToDelete.length}`);
  console.log(`  Submission records:         ${submissionRefsToDelete.length}`);
  console.log(`  Conversations:              ${convsToDelete.length}`);
  console.log(`  Notifications:              ${notifRefsToDelete.length}`);
  console.log(`  Executive requests:         ${reqRefsToDelete.length}`);
  console.log(`  Battle logs:                ${battleLogRefsToDelete.length}`);
  console.log(`  Security logs:              ${secLogRefsToDelete.length}`);
  console.log(`  Audit logs:                 ${auditLogRefsToDelete.length}`);
  console.log(`  AI logs:                    ${aiLogRefsToDelete.length}`);
  console.log('');

  if (isDryRun) {
    console.log('DRY RUN COMPLETE: No changes were made.');
    console.log('Re-run with --confirm to execute this purge.\n');
    process.exit(0);
  }

  // Execute mutations (always re-checking protection invariants)
  console.log('--- Executing Purge ---');

  for (const q of quizzesToDelete) {
    await deleteDocAndSubcollections(db, q.ref);
  }
  console.log(`  Deleted ${quizzesToDelete.length} quizzes (and subcollections)`);

  for (const c of convsToDelete) {
    await deleteDocAndSubcollections(db, c.ref);
  }
  console.log(`  Deleted ${convsToDelete.length} conversations (and messages)`);

  await commitDeletes(db, participantRefsToDelete);
  await commitDeletes(db, submissionRefsToDelete);
  await commitDeletes(db, notifRefsToDelete);
  await commitDeletes(db, reqRefsToDelete);
  await commitDeletes(db, battleLogRefsToDelete);
  await commitDeletes(db, secLogRefsToDelete);
  await commitDeletes(db, auditLogRefsToDelete);
  await commitDeletes(db, aiLogRefsToDelete);
  console.log('  Deleted associated participant, submission, notification, request, and log records');

  const fsUserRefs = purgeTargets
    .filter((t) => {
      assertNotProtected(t, { preserveDomains, keepEmails, keepUids, includeExecutives });
      return t.hasFirestore;
    })
    .map((t) => userDocByUid.get(t.uid).ref);
  const deletedFsUsers = await commitDeletes(db, fsUserRefs);
  console.log(`  Deleted ${deletedFsUsers} Firestore user document(s)`);

  const authUids = purgeTargets
    .filter((t) => {
      assertNotProtected(t, { preserveDomains, keepEmails, keepUids, includeExecutives });
      return t.hasAuth;
    })
    .map((t) => t.uid);

  let authDeleted = 0;
  for (let i = 0; i < authUids.length; i += AUTH_DELETE_CHUNK) {
    const chunk = authUids.slice(i, i + AUTH_DELETE_CHUNK);
    const res = await auth.deleteUsers(chunk);
    authDeleted += chunk.length - res.failureCount;
    if (res.failureCount > 0) {
      for (const e of res.errors) {
        console.warn(`  Auth delete failure (${chunk[e.index]}): ${e.error.message}`);
      }
    }
  }
  console.log(`  Deleted ${authDeleted} Firebase Auth user(s)`);
  console.log('\nPurge complete.\n');
}

main().catch((err) => {
  console.error('\nFATAL:', err instanceof Error ? err.message : String(err), '\n');
  process.exit(1);
});

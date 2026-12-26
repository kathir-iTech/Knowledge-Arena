import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = process.cwd();
const PORT = process.env.E2E_PORT || '3456';
const BASE_URL = `http://127.0.0.1:${PORT}`;
const DEFAULT_SPECS = [
  'tests/landing.spec.ts',
  'tests/command-center.spec.ts',
  'tests/emulator-multirole.spec.ts',
  'tests/pdf-forge-e2e.spec.ts',
  'tests/rich-text-and-forge-ux.spec.ts',
  'tests/battleground-ux.spec.ts',
];

const extraArgs = process.argv.slice(2);
const pwArgs = extraArgs.length > 0 ? extraArgs : DEFAULT_SPECS;

const env = {
  ...process.env,
  PORT,
  FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099',
  FIREBASE_DATABASE_EMULATOR_HOST: process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000',
  NEXT_PUBLIC_FIREBASE_EMULATOR: 'true',
  QA_BASE_URL: BASE_URL,
};

function runNodeSync(scriptPath, args) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`node ${scriptPath} ${args.join(' ')} failed with exit code ${res.status}`);
  }
}

async function waitForServer(url, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 600));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

console.log('[emu-e2e] 1/2 Seeding emulator fixtures (Auth + Firestore + RTDB)...');
runNodeSync(join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), ['scripts/seed-demo.ts']);

console.log(`[emu-e2e] 2/2 Starting prebuilt Next server on :${PORT} bound to emulators...`);
const nextProc = spawn(
  process.execPath,
  [join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', PORT],
  { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
);
nextProc.stdout.on('data', d => process.stdout.write(`[next] ${d}`));
nextProc.stderr.on('data', d => process.stderr.write(`[next-err] ${d}`));

const cleanup = () => {
  try {
    nextProc.kill();
  } catch {}
};
process.on('exit', cleanup);

try {
  await waitForServer(`${BASE_URL}/login`);
  await Promise.all([
    fetch(`${BASE_URL}/`, { signal: AbortSignal.timeout(15000) }).catch(() => {}),
    fetch(`${BASE_URL}/api/rate-limit/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'warmup' }),
    }).catch(() => {}),
  ]);

  console.log('[emu-e2e] Server ready & warmed. Running Playwright suite...');
  const pw = spawnSync(
    process.execPath,
    [join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', ...pwArgs],
    { cwd: ROOT, env, stdio: 'inherit' }
  );
  process.exit(pw.status ?? 1);
} finally {
  cleanup();
}

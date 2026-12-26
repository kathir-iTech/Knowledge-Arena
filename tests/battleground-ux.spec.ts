import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const BASE_URL = process.env.QA_BASE_URL || 'http://127.0.0.1:3456';
const IS_EMULATOR = process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true';
const SHOT_DIR = process.env.QA_SHOT_DIR || '';
const FIRESTORE_EMU = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

async function signIn(page: Page, email: string, password: string, expectedUrl: RegExp) {
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(expectedUrl, { timeout: 45000 });
}

async function clearWarmupSubmissions() {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(
      `http://${FIRESTORE_EMU}/v1/projects/demo-quorena/databases/(default)/documents/quizzes/QQQQ9B/questions/Q${i}/submissions`,
      { headers: { Authorization: 'Bearer owner' } }
    );
    if (!res.ok) continue;
    const data = (await res.json()) as { documents?: Array<{ name: string }> };
    for (const doc of data.documents ?? []) {
      await fetch(`http://${FIRESTORE_EMU}/v1/${doc.name}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer owner' },
      });
    }
  }
}

test.describe('Live Battleground UX (Non-blocking Round Pill, Timer Shake, Strict Violations)', () => {
  test.skip(!IS_EMULATOR, 'Requires NEXT_PUBLIC_FIREBASE_EMULATOR=true with live Auth/Firestore/RTDB emulators');

  test('synchronized battle transitions cleanly with non-blocking delta pill, >=90% timer shake, and server-authoritative violation strikes', async ({ browser }) => {
    test.setTimeout(120_000);
    // Re-seed clean fixtures and remove prior submissions so QQQQ9B is always fresh across retries
    execFileSync(
      process.execPath,
      [join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/seed-demo.ts'],
      { cwd: process.cwd(), env: process.env, stdio: 'inherit' }
    );
    await clearWarmupSubmissions();

    // Switch QQQQ9B to synchronized mode via Firestore emulator so RoundDeltaBanner + Evaluate & Next run
    const modePatchRes = await fetch(
      `http://${FIRESTORE_EMU}/v1/projects/demo-quorena/databases/(default)/documents/quizzes/QQQQ9B?updateMask.fieldPaths=battle_mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
        body: JSON.stringify({
          fields: {
            battle_mode: { stringValue: 'synchronized' },
          },
        }),
      }
    );
    expect(modePatchRes.ok).toBe(true);

    const commanderCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const gladiatorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const commanderPage = await commanderCtx.newPage();
    const gladiatorPage = await gladiatorCtx.newPage();

    const errors: string[] = [];
    const unexpectedHttp: string[] = [];
    for (const p of [commanderPage, gladiatorPage]) {
      p.on('pageerror', e => errors.push(`PAGEERROR: ${e.message}`));
      p.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
      });
      p.on('response', res => {
        if (res.status() >= 400) unexpectedHttp.push(`${res.status()} ${res.url()}`);
      });
    }

    try {
      // 1. Commander opens QQQQ9B Waiting Room -> verify honest RTDB copy
      await signIn(commanderPage, 'commander@test.local', 'Test123456!', /\/commander/);
      await commanderPage.goto(`${BASE_URL}/battle/QQQQ9B`, { waitUntil: 'domcontentloaded' });
      await expect(commanderPage.locator('h1:has-text("Waiting Arena")')).toBeVisible({ timeout: 30000 });
      await expect(commanderPage.getByText('Live sync · RTDB')).toBeVisible({ timeout: 15000 });
      await expect(commanderPage.getByText(/presence \d+s ago/i)).toHaveCount(0);

      // Ensure synchronized mode (default) and warn_only strictness for strike->block flow
      const gladCtxJoin = async () => {
        await signIn(gladiatorPage, 'glad1@test.local', 'Test123456!', /\/gladiator/);
        await gladiatorPage.goto(`${BASE_URL}/battle/QQQQ9B`, { waitUntil: 'domcontentloaded' });
        await expect(gladiatorPage.getByText('Live sync · RTDB')).toBeVisible({ timeout: 30000 });
      };
      await gladCtxJoin();

      // 2. Commander starts synchronized battle
      const startBtn = commanderPage.getByRole('button', { name: /Start Battle for/i });
      await expect(startBtn).toBeEnabled({ timeout: 15000 });
      await startBtn.click();

      await expect(gladiatorPage.getByText(/Question 1 \/ /)).toBeVisible({ timeout: 35000 });
      await expect(gladiatorPage.getByRole('timer')).toBeVisible({ timeout: 10000 });
      await expect(gladiatorPage.getByRole('timer')).toHaveAttribute('data-urgency', 'calm');

      // 3. Gladiator answers Q1 via keyboard shortcut '1' (Option A)
      const submitPromise = gladiatorPage.waitForResponse(
        res => res.url().includes('/api/battle/submit') && res.request().method() === 'POST',
        { timeout: 20000 }
      );
      await gladiatorPage.keyboard.press('1');
      const submitRes = await submitPromise;
      expect(submitRes.status()).toBe(200);
      await expect(gladiatorPage.getByText('Answer Locked')).toBeVisible({ timeout: 10000 });

      // 4. Commander advances immediately -> verify Q2 renders unblurred + non-blocking round-delta pill
      await commanderPage.getByRole('button', { name: /Evaluate & Next/i }).click();
      await expect(gladiatorPage.getByText(/Question 2 \/ /)).toBeVisible({ timeout: 20000 });

      // Zero blocking "Round Complete" modal / backdrop blur / Continue button
      await expect(gladiatorPage.getByRole('dialog', { name: /Round complete/i })).toHaveCount(0);
      await expect(gladiatorPage.getByText(/Round Complete/i)).toHaveCount(0);
      await expect(gladiatorPage.getByRole('button', { name: 'Continue' })).toHaveCount(0);

      // Non-blocking compact delta pill visible while Q2 option buttons remain immediately clickable
      const deltaBanner = gladiatorPage.getByTestId('round-delta-banner');
      await expect(deltaBanner).toBeVisible({ timeout: 5000 });
      await expect(gladiatorPage.locator('button[aria-label^="Option A:"]')).toBeEnabled();

      if (SHOT_DIR) {
        await gladiatorPage.screenshot({
          path: join(SHOT_DIR, 'after_battleground_q2_round_delta_desktop_light.png'),
          fullPage: false,
        });
      }

      // 5. Push Q2 question_start_at back via Firestore emulator REST API to verify real >=90% elapsed critical shake
      const q2DocRes = await fetch(
        `http://${FIRESTORE_EMU}/v1/projects/demo-quorena/databases/(default)/documents/quizzes/QQQQ9B/questions/Q1`,
        { headers: { Authorization: 'Bearer owner' } }
      );
      expect(q2DocRes.ok).toBe(true);
      const q2DocJson = (await q2DocRes.json()) as { fields?: { timer?: { integerValue?: string } } };
      const q2TimerSec = Number(q2DocJson.fields?.timer?.integerValue ?? '20') || 20;
      const nearDeadlineStartMs = Date.now() - Math.round(q2TimerSec * 0.92 * 1000);
      const patchRes = await fetch(
        `http://${FIRESTORE_EMU}/v1/projects/demo-quorena/databases/(default)/documents/quizzes/QQQQ9B?updateMask.fieldPaths=question_start_at`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
          body: JSON.stringify({
            fields: {
              question_start_at: { integerValue: String(nearDeadlineStartMs) },
            },
          }),
        }
      );
      expect(patchRes.ok).toBe(true);

      await expect(gladiatorPage.getByRole('timer')).toHaveAttribute('data-urgency', 'critical', { timeout: 5000 });
      await expect(gladiatorPage.getByRole('timer')).toHaveClass(/animate-timer-shake/);

      if (SHOT_DIR) {
        await gladiatorPage.setViewportSize({ width: 390, height: 844 });
        await gladiatorPage.waitForTimeout(150);
        await gladiatorPage.screenshot({
          path: join(SHOT_DIR, 'after_battleground_timer_critical_mobile_light.png'),
          fullPage: false,
        });
        await gladiatorPage.setViewportSize({ width: 1440, height: 900 });
      }

      // 6. Server-authoritative violation strike #1 (copy attempt) -> warn + Strike badge
      const v1Promise = gladiatorPage.waitForResponse(
        res => res.url().includes('/api/battle/anomaly') && res.request().method() === 'POST',
        { timeout: 15000 }
      );
      await gladiatorPage.evaluate(() => {
        document.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
      });
      const v1Res = await v1Promise;
      expect(v1Res.status()).toBe(200);
      const v1Json = await v1Res.json();
      expect(v1Json.action).toBe('warn');
      expect(v1Json.violationsCount).toBe(1);
      expect(v1Json.status).toBe('playing');

      await expect(gladiatorPage.getByTestId('violation-alert')).toBeVisible({ timeout: 5000 });
      await expect(gladiatorPage.getByTestId('strike-badge')).toContainText('Strikes 1/2');

      if (SHOT_DIR) {
        await gladiatorPage.screenshot({
          path: join(SHOT_DIR, 'after_battleground_violation_strike_desktop_light.png'),
          fullPage: false,
        });
      }

      // 7. Past server 1500ms debounce, violation strike #2 -> block + immediate /kicked redirect
      await gladiatorPage.waitForTimeout(1700);
      const v2Promise = gladiatorPage.waitForResponse(
        res => res.url().includes('/api/battle/anomaly') && res.request().method() === 'POST',
        { timeout: 15000 }
      );
      await gladiatorPage.evaluate(() => {
        document.dispatchEvent(new Event('contextmenu', { bubbles: true, cancelable: true }));
      });
      const v2Res = await v2Promise;
      expect(v2Res.status()).toBe(200);
      const v2Json = await v2Res.json();
      expect(v2Json.action).toBe('block');
      expect(v2Json.violationsCount).toBe(2);
      expect(v2Json.status).toBe('blocked');

      await gladiatorPage.waitForURL(/\/kicked/, { timeout: 15000 });

      const fatalErrors = errors.filter(
        e => !e.includes('favicon') && !e.includes('ERR_CONNECTION_REFUSED') && !e.includes('net::ERR')
      );
      expect(fatalErrors, fatalErrors.join('\n')).toHaveLength(0);
      expect(unexpectedHttp, unexpectedHttp.join('\n')).toHaveLength(0);
    } finally {
      await commanderCtx.close();
      await gladiatorCtx.close();
      await clearWarmupSubmissions().catch(() => {});
      execFileSync(
        process.execPath,
        [join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/seed-demo.ts'],
        { cwd: process.cwd(), env: process.env, stdio: 'ignore' }
      );
    }
  });
});

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const BASE_URL = process.env.QA_BASE_URL || 'http://127.0.0.1:3456';
const IS_EMULATOR = process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true';

async function signIn(page: Page, email: string, password: string, expectedUrl: RegExp) {
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(expectedUrl, { timeout: 45000 });
}

test.describe('Multi-Role Emulator E2E (Commander + Gladiator + CAT + Squads + Co-Edit)', () => {
  test.skip(!IS_EMULATOR, 'Requires NEXT_PUBLIC_FIREBASE_EMULATOR=true with live Auth/Firestore/RTDB emulators');

  test('Commander co-edit presence, WaitingRoom squads + CAT toggle, Gladiator live HMAC submit & Squad podium', async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    if (testInfo.retry > 0) {
      execFileSync(
        process.execPath,
        [join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/seed-demo.ts'],
        { cwd: process.cwd(), env: process.env, stdio: 'inherit' }
      );
    }
    const commanderCtx = await browser.newContext();
    const gladiatorCtx = await browser.newContext();
    const commanderPage = await commanderCtx.newPage();
    const gladiatorPage = await gladiatorCtx.newPage();

    const errors: string[] = [];
    for (const p of [commanderPage, gladiatorPage]) {
      p.on('pageerror', e => errors.push(`PAGEERROR: ${e.message}`));
      p.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
      });
    }

    try {
      // 1. Commander edits Waiting Arena (QQQQ9B) -> verify Co-Commander editor UI renders cleanly
      await signIn(commanderPage, 'commander@test.local', 'Test123456!', /\/commander/);
      await commanderPage.goto(`${BASE_URL}/commander/edit-arena/QQQQ9B`, { waitUntil: 'domcontentloaded' });
      await expect(commanderPage.locator('h1:has-text("Edit Arena")')).toBeVisible({ timeout: 30000 });
      await expect(commanderPage.locator('text=config/settings')).toBeVisible();

      // 2. Commander enters Waiting Room for QQQQ9B and enables Adaptive CAT + Squad Standings Mode
      await commanderPage.goto(`${BASE_URL}/battle/QQQQ9B`, { waitUntil: 'domcontentloaded' });
      await expect(commanderPage.locator('h1:has-text("Waiting Arena")')).toBeVisible({ timeout: 30000 });

      const catSwitch = commanderPage.getByRole('switch', { name: 'Enable adaptive computer adaptive testing mode' });
      await expect(catSwitch).toBeVisible({ timeout: 15000 });
      if ((await catSwitch.getAttribute('aria-checked')) !== 'true') {
        await catSwitch.click();
        await expect(catSwitch).toHaveAttribute('aria-checked', 'true', { timeout: 10000 });
      }

      const squadSwitch = commanderPage.getByRole('switch', { name: 'Enable squad battles' });
      await expect(squadSwitch).toBeVisible();
      if ((await squadSwitch.getAttribute('aria-checked')) !== 'true') {
        await squadSwitch.click();
        await expect(squadSwitch).toHaveAttribute('aria-checked', 'true', { timeout: 10000 });
      }
      await expect(commanderPage.locator('text=Squad Alpha')).toBeVisible({ timeout: 15000 });

      // 3. Gladiator Ruby signs in, joins QQQQ9B Waiting Room, picks Squad Alpha
      await signIn(gladiatorPage, 'glad1@test.local', 'Test123456!', /\/gladiator/);
      await gladiatorPage.goto(`${BASE_URL}/battle/QQQQ9B`, { waitUntil: 'domcontentloaded' });
      await expect(gladiatorPage.locator('text=Select Your Squad')).toBeVisible({ timeout: 30000 });
      await gladiatorPage.getByRole('button', { name: /Squad Alpha/i }).click();
      await expect(gladiatorPage.getByRole('button', { name: /Squad Alpha/i })).toBeVisible({ timeout: 10000 });

      // 4. Commander starts the Adaptive CAT + Squad battle
      const startBtn = commanderPage.getByRole('button', { name: /Start Battle for/i });
      await expect(startBtn).toBeEnabled({ timeout: 15000 });
      await startBtn.click();

      // Wait for countdown -> Live Adaptive CAT mode
      await expect(gladiatorPage.locator('text=Adaptive CAT')).toBeVisible({ timeout: 35000 });
      await expect(commanderPage.locator('text=Squad Standings')).toBeVisible({ timeout: 25000 });

      // 5. Gladiator submits an HMAC-signed answer -> POST /api/battle/submit returns 200
      const submitPromise = gladiatorPage.waitForResponse(
        res => res.url().includes('/api/battle/submit') && res.request().method() === 'POST',
        { timeout: 20000 }
      );
      await gladiatorPage.locator('button[aria-label^="Option A:"]').click();
      const submitRes = await submitPromise;
      expect(submitRes.status()).toBe(200);
      await gladiatorPage.waitForTimeout(500);

      // 6. Commander ends the battle -> both see Results + Final Squad Standings
      await commanderPage.getByRole('button', { name: 'End Battle' }).click();
      await commanderPage.getByRole('alertdialog').getByRole('button', { name: 'End Battle' }).click();

      await expect(gladiatorPage.locator('h2:has-text("Results"), div:has-text("Results")').first()).toBeVisible({ timeout: 25000 });
      await expect(gladiatorPage.locator('text=Final Squad Standings')).toBeVisible({ timeout: 20000 });

      // 7. Gladiator checks accessible notifications & profile Achievements shelf
      await gladiatorPage.goto(`${BASE_URL}/gladiator/notifications`, { waitUntil: 'domcontentloaded' });
      await expect(gladiatorPage.locator('h1:has-text("Notifications")')).toBeVisible({ timeout: 20000 });
      await expect(gladiatorPage.locator('[role="button"][tabindex="0"]').first()).toBeVisible({ timeout: 15000 });

      await gladiatorPage.goto(`${BASE_URL}/gladiator/profile`, { waitUntil: 'domcontentloaded' });
      await expect(gladiatorPage.locator('text=Achievements')).toBeVisible({ timeout: 20000 });

      const fatalErrors = errors.filter(
        e => !e.includes('favicon') && !e.includes('ERR_CONNECTION_REFUSED') && !e.includes('net::ERR')
      );
      expect(fatalErrors, fatalErrors.join('\n')).toHaveLength(0);
    } finally {
      await commanderCtx.close();
      await gladiatorCtx.close();
    }
  });

  test('Authenticated portals render cleanly with Dedicated Credentials provisioning, AI Insights, and Spaced Repetition UI', async ({ browser }) => {
    test.setTimeout(120_000);
    const execCtx = await browser.newContext();
    const cmdCtx = await browser.newContext();
    const gladCtx = await browser.newContext();
    const execPage = await execCtx.newPage();
    const cmdPage = await cmdCtx.newPage();
    const gladPage = await gladCtx.newPage();

    const errors: string[] = [];
    for (const p of [execPage, cmdPage, gladPage]) {
      p.on('pageerror', e => errors.push(`PAGEERROR: ${e.message}`));
      p.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
      });
    }

    try {
      // 1. Executive portal: /executive/students, /executive/settings, /executive/analytics
      await signIn(execPage, 'exec@test.local', 'Test123456!', /\/executive/);

      await execPage.goto(`${BASE_URL}/executive/students`, { waitUntil: 'domcontentloaded' });
      await expect(execPage.locator('h1:has-text("Gladiators")')).toBeVisible({ timeout: 20000 });
      const addGladiatorsBtn = execPage.getByRole('button', { name: 'Add Gladiators' });
      await expect(addGladiatorsBtn).toBeVisible();
      await addGladiatorsBtn.click();
      await expect(execPage.getByRole('heading', { name: 'Provision Gladiator' })).toBeVisible({ timeout: 10000 });
      await expect(execPage.getByRole('tab', { name: 'Bulk Paste / CSV' })).toBeVisible();
      await execPage.getByRole('button', { name: 'Cancel' }).click();

      await execPage.goto(`${BASE_URL}/executive/settings`, { waitUntil: 'domcontentloaded' });
      await expect(execPage.locator('h1:has-text("Settings")')).toBeVisible({ timeout: 20000 });
      await execPage.getByRole('tab', { name: 'Authentication' }).click();
      await expect(execPage.getByText('Allow Gladiator Self-Registration')).toBeVisible();
      await execPage.getByRole('tab', { name: 'AI' }).click();
      await expect(execPage.getByText('Nightly Spaced-Repetition Practice Bot')).toBeVisible();

      await execPage.goto(`${BASE_URL}/executive/analytics`, { waitUntil: 'domcontentloaded' });
      await expect(execPage.getByText('AI Insights Summary')).toBeVisible({ timeout: 25000 });

      // 2. Commander portal: /commander/dashboard, /create-quiz, /create-quiz?tab=forge
      await signIn(cmdPage, 'commander@test.local', 'Test123456!', /\/commander/);

      await cmdPage.goto(`${BASE_URL}/commander/dashboard`, { waitUntil: 'domcontentloaded' });
      await expect(cmdPage.getByRole('button', { name: 'Provision Gladiator' })).toBeVisible({ timeout: 20000 });
      await expect(cmdPage.getByText('AI Insights Summary')).toBeVisible({ timeout: 20000 });

      await cmdPage.goto(`${BASE_URL}/create-quiz`, { waitUntil: 'domcontentloaded' });
      await expect(cmdPage.locator('h1:has-text("Arena Architect")')).toBeVisible({ timeout: 20000 });
      await expect(cmdPage.getByRole('button', { name: 'Import from Bank' })).toBeVisible({ timeout: 15000 });

      await cmdPage.goto(`${BASE_URL}/create-quiz?tab=forge`, { waitUntil: 'domcontentloaded' });
      await expect(cmdPage.getByText('AI PDF Forge', { exact: true })).toBeVisible({ timeout: 15000 });

      // 3. Gladiator portal: /gladiator/dashboard
      await signIn(gladPage, 'glad1@test.local', 'Test123456!', /\/gladiator/);

      await gladPage.goto(`${BASE_URL}/gladiator/dashboard`, { waitUntil: 'domcontentloaded' });
      await expect(gladPage.getByText('Daily Spaced-Repetition Practice')).toBeVisible({ timeout: 20000 });

      const fatalErrors = errors.filter(
        e => !e.includes('favicon') && !e.includes('ERR_CONNECTION_REFUSED') && !e.includes('net::ERR')
      );
      expect(fatalErrors, fatalErrors.join('\n')).toHaveLength(0);
    } finally {
      await execCtx.close();
      await cmdCtx.close();
      await gladCtx.close();
    }
  });
});

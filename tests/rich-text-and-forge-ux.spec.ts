import { test, expect, type Page } from '@playwright/test';
import { join } from 'node:path';

const BASE_URL = process.env.QA_BASE_URL || 'http://127.0.0.1:3456';
const IS_EMULATOR = process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true';
const SHOT_DIR = process.env.QA_SHOT_DIR || '';

function buildMultiPagePdf(pageCount: number): Buffer {
  const objects: string[] = [];
  const kids: string[] = [];
  for (let i = 0; i < pageCount; i++) {
    kids.push(`${3 + i * 2} 0 R`);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageCount} >>\nendobj\n`);

  const fontObjNum = 3 + pageCount * 2;
  for (let i = 0; i < pageCount; i++) {
    const pageObjNum = 3 + i * 2;
    const contentObjNum = pageObjNum + 1;
    const lines = [
      `Page ${i + 1}: Object-Oriented Programming in Java covers encapsulation, inheritance, polymorphism, and abstraction.`,
      `Class Account defines balance = 1000 and SavingsAccount overrides display() with interest rules.`,
      `Thread synchronization uses wait() and notify() inside synchronized blocks for safe shared access.`,
      `Class CollegeLibrary extends Library to specialize resource borrowing for university students.`,
    ];
    const commands = ['BT', '/F1 11 Tf', '54 740 Td', '16 TL'];
    for (const line of lines) {
      const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      commands.push(`(${escaped}) Tj T*`);
    }
    commands.push('ET');
    const streamBody = `${commands.join('\n')}\n`;
    objects.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjNum} 0 R /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> >>\nendobj\n`
    );
    objects.push(
      `${contentObjNum} 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'utf8')} >>\nstream\n${streamBody}endstream\nendobj\n`
    );
  }
  objects.push(`${fontObjNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);

  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefStart = Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'utf8');
}

async function signInCommander(page: Page): Promise<string> {
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill('commander@test.local');
  await page.locator('input[type="password"]').fill('Test123456!');
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(/\/commander/, { timeout: 45000 });
  const meRes = await page.request.get(`${BASE_URL}/api/auth/me`);
  const me = await meRes.json();
  return String(me?.uid || '');
}

test.describe('Forge UX & Rich Text Inline Code', () => {
  test.skip(!IS_EMULATOR, 'Requires NEXT_PUBLIC_FIREBASE_EMULATOR=true with live Auth/Firestore/RTDB emulators');

  test('skips expired localStorage Forge job without 404 fetch and renders smooth PDF extraction progress', async ({ page }) => {
    test.setTimeout(90_000);
    const errors: string[] = [];
    const unexpectedHttp: string[] = [];
    const forgeJobGets: string[] = [];

    page.on('pageerror', e => errors.push(`PAGEERROR: ${e.message}`));
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('request', req => {
      if (req.method() === 'GET' && req.url().includes('/api/forge/jobs/expired-stale-job-id')) {
        forgeJobGets.push(req.url());
      }
    });
    page.on('response', res => {
      if (res.status() >= 400 && !res.url().includes('/api/forge/jobs')) {
        unexpectedHttp.push(`${res.status()} ${res.url()}`);
      }
    });

    const uid = await signInCommander(page);
    expect(uid.length).toBeGreaterThan(0);

    // Seed an expired (>6h old) Forge job in localStorage
    await page.evaluate((userId) => {
      localStorage.setItem(
        `quorena_forge_job_${userId}`,
        JSON.stringify({
          jobId: 'expired-stale-job-id',
          updatedAt: Date.now() - 7 * 60 * 60 * 1000,
          questionCount: 10,
          difficulty: 'moderate',
          generatedCount: 0,
        })
      );
    }, uid);

    await page.goto(`${BASE_URL}/create-quiz?tab=forge`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('AI PDF Forge', { exact: true })).toBeVisible({ timeout: 20000 });
    await page.waitForTimeout(1500);

    // Expired entry must be cleaned locally without hitting /api/forge/jobs/...
    const remainingJob = await page.evaluate((userId) => localStorage.getItem(`quorena_forge_job_${userId}`), uid);
    expect(remainingJob).toBeNull();
    expect(forgeJobGets).toHaveLength(0);

    // Intercept POST /api/forge/jobs so emulator runs without needing a live Gemini key
    await page.route('**/api/forge/jobs', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Gemini API key not configured in emulator test' }),
        });
        return;
      }
      await route.continue();
    });

    // Upload a real 60-page PDF and observe real extraction progress bar updates
    const pdfBuffer = buildMultiPagePdf(60);
    const fileInput = page.locator('input[type="file"]');
    await fileInput.waitFor({ state: 'attached', timeout: 20000 });
    await fileInput.setInputFiles({
      name: 'OOPS-sample.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });
    await page.getByRole('button', { name: /Moderate/i }).first().click();

    const seenPages = new Set<string>();
    const observerPromise = page.evaluate(() => {
      return new Promise<string[]>((resolve) => {
        const seen: string[] = [];
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          obs.disconnect();
          resolve(seen);
        };
        const obs = new MutationObserver(() => {
          const text = document.body.innerText || '';
          const m = text.match(/Reading page\s+\d+\s+of\s+60/);
          if (m && seen[seen.length - 1] !== m[0]) seen.push(m[0]);
          if (text.includes('Reading page 60 of 60') || text.includes('Failed at:')) {
            setTimeout(done, 150);
          }
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        setTimeout(done, 10000);
      });
    });

    await page.getByRole('button', { name: /Generate Questions/i }).click();
    if (SHOT_DIR) {
      await page.getByRole('progressbar').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(120);
      await page.screenshot({ path: join(SHOT_DIR, 'after_forge_pdf_extraction_progress.png'), fullPage: false }).catch(() => {});
    }

    const observed = await observerPromise;
    for (const s of observed) seenPages.add(s);
    expect(seenPages.size, `Expected real PDF extraction progress text, saw: ${JSON.stringify([...seenPages])}`).toBeGreaterThan(0);

    const fatalErrors = errors.filter(
      e => !e.includes('503') && !e.includes('Gemini API key not configured') && !e.includes('Failed to load resource')
    );
    expect(fatalErrors, fatalErrors.join('\n')).toHaveLength(0);
    expect(unexpectedHttp, unexpectedHttp.join('\n')).toHaveLength(0);
  });

  test('renders inline backtick code as styled <code> elements with zero raw backticks on Question Review', async ({ page }) => {
    test.setTimeout(60_000);
    const errors: string[] = [];
    const unexpectedHttp: string[] = [];

    page.on('pageerror', e => errors.push(`PAGEERROR: ${e.message}`));
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('response', res => {
      if (res.status() >= 400) unexpectedHttp.push(`${res.status()} ${res.url()}`);
    });

    const uid = await signInCommander(page);
    expect(uid.length).toBeGreaterThan(0);

    const sampleDraft = {
      timestamp: Date.now(),
      activeTab: 'forge',
      difficulty: 'moderate',
      generatedQuestions: [
        {
          text: 'When `CollegeLibrary` extends `Library`, which method overrides `display()`?',
          options: [
            'Declare `display()` with the same signature in `CollegeLibrary`',
            'Rename `Library` to `Vehicle` and call `wait()`',
            'Assign `balance = 1000` inside `Account`',
            'Override `SavingsAccount` with `static` constructor',
          ],
          correctAnswerIndex: 0,
          explanation: 'Subclass `CollegeLibrary` overrides `Library` method `display()` by matching its signature and computing time complexity $O(1)$.',
        },
        {
          text: 'In `SavingsAccount` extending `Account`, what does `balance = 1000` initialize when combined with `Car` and `Vehicle`?',
          options: [
            'The inherited field on `Account`',
            'Only a local variable inside `wait()`',
            'An immutable constant inside `Library`',
            'A static reference to `CollegeLibrary`',
          ],
          correctAnswerIndex: 0,
          explanation: 'Field `balance = 1000` belongs to `Account` instances, similar to fields inherited from `Vehicle` by `Car`.',
        },
        {
          text: 'Which snippet prints the value of $x^2 + 1$ safely?',
          options: [
            'Call `display()` after locking the monitor with `wait()`',
            'Delete `Account` before referencing `SavingsAccount`',
            'Cast `Library` directly to `Car`',
            'Ignore `Vehicle` inheritance rules',
          ],
          correctAnswerIndex: 0,
          explanation: 'Use `wait()` inside a synchronized block before calling `display()`.',
        },
      ],
    };

    await page.goto(`${BASE_URL}/create-quiz`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(({ userId, draft }) => {
      localStorage.setItem(`ka_draft_${userId}`, JSON.stringify(draft));
    }, { userId: uid, draft: sampleDraft });

    await page.goto(`${BASE_URL}/create-quiz`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Restore Draft' }).click();
    await expect(page.getByRole('heading', { name: 'Question Review' })).toBeVisible({ timeout: 20000 });
    await expect(page.getByText('3 Questions Prepared')).toBeVisible({ timeout: 15000 });

    // Expand notes on Q1 so explanation inline code + math are verified & visible
    await page.getByRole('button', { name: 'Show notes' }).first().click();

    const reviewCheck = await page.evaluate(() => {
      const main = document.querySelector('#main-content') || document.body;
      const codeTexts = Array.from(main.querySelectorAll('code')).map(el => (el.textContent || '').trim());
      const hasRawBacktick = (main.textContent || '').includes('`');
      const hasMath = main.querySelectorAll('[aria-label^="math:"]').length;
      return { codeTexts, hasRawBacktick, hasMath };
    });

    expect(reviewCheck.hasRawBacktick).toBe(false);
    expect(reviewCheck.codeTexts).toEqual(
      expect.arrayContaining(['CollegeLibrary', 'Library', 'display()', 'Account', 'SavingsAccount', 'Vehicle', 'Car', 'wait()', 'balance = 1000'])
    );
    expect(reviewCheck.hasMath).toBeGreaterThanOrEqual(2);

    if (SHOT_DIR) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(SHOT_DIR, 'after_question_review_inline_code_desktop_light.png'), fullPage: true });
      await page.evaluate(() => {
        const root = document.documentElement;
        root.classList.remove('light');
        root.classList.add('dark');
        root.style.colorScheme = 'dark';
      });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(SHOT_DIR, 'after_question_review_inline_code_desktop_dark.png'), fullPage: true });
    }

    // Also verify CREATE ARENA writes cleanly under real firestore.rules (regression guard for participant ready: false).
    await page.getByRole('button', { name: /CREATE ARENA/i }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await dialog.getByLabel(/Arena Designation/i).fill('Java OOP Arena');
    await dialog.getByRole('button', { name: /CREATE ARENA/i }).click();
    await expect(page).toHaveURL(/\/battle\/[A-Z0-9]{6}$/, { timeout: 20000 });
    await expect(page.getByText(/Missing or insufficient permissions/i)).toHaveCount(0);

    expect(errors, errors.join('\n')).toHaveLength(0);
    expect(unexpectedHttp, unexpectedHttp.join('\n')).toHaveLength(0);
  });
});

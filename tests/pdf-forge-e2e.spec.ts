import { test, expect, type Page } from '@playwright/test';

const BASE_URL = process.env.QA_BASE_URL || 'http://127.0.0.1:3456';
const IS_EMULATOR = process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true';

function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamBody = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'utf8')} >>\nstream\n${streamBody}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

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

async function signInCommander(page: Page) {
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill('commander@test.local');
  await page.locator('input[type="password"]').fill('Test123456!');
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(/\/commander/, { timeout: 45000 });
}

test.describe('PDF Forge client extraction & Retry recovery', () => {
  test.skip(!IS_EMULATOR, 'Requires NEXT_PUBLIC_FIREBASE_EMULATOR=true with live Auth/Firestore/RTDB emulators');

  test('recovers on Retry after offline PDF reader chunk failure and extracts PDF text cleanly', async ({ context, page }) => {
    const pdfBuffer = buildMinimalPdf(
      'Photosynthesis converts solar energy, carbon dioxide, and water into glucose and oxygen in chloroplasts.'
    );

    const errors: string[] = [];
    page.on('pageerror', e => errors.push(`PAGEERROR: ${e.message}`));
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await signInCommander(page);
    await page.goto(`${BASE_URL}/create-quiz?tab=forge`, { waitUntil: 'domcontentloaded' });

    const fileInput = page.locator('input[type="file"]');
    await fileInput.waitFor({ state: 'attached', timeout: 20000 });
    await fileInput.setInputFiles({
      name: 'biology-notes.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });
    await page.getByRole('button', { name: /Hard/i }).first().click();

    // Simulate DevTools Offline before the first dynamic pdfjs chunk import
    await context.setOffline(true);
    await page.getByRole('button', { name: /Generate Questions/i }).click();

    const forgeTab = page.getByLabel('AI Forge');
    await expect(forgeTab.getByText('Failed at: Extracting text')).toBeVisible({ timeout: 15000 });
    await expect(forgeTab.getByText(/offline.*PDF reader/i)).toBeVisible({ timeout: 5000 });

    // Restore connectivity and verify Retry loads pdfjs + worker and submits extracted text to /api/forge/jobs
    await context.setOffline(false);
    const forgeActionPromise = page.waitForRequest(
      req => req.method() === 'POST' && req.url().includes('/api/forge/jobs'),
      { timeout: 20000 }
    );
    await page.getByRole('button', { name: /Retry/i }).click();
    await forgeActionPromise;

    await expect(forgeTab.getByText('Failed at: Extracting text')).toHaveCount(0);

    const fatalOnlineErrors = errors.filter(
      e => !e.includes('ERR_INTERNET_DISCONNECTED') && !e.includes('Failed to fetch') && !e.includes('ChunkLoadError')
    );
    expect(fatalOnlineErrors, fatalOnlineErrors.join('\n')).toHaveLength(0);
  });
});

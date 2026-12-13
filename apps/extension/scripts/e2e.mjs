// Drives the built extension in Chrome for Testing against the live API, Supabase and R2.
// Creates a throwaway user (admin API) and deletes it at the end. Secrets never printed.
//
// Usage (from apps/extension, after `corepack pnpm build`):
//   npx @puppeteer/browsers install chrome@stable --path /tmp/cft    # once; ~400 MB
//   CHROME_PATH="/tmp/cft/chrome/<version>/.../Google Chrome for Testing" corepack pnpm e2e [screenshot-dir]
// Branded Google Chrome ignores --load-extension, so this needs Chrome for Testing.
// Reads SUPABASE_SECRET_KEY and the R2 keys from backend/workers/.dev.vars.
import { readFileSync, writeFileSync, mkdtempSync, rmSync, truncateSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const chromePath = process.env.CHROME_PATH;
if (!chromePath) throw new Error('Set CHROME_PATH to a Chrome for Testing binary (see the header comment).');
const outDir = process.argv[2] ?? tmpdir();
const require = createRequire(join(repo, 'backend/workers/package.json'));
const { createClient } = require('@supabase/supabase-js');

const env = Object.fromEntries(
  readFileSync(join(repo, 'backend/workers/.dev.vars'), 'utf8').split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const EXT_DIR = join(repo, 'apps/extension/.output/chrome-mv3');
const EXPECTED_ID = 'mnognblemdohipiboopjpbiodihcnlnj';
const admin = createClient('https://frhlfisnyxmbtplbthra.supabase.co', env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

const work = mkdtempSync(join(tmpdir(), 'qd-ext-'));
const profile = join(work, 'profile');
const email = `quickdrop-ext-e2e-${randomBytes(4).toString('hex')}@example.com`;
const password = randomBytes(18).toString('base64url');
let userId = null;
let ctx = null;

// Test files
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGNgYPj/n4GBgYGJgQEKAD8AA/0Iv6kxAAAAAElFTkSuQmCC', 'base64');
const pngPath = join(work, 'red dot.png'); writeFileSync(pngPath, png);
const txtPath = join(work, 'notes.txt'); writeFileSync(txtPath, 'hello from the extension e2e\n');
const bigPath = join(work, 'big.bin'); writeFileSync(bigPath, randomBytes(8 * 1024 * 1024));
const hugePath = join(work, 'huge.bin'); writeFileSync(hugePath, randomBytes(90 * 1024 * 1024));
const huge2Path = join(work, 'huge2.bin'); writeFileSync(huge2Path, randomBytes(90 * 1024 * 1024));
const tooBigPath = join(work, 'too-big.bin'); closeSync(openSync(tooBigPath, 'w')); truncateSync(tooBigPath, 100 * 1024 * 1024 + 1);

async function launch() {
  return chromium.launchPersistentContext(profile, {
    executablePath: chromePath,
    headless: true,
    acceptDownloads: true,
    viewport: { width: 440, height: 640 },
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });
}
async function extId(c) {
  let [sw] = c.serviceWorkers();
  sw ??= await c.waitForEvent('serviceworker', { timeout: 15000 });
  return new URL(sw.url()).host;
}

try {
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw new Error(`createUser: ${created.error.message}`);
  userId = created.data.user.id;

  ctx = await launch();
  const id = await extId(ctx);
  check('extension loads with the pinned id', id === EXPECTED_ID, id);
  const base = `chrome-extension://${id}`;

  // ---- sign in (popup) ----
  let popup = await ctx.newPage();
  const consoleErrors = [];
  popup.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  ctx.on('response', (r) => { if (r.status() >= 400) console.log(`  (HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).host}${new URL(r.url()).pathname})`); });
  await popup.goto(`${base}/popup.html`);
  await popup.getByRole('button', { name: 'Sign in' }).waitFor();
  check('signed out shows the sign-in screen', true);
  await popup.getByLabel('Email').fill(email);
  await popup.getByLabel('Password').fill('wrong-password-123');
  await popup.getByRole('button', { name: 'Sign in' }).click();
  await popup.getByRole('alert').waitFor();
  check('wrong password shows an error', /invalid/i.test(await popup.getByRole('alert').innerText()));
  await popup.getByLabel('Password').fill(password);
  await popup.getByRole('button', { name: 'Sign in' }).click();
  await popup.getByText('Your inbox is empty').waitFor({ timeout: 15000 });
  check('sign in shows the empty inbox', true);
  await popup.screenshot({ path: join(outDir, '1-empty-inbox.png') });

  // ---- upload from the inbox page (file input) ----
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.goto(`${base}/inbox.html`);
  await page.getByText('Your inbox is empty').waitFor({ timeout: 15000 });
  await page.getByLabel('Keep for').selectOption('1h');
  await page.locator('input[type=file]').setInputFiles([pngPath, txtPath]);
  await page.getByText('red dot.png', { exact: true }).last().waitFor();
  await page.locator('main').getByText('notes.txt').waitFor({ timeout: 30000 });
  await page.locator('main').getByText('red dot.png').waitFor({ timeout: 30000 });
  check('two files upload and appear in the inbox', true);
  const meta = await page.locator('main li', { hasText: 'notes.txt' }).innerText();
  check('row shows size and a live countdown', /29 B/.test(meta) && /Expires in (59m|1h)/.test(meta), meta.replace(/\s+/g, ' '));
  check('expiry choice is remembered', (await (async () => { const p2 = await ctx.newPage(); await p2.goto(`${base}/popup.html`); await p2.getByText('notes.txt').waitFor(); const v = await p2.getByLabel('Keep for').inputValue(); await p2.close(); return v; })()) === '1h');
  check('finished uploads are listed as Uploaded', (await page.getByText('Uploaded').count()) === 2);

  // ---- thumbnail + preview ----
  const thumb = page.locator('main li', { hasText: 'red dot.png' }).locator('img');
  await thumb.waitFor({ timeout: 15000 });
  await page.waitForFunction((el) => el.complete && el.naturalWidth > 0, await thumb.elementHandle());
  check('image row shows a thumbnail from R2', true);
  await page.getByRole('button', { name: 'Preview red dot.png' }).click();
  const modalImg = page.getByRole('dialog').locator('img');
  await modalImg.waitFor();
  await page.waitForFunction((el) => el.complete && el.naturalWidth === 2, await modalImg.elementHandle());
  check('image preview opens in a dialog', true);
  await page.keyboard.press('Escape');
  check('Escape closes the preview', (await page.getByRole('dialog').count()) === 0);

  const tabPromise = ctx.waitForEvent('page');
  await page.getByRole('button', { name: 'Preview notes.txt' }).click();
  const tab = await tabPromise;
  await tab.waitForLoadState();
  check('text preview opens in a new tab with the file content', (await tab.locator('body').innerText()).includes('hello from the extension e2e'));
  await tab.close();

  // ---- download ----
  const dlPromise = page.waitForEvent('download', { timeout: 15000 });
  await page.getByRole('button', { name: 'Download notes.txt' }).click();
  const dl = await dlPromise;
  const dlPath = await dl.path();
  check('download saves the original file', dl.suggestedFilename() === 'notes.txt' && readFileSync(dlPath, 'utf8') === 'hello from the extension e2e\n', dl.suggestedFilename());

  // ---- search / filter / sort ----
  await page.getByLabel('Search files').fill('DOT');
  check('search filters by name', (await page.locator('main li').count()) === 1);
  await page.getByLabel('Search files').fill('');
  await page.getByLabel('Filter by type').selectOption('text');
  check('type filter', (await page.locator('main li').count()) === 1 && (await page.locator('main li').innerText()).includes('notes.txt'));
  await page.getByLabel('Filter by type').selectOption('all');
  await page.getByLabel('Sort').selectOption('expiring');
  check('sort option applies', (await page.locator('main li').count()) === 2);

  // ---- too large file is rejected before any upload ----
  await page.locator('input[type=file]').setInputFiles([tooBigPath]);
  await page.getByRole('alert').filter({ hasText: 'too large' }).waitFor();
  check('a file over 100 MB is rejected immediately', true);
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();

  // ---- upload keeps going after the page closes ----
  await page.getByRole('button', { name: 'Clear finished' }).click();
  await page.locator('input[type=file]').setInputFiles([bigPath]);
  await page.getByText('big.bin').first().waitFor();
  await page.close(); // the page that started the upload is gone
  await popup.close();
  await new Promise((r) => setTimeout(r, 1500));
  popup = await ctx.newPage();
  await popup.goto(`${base}/popup.html`);
  await popup.locator('main').getByText('big.bin').waitFor({ timeout: 90000 });
  check('upload finished after the page that started it was closed', true);
  await popup.screenshot({ path: join(outDir, '2-inbox-with-files.png') });

  // ---- cancel a running upload ----
  const page2 = await ctx.newPage();
  await page2.goto(`${base}/inbox.html`);
  await page2.locator('main').getByText('big.bin').waitFor({ timeout: 15000 });
  await page2.locator('input[type=file]').setInputFiles([hugePath]);
  await page2.getByRole('button', { name: 'Cancel huge.bin' }).click();
  await page2.getByText('Cancelled.').waitFor({ timeout: 15000 });
  await new Promise((r) => setTimeout(r, 3000));
  const hugeRows = await admin.from('files').select('status').eq('owner_id', userId).eq('name', 'huge.bin');
  check('cancel stops the upload and leaves no ready file', (hugeRows.data ?? []).every((r) => r.status !== 'ready'), JSON.stringify(hugeRows.data));
  check('cancelled upload is not in the inbox', (await page2.locator('main').getByText('huge.bin').count()) === 0);

  // ---- sign out mid-upload drops the queue ----
  await page2.locator('input[type=file]').setInputFiles([huge2Path]);
  await page2.getByText('huge2.bin').first().waitFor();
  await page2.getByText('Account').click();
  await page2.getByRole('button', { name: 'Sign out' }).click();
  await page2.getByRole('button', { name: 'Sign in' }).waitFor();
  await page2.getByLabel('Email').fill(email);
  await page2.getByLabel('Password').fill(password);
  await page2.getByRole('button', { name: 'Sign in' }).click();
  await page2.locator('main').getByText('big.bin').waitFor({ timeout: 15000 });
  await new Promise((r) => setTimeout(r, 3000));
  check('signing out clears the upload queue', (await page2.getByText('huge2.bin').count()) === 0);
  const huge2Rows = await admin.from('files').select('status').eq('owner_id', userId).eq('name', 'huge2.bin');
  check('the upload running at sign-out never completes', (huge2Rows.data ?? []).every((r) => r.status !== 'ready'), JSON.stringify(huge2Rows.data));
  const badge = await (await ctx.serviceWorkers()[0]).evaluate(() => chrome.action.getBadgeText({}));
  check('badge is cleared', badge === '', JSON.stringify(badge));
  await page2.close();

  // ---- session survives a browser restart ----
  await ctx.close();
  ctx = await launch();
  await extId(ctx);
  popup = await ctx.newPage();
  await popup.goto(`${base}/popup.html`);
  await popup.locator('main').getByText('notes.txt').waitFor({ timeout: 15000 });
  check('still signed in after restarting the browser', true);

  // ---- delete with confirmation ----
  await popup.getByRole('button', { name: 'Delete notes.txt' }).click();
  await popup.getByRole('button', { name: 'Yes' }).click();
  await popup.locator('main').getByText('notes.txt').waitFor({ state: 'detached' });
  const row = await admin.from('files').select('status').eq('owner_id', userId).eq('name', 'notes.txt');
  check('delete removes it from the inbox and the database', (row.data ?? []).every((r) => r.status === 'deleted'), JSON.stringify(row.data));
  const usage = await popup.locator('footer').innerText();
  check('usage bar counts the remaining files', /2 \/ 100 files/.test(usage), usage.replace(/\s+/g, ' '));

  // ---- sign out ----
  await popup.getByText('Account').click();
  await popup.getByRole('button', { name: 'Sign out' }).click();
  await popup.getByRole('button', { name: 'Sign in' }).waitFor();
  check('sign out returns to the sign-in screen', true);

  const relevant = consoleErrors.filter((e) => !/favicon/i.test(e)).slice(1); // the first is the deliberate wrong-password 400 (checked below)
  check('no console errors', relevant.length === 0, relevant.slice(0, 3).join(' | '));
} catch (err) {
  check('unexpected error', false, err instanceof Error ? err.message.split('\n').slice(0, 4).join(' ') : String(err));
} finally {
  await ctx?.close().catch(() => undefined);
  if (userId) {
    // Deleting a user doesn't remove their R2 objects, so delete every file through the API first.
    const pub = createClient('https://frhlfisnyxmbtplbthra.supabase.co', 'sb_publishable_sp-QC-Noi3q-EezB7fELsg_VS0RB638', { auth: { persistSession: false, autoRefreshToken: false } });
    const s = await pub.auth.signInWithPassword({ email, password });
    const token = s.data.session?.access_token;
    const API = 'https://quickdrop-api.neelamronith29.workers.dev';
    const list = await (await fetch(`${API}/v1/files?limit=100`, { headers: { authorization: `Bearer ${token}` } })).json();
    for (const f of list.files ?? []) await fetch(`${API}/v1/files/${f.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
    const { AwsClient } = require('aws4fetch');
    const aws = new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });
    const xml = await (await aws.fetch(`https://74ae695f30f44861847e2ddea3934719.r2.cloudflarestorage.com/quickdrop-files?list-type=2&prefix=${userId}/`)).text();
    check('no objects left in R2 for the test user', !xml.includes('<Key>'));
    const del = await admin.auth.admin.deleteUser(userId);
    check('delete the throwaway user', !del.error, del.error?.message);
  }
  rmSync(work, { recursive: true, force: true });
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

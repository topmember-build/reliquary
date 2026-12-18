// Optional developer tool: capture the inspector at 1440x900 (2x) with Playwright.
// Playwright is NOT a dependency of Reliquary. Install it wherever you like, then
// either make it resolvable or point PLAYWRIGHT_MODULE at playwright's entry file:
//   PLAYWRIGHT_MODULE=C:/path/to/node_modules/playwright node tools/capture-inspector.mjs
//
// Start the inspector first:  node src/cli.mjs inspector cases/cinder
// Screenshots and an evidence JSON are written to media/.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
if (process.env.PLAYWRIGHT_MODULE) {
  ({ chromium } = require(resolve(process.env.PLAYWRIGHT_MODULE)));
} else {
  try { ({ chromium } = require('playwright')); }
  catch { console.error('Playwright is not resolvable. Set PLAYWRIGHT_MODULE to its package entry.'); process.exit(2); }
}

const url = process.argv[2] || 'http://127.0.0.1:4180/';
const outDir = process.argv[3] || 'media';
const rel = process.argv[4] || 'heldout/000.cind';
const edits = [
  { path: 'meta.name', value: 'Wren the Bold' },
  { path: 'meta.gold', value: '777777' }
];
const attr = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
let problems = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`.file-item[data-rel="${attr(rel)}"]`);
  await page.click(`.file-item[data-rel="${attr(rel)}"]`);
  await page.waitForFunction((sample) => {
    const badge = document.querySelector('#oracleBadge')?.textContent || '';
    const title = document.querySelector('#byteTitle')?.textContent || '';
    return title === sample && badge === 'ORIGINAL APP ACCEPTS' && document.querySelectorAll('.hex-row').length > 0;
  }, rel, { timeout: 20000 });
  await page.waitForTimeout(500);

  const readState = () => page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const val = (p) => document.querySelector(`#fieldsForm [data-path="${p}"]`)?.value;
    let oracle = null;
    try { oracle = JSON.parse(document.querySelector('#oracleRaw')?.textContent || 'null'); } catch {}
    return {
      activeFile: q('.file-item.active')?.dataset.rel || null,
      byteTitle: q('#byteTitle')?.textContent || null,
      byteStats: q('#byteStats')?.textContent || null,
      oracleBadge: q('#oracleBadge')?.textContent || null,
      oracleMain: q('#oracleMain')?.innerText || null,
      bodyCrc32: oracle?.body_crc32 ?? null,
      bodyLen: oracle?.body_len ?? null,
      oracle,
      formatTitle: q('#formatTitle')?.textContent || null,
      codecHash: q('#codecHash')?.textContent || null,
      livePill: q('#livePill')?.textContent || null,
      name: val('meta.name') ?? null,
      gold: val('meta.gold') ?? null,
      changedHexOffsets: Array.from(document.querySelectorAll('.hex-byte.changed')).map((e) => Number(e.dataset.off)),
      changedAscii: Array.from(document.querySelectorAll('.hex-ascii .changed')).map((e) => e.textContent).join('')
    };
  });

  const before = await readState();
  await page.screenshot({ path: join(outDir, 'inspector-01-heldout-original.png') });

  for (const e of edits) {
    const input = page.locator(`#fieldsForm [data-path="${attr(e.path)}"]`);
    await input.click();
    await input.fill(e.value);
    await page.waitForTimeout(120);
  }
  await page.waitForFunction(() => {
    const badge = document.querySelector('#oracleBadge')?.textContent || '';
    const who = document.querySelector('.oracle-main .who')?.textContent || '';
    const main = document.querySelector('#oracleMain')?.innerText || '';
    const stats = document.querySelector('#byteStats')?.textContent || '';
    return badge === 'ORIGINAL APP ACCEPTS' && who === 'Wren the Bold' && main.includes('777,777') && stats.includes('changed');
  }, null, { timeout: 20000 });
  await page.waitForTimeout(500);
  const after = await readState();
  await page.screenshot({ path: join(outDir, 'inspector-02-heldout-edited.png') });

  const ok = problems.length === 0 &&
    after.oracleBadge === 'ORIGINAL APP ACCEPTS' &&
    after.name === 'Wren the Bold' && after.gold === '777777' &&
    after.changedHexOffsets.length > 0 && after.activeFile === rel;
  const evidence = {
    capturedAt: new Date().toISOString(),
    url,
    viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
    sample: rel,
    edits,
    before,
    after,
    oracleAcceptedAfterEdit: after.oracleBadge === 'ORIGINAL APP ACCEPTS',
    ok,
    problems
  };
  writeFileSync(join(outDir, 'inspector-edit-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');

  console.log(JSON.stringify({
    ok,
    before: { name: before.name, gold: before.gold, bytes: before.byteStats, badge: before.oracleBadge },
    after: { name: after.name, gold: after.gold, bytes: after.byteStats, badge: after.oracleBadge, changed: after.changedHexOffsets.length, changedOffsets: after.changedHexOffsets, oracleMain: after.oracleMain.replace(/\n/g, ' | ') },
    problems
  }, null, 2));
  if (!ok) process.exitCode = 1;
} finally {
  await browser.close();
}

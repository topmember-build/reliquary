// Optional developer tool: record the live inspector interaction with Playwright.
// Playwright is NOT a dependency of Reliquary. Point PLAYWRIGHT_MODULE at its entry:
//   PLAYWRIGHT_MODULE=C:/path/to/node_modules/playwright node tools/record-demo.mjs
// Start the inspector first:  node src/cli.mjs inspector cases/cinder --port 4180
// Old WebM files in the output directory are removed, then the new raw recording
// is written there as reliquary-raw.webm, ready for captions + MP4.
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';

const require = createRequire(import.meta.url);
let chromium;
if (process.env.PLAYWRIGHT_MODULE) {
  ({ chromium } = require(resolve(process.env.PLAYWRIGHT_MODULE)));
} else {
  try { ({ chromium } = require('playwright')); }
  catch { console.error('Playwright is not resolvable. Set PLAYWRIGHT_MODULE to its package entry.'); process.exit(2); }
}

const url = process.argv[2] || 'http://127.0.0.1:4180/';
const outDir = process.argv[3] || 'media/tmp-demo';
const rel = 'heldout/000.cind';
const outAbs = resolve(outDir);
if (outAbs === resolve('.') || outAbs === resolve('..') || outAbs === dirname(outAbs)) {
  console.error(`Refusing to use unsafe output directory: ${outAbs}`);
  process.exit(2);
}
mkdirSync(outAbs, { recursive: true });
// Only clear old recordings; never recursively delete a user-supplied directory.
for (const f of readdirSync(outAbs)) {
  if (/\.webm$/i.test(f)) rmSync(join(outAbs, f), { force: true });
}

const browser = await chromium.launch();
const problems = [];
let savedVideo = null;
let state = null;
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
    recordVideo: { dir: outAbs, size: { width: 1440, height: 900 } }
  });
  const page = await context.newPage();
  const video = page.video();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });

  const t0 = Date.now();
  const mark = (label) => console.log(`[demo] ${((Date.now() - t0) / 1000).toFixed(2)}s ${label}`);
  const sleep = (ms) => page.waitForTimeout(ms);
  const moveTo = async (x, y, steps = 24) => {
    await page.mouse.move(x, y, { steps });
    await sleep(90);
  };
  const centerOf = async (selector) => {
    const box = await page.locator(selector).first().boundingBox();
    if (!box) throw new Error(`missing selector ${selector}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
  };
  const clickSelector = async (selector, settle = 260) => {
    const c = await centerOf(selector);
    await moveTo(c.x, c.y);
    await page.locator(selector).first().click();
    await sleep(settle);
  };
  const editField = async (selector, value, delay = 85) => {
    await clickSelector(selector);
    const input = page.locator(selector).first();
    await input.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await sleep(160);
    await page.keyboard.press('Backspace');
    await sleep(260);
    await page.keyboard.type(value, { delay });
    await sleep(900);
  };

  await page.addInitScript(() => {
    window.addEventListener('DOMContentLoaded', () => {
      const cursor = document.createElement('div');
      cursor.id = 'demo-cursor';
      cursor.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;border:2px solid #f5b83d;background:rgba(245,184,61,.22);box-shadow:0 0 0 4px rgba(245,184,61,.12);z-index:2147483647;pointer-events:none;transition:width .12s,height .12s,margin .12s,background .12s;';
      document.body.appendChild(cursor);
      window.addEventListener('mousemove', (e) => {
        cursor.style.left = `${e.clientX}px`;
        cursor.style.top = `${e.clientY}px`;
      }, { passive: true });
      window.addEventListener('mousedown', () => {
        cursor.style.width = '26px'; cursor.style.height = '26px'; cursor.style.margin = '-13px 0 0 -13px'; cursor.style.background = 'rgba(245,184,61,.42)';
      });
      window.addEventListener('mouseup', () => {
        cursor.style.width = '18px'; cursor.style.height = '18px'; cursor.style.margin = '-9px 0 0 -9px'; cursor.style.background = 'rgba(245,184,61,.22)';
      });
    });
  });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`.file-item[data-rel="${rel}"]`);
  await page.waitForFunction(() => document.querySelector('#oracleBadge')?.textContent === 'ORIGINAL APP ACCEPTS', null, { timeout: 20000 });
  const fileInfo = await page.evaluate(async (r) => {
    const s = await (await fetch('/api/state')).json();
    return [...(s.files || []), ...(s.heldout || [])].find((f) => f.rel === r) || null;
  }, rel);
  if (!fileInfo) throw new Error(`sample ${rel} is not listed by the inspector`);
  const expectedBytes = `${Number(fileInfo.bytes).toLocaleString('en-US')} bytes`;
  await page.mouse.move(720, 140);
  await sleep(1900);
  mark('page ready');

  // 1. Click the held-out save in the left file list.
  const fileItem = await centerOf(`.file-item[data-rel="${rel}"]`);
  await moveTo(fileItem.x, fileItem.y, 30);
  mark('click heldout');
  await page.locator(`.file-item[data-rel="${rel}"]`).click();
  await page.waitForFunction(({ r, expected }) => {
    const active = document.querySelector('.file-item.active')?.dataset.rel;
    const badge = document.querySelector('#oracleBadge')?.textContent;
    const title = document.querySelector('#byteTitle')?.textContent;
    const stats = document.querySelector('#byteStats')?.textContent || '';
    return active === r && badge === 'ORIGINAL APP ACCEPTS' && title === r && stats.includes(expected) && /unchanged/.test(stats);
  }, { r: rel, expected: expectedBytes }, { timeout: 20000 });
  mark('heldout loaded');
  await sleep(1500);

  // 2. Point at the proof chips.
  const chips = await page.locator('#heroChips .chip, .chip').all();
  mark('badge hover');
  const chipCenters = [];
  for (const b of chips.slice(0, 6)) {
    const box = await b.boundingBox();
    if (box) chipCenters.push({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  }
  if (chipCenters.length) {
    const target = chipCenters[Math.min(2, chipCenters.length - 1)];
    await moveTo(target.x, target.y, 30);
    await sleep(1000);
    await moveTo(Math.min(target.x + 180, 1320), target.y + 22, 30);
    await sleep(1700);
  } else {
    await moveTo(910, 150, 24);
    await sleep(1800);
  }
  mark('badge hover done');

  // 3. Edit the hero's name; the byte view and oracle rebuild as each character lands.
  mark('name edit start');
  await editField('#fieldsForm [data-path="meta.name"]', 'Wren the Bold', 95);
  await sleep(1800);
  mark('name edit done');

  // 4. Edit the gold; watch the changed-byte highlight update.
  mark('gold edit start');
  await editField('#fieldsForm [data-path="meta.gold"]', '777777', 105);
  await page.waitForFunction(() => {
    const badge = document.querySelector('#oracleBadge')?.textContent || '';
    const who = document.querySelector('.oracle-main .who')?.textContent || '';
    const main = document.querySelector('#oracleMain')?.innerText || '';
    const stats = document.querySelector('#byteStats')?.textContent || '';
    return badge === 'ORIGINAL APP ACCEPTS' && who === 'Wren the Bold' && main.includes('777,777') && /[1-9]\d* changed/.test(stats);
  }, null, { timeout: 20000 });
  mark('gold edit done');
  await sleep(1700);

  // 5. Point at the oracle dock so the viewer reads the accepted file.
  const oracleDock = await centerOf('#oracleBadge');
  await moveTo(oracleDock.x - 240, oracleDock.y - 10, 28);
  await sleep(1700);
  await moveTo(oracleDock.x, oracleDock.y, 24);
  await sleep(1100);
  const statsPill = await centerOf('#byteStats');
  await moveTo(statsPill.x, statsPill.y, 28);
  await sleep(1800);
  mark('recording done');

  state = await page.evaluate(() => ({
    active: document.querySelector('.file-item.active')?.dataset.rel,
    stats: document.querySelector('#byteStats')?.textContent,
    badge: document.querySelector('#oracleBadge')?.textContent,
    name: document.querySelector('#fieldsForm [data-path="meta.name"]')?.value,
    gold: document.querySelector('#fieldsForm [data-path="meta.gold"]')?.value,
    changedBytes: document.querySelectorAll('.hex-byte.changed').length,
    oracleMain: document.querySelector('#oracleMain')?.innerText
  }));

  await context.close();
  if (video) {
    const rawPath = await video.path();
    if (rawPath) {
      const target = join(outAbs, 'reliquary-raw.webm');
      try {
        renameSync(rawPath, target);
        savedVideo = target;
      } catch {
        savedVideo = rawPath;
      }
    }
  }
} finally {
  await browser.close();
}

const ok = problems.length === 0 &&
  state?.badge === 'ORIGINAL APP ACCEPTS' &&
  state?.active === rel &&
  state?.name === 'Wren the Bold' &&
  state?.gold === '777777' &&
  state?.changedBytes > 0;
console.log(JSON.stringify({ ok, video: savedVideo, state, problems }, null, 2));
if (!ok) process.exitCode = 1;

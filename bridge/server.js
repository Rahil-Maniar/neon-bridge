// neon-bridge daemon: keeps a dedicated, signed-in Chrome profile alive and exposes the Gemini web app
// over a localhost-only HTTP API. Started automatically by neon.js; stops itself after an idle period.
//   GET  /health                 -> {ok, sessions}
//   GET  /sessions               -> [{name, url, temp, turns, live}]
//   POST /check {model}          -> {ok, model}            (signed in + model selectable?)
//   POST /ask {session, prompt, attach[], temp, model, timeoutSec} -> {ok, answer, session, url, model, warnings[], partial, ms}
//   POST /end {session}
//   POST /shutdown
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');
const { resolvePlaywright } = require('./deps');
const { createJobs, shutdownCheck } = require('./jobs');

const pw = resolvePlaywright();
if (!pw) { console.error('playwright-core missing; run: node neon.js setup'); process.exit(1); }
const { chromium } = pw;

const HEADLESS = process.argv.includes('--headless') ? true
  : process.argv.includes('--show') ? false
  : cfg.HEADLESS;
// A normal (not headless) window, kept minimized so it never covers or takes focus from other apps.
// --show keeps it on screen.
const MINIMIZED = !HEADLESS && !process.argv.includes('--show');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const spread = (min, max) => min + Math.random() * (max - min);
const between = (min, max) => Math.floor(spread(min, max + 1));
const pause = (min, max) => sleep(between(min, max));

fs.mkdirSync(cfg.HOME, { recursive: true });
const log = (...m) => { try { fs.appendFileSync(cfg.LOG, new Date().toISOString() + ' ' + m.join(' ') + '\n'); } catch {} };

let browser, ctx, chromeProc, userAgent, userAgentMetadata, lastActivity = Date.now();
const sessions = new Map(); // name -> {page, url, temp, model, lastUsed, turns, busy}
const pointerPos = new WeakMap(); // page -> {x, y}
let uiChain = Promise.resolve();
// UI interactions (focus, typing, clicking) are serialized; waiting for replies runs in parallel.
const withUi = fn => { const run = uiChain.then(fn, fn); uiChain = run.catch(() => {}); return run; };

function loadStore() { try { return JSON.parse(fs.readFileSync(cfg.STORE, 'utf8')); } catch { return {}; } }
function saveStore() {
  const s = loadStore();
  for (const [k, v] of sessions) if (!k.startsWith('_') && !v.temp && /\/app\/[0-9a-f]+/.test(v.url || '')) s[k] = { url: v.url, turns: v.turns };
  fs.writeFileSync(cfg.STORE, JSON.stringify(s, null, 1));
}

// Keep UA Client Hints metadata aligned with the overridden User-Agent when running headless.
function buildClientHints(productOrUa) {
  const m = String(productOrUa || '').match(/(?:Headless)?Chrome\/((\d+)\.[\d.]+)/);
  const full = m ? m[1] : '131.0.0.0';
  const major = m ? m[2] : '131';
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const platformVersion = process.platform === 'win32' ? '15.0.0' : process.platform === 'darwin' ? '14.5.0' : '6.5.0';
  const architecture = process.arch === 'arm64' ? 'arm' : 'x86';
  const bitness = process.arch.includes('64') ? '64' : '32';
  return {
    brands: [
      { brand: 'Not/A)Brand', version: '24' },
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
    ],
    fullVersionList: [
      { brand: 'Not/A)Brand', version: '24.0.0.0' },
      { brand: 'Chromium', version: full },
      { brand: 'Google Chrome', version: full },
    ],
    platform,
    platformVersion,
    architecture,
    model: '',
    mobile: false,
    bitness,
    wow64: false,
  };
}

// ---------- UI & editor interaction helpers ----------
// Bring the tab to front only when hidden so Chrome doesn't throttle timers or focus events.
async function ensureVisible(page) {
  if (MINIMIZED) return; // bringToFront would restore the window over the user's apps
  const visible = await page.evaluate(() => document.visibilityState === 'visible').catch(() => false);
  if (!visible) await page.bringToFront();
}

// Smooth pointer transition so Material hover, ripple, and overlay focus handlers trigger reliably.
async function movePointer(page, tx, ty) {
  let cur = pointerPos.get(page);
  if (!cur) {
    cur = { x: spread(140, 480), y: spread(140, 360) };
    await page.mouse.move(cur.x, cur.y);
  }
  const dist = Math.hypot(tx - cur.x, ty - cur.y);
  const steps = Math.max(6, Math.min(24, Math.round(dist / spread(28, 52))));
  const cx = (cur.x + tx) / 2 + spread(-1, 1) * Math.min(80, dist * 0.18);
  const cy = (cur.y + ty) / 2 + spread(-1, 1) * Math.min(80, dist * 0.18);
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const t = u * u * (3 - 2 * u);
    const x = (1 - t) * (1 - t) * cur.x + 2 * (1 - t) * t * cx + t * t * tx + (i < steps ? spread(-1.2, 1.2) : 0);
    const y = (1 - t) * (1 - t) * cur.y + 2 * (1 - t) * t * cy + t * t * ty + (i < steps ? spread(-1.2, 1.2) : 0);
    await page.mouse.move(x, y);
    await pause(6, 18);
  }
  pointerPos.set(page, { x: tx, y: ty });
}

async function clickElement(page, locator, { timeout = 10000 } = {}) {
  await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
  const box = await locator.boundingBox({ timeout }).catch(() => null);
  if (!box || box.width < 2 || box.height < 2) return locator.click({ timeout });
  const x = box.x + box.width * spread(0.25, 0.75);
  const y = box.y + box.height * spread(0.28, 0.72);
  await movePointer(page, x, y);
  await pause(55, 160);
  await page.mouse.down();
  await pause(40, 105);
  await page.mouse.up();
}

async function pressKey(page, key) {
  await page.keyboard.down(key);
  await pause(35, 90);
  await page.keyboard.up(key);
}

async function insertLineBreak(page) {
  await page.keyboard.down('Shift');
  await pause(15, 40);
  await page.keyboard.press('Enter');
  await pause(15, 40);
  await page.keyboard.up('Shift');
}

async function typeChunk(page, text) {
  for (const ch of text) {
    await page.keyboard.type(ch, { delay: between(16, 48) });
    const wait = /[ ,.!?;:]/.test(ch) && Math.random() < 0.35 ? between(45, 115) : between(15, 58);
    await sleep(wait);
  }
}

// Quill's contenteditable editor can miss state updates when text is injected directly via fill();
// dispatch keyboard input so Angular form bindings and the send button stay in sync.
async function enterPrompt(page, input, prompt) {
  const text = String(prompt).replace(/\r\n?/g, '\n');
  await clickElement(page, input);
  await pause(220, 480);

  if (text.length <= 140) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await typeChunk(page, lines[i]);
      if (i < lines.length - 1) {
        await insertLineBreak(page);
        await pause(40, 110);
      }
    }
    return;
  }

  // Insert bulk text line-by-line, then commit the final characters via key events so Quill
  // flushes its internal change-detection cycle cleanly before submission.
  const lastNl = text.lastIndexOf('\n');
  const lastLine = text.slice(lastNl + 1);
  const tail = [...lastLine].slice(-Math.min(18, [...lastLine].length)).join('');
  const head = text.slice(0, text.length - tail.length);

  if (head) {
    const lines = head.split('\n');
    const fast = lines.length > 50;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await page.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) {
        if (fast) await page.keyboard.press('Shift+Enter');
        else { await insertLineBreak(page); await pause(10, 25); }
      }
    }
    await pause(180, 420);
  }

  if (tail) {
    await typeChunk(page, tail);
  } else {
    await page.keyboard.type(' ', { delay: between(20, 50) });
    await pause(50, 120);
    await pressKey(page, 'Backspace');
  }
}

async function startChrome() {
  const connect = () => chromium.connectOverCDP(`http://127.0.0.1:${cfg.CDP_PORT}`);
  try { browser = await connect(); }
  catch {
    const exe = cfg.findBrowser();
    if (!exe) throw new Error('No Chrome/Edge/Chromium found; set NEON_BROWSER to its path');
    const flags = [
      `--user-data-dir=${cfg.PROFILE}`,
      `--remote-debugging-port=${cfg.CDP_PORT}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1366,900',
      'about:blank',
    ];
    if (HEADLESS) flags.unshift('--headless=new');
    // Keep minimized and background tabs rendering and running at full speed.
    if (MINIMIZED) flags.unshift('--start-minimized', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding');
    chromeProc = spawn(exe, flags, { stdio: 'ignore' });
    for (let i = 0; i < 40 && !browser; i++) { await sleep(500); try { browser = await connect(); } catch {} }
    if (!browser) throw new Error('Browser did not start');
  }
  ctx = browser.contexts()[0];
  // Only override UA + Client Hints when running headless; leave standard Chrome defaults untouched.
  const bcdp = await browser.newBrowserCDPSession();
  try {
    const ver = await bcdp.send('Browser.getVersion');
    if (/HeadlessChrome/i.test(ver.userAgent || '')) {
      userAgent = ver.userAgent.replace(/HeadlessChrome/g, 'Chrome');
      userAgentMetadata = buildClientHints(ver.product || ver.userAgent);
    } else {
      userAgent = null;
      userAgentMetadata = null;
    }
  } finally {
    await bcdp.detach().catch(() => {});
  }
  if (MINIMIZED) for (const p of ctx.pages()) await minimize(p);
  browser.on('disconnected', () => { log('browser disconnected'); process.exit(1); });
}

// Chrome does not reliably honor --start-minimized, so also minimize the window through DevTools.
async function minimize(page) {
  const cdp = await ctx.newCDPSession(page);
  try {
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  } catch (e) { log('could not minimize the window:', e.message); }
  finally { await cdp.detach().catch(() => {}); }
}

const SEL = {
  input: 'div.ql-editor[contenteditable="true"]',
  send: 'button[aria-label="Send message"], button.send-button',
  mode: '[data-test-id="bard-mode-menu-button"]',
  resp: 'model-response',
  stop: 'button[aria-label^="Stop"]',
  temp: 'button[aria-label="Turn on temporary chat"]',
  file: 'input.hidden-file-input',
  chip: 'uploader-file-preview',
  uploadMenu: 'button[aria-label="Upload & tools"], button[aria-label*="upload" i][aria-label*="tool" i], button[aria-label^="Open upload file menu"]',
  uploadItem: '[data-test-id="local-images-files-uploader-button"], [role=menuitem]:has-text("Upload files"), button:has-text("Upload files")',
  abPick: 'This response is more helpful',
};

// Request results (kept 48h, so an interrupted client can collect its answer); see jobs.js.
const jobs = createJobs(cfg.RESULTS, { log });

class BridgeError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function firstVisible(locator) {
  const n = await locator.count();
  for (let i = 0; i < n; i++) if (await locator.nth(i).isVisible().catch(() => false)) return locator.nth(i);
  return null;
}

async function ensureModel(page, model) {
  const mode = page.locator(SEL.mode).first();
  try { await mode.waitFor({ timeout: 30000 }); } catch { throw new BridgeError('LAYOUT', 'Model picker not found'); }
  const label = (await mode.getAttribute('aria-label')) || '';
  if (new RegExp('currently\\s+[\\d.\\s]*' + esc(model) + '\\b', 'i').test(label)) return;
  await clickElement(page, mode);
  await pause(700, 1200);
  // Picker items look like "4 Neon" / "4 Hydrogen"; tolerate future version numbers.
  const item = await firstVisible(page.getByText(new RegExp('^\\s*[\\d.]*\\s*' + esc(model) + '\\s*$', 'i')));
  if (!item) { await page.keyboard.press('Escape'); throw new BridgeError('NO_MODEL', `"${model}" not in the model picker (current: ${label})`); }
  await clickElement(page, item);
  await pause(850, 1400);
  if (!new RegExp(esc(model), 'i').test((await mode.getAttribute('aria-label')) || '')) {
    await page.keyboard.press('Escape');
    throw new BridgeError('NO_MODEL', `Could not switch to "${model}" (not included in this account's plan?)`);
  }
}

// ctx.newPage() activates the new tab, which can restore a minimized window; open it in the background instead.
async function openTab() {
  if (!MINIMIZED) return ctx.newPage();
  const cdp = await browser.newBrowserCDPSession();
  try {
    const [page] = await Promise.all([ctx.waitForEvent('page'), cdp.send('Target.createTarget', { url: 'about:blank', background: true })]);
    await minimize(page);
    return page;
  } finally { await cdp.detach().catch(() => {}); }
}

async function newGeminiPage(url) {
  const page = await openTab();
  if (userAgent) {
    const cdp = await ctx.newCDPSession(page);
    try { await cdp.send('Emulation.setUserAgentOverride', { userAgent, userAgentMetadata }); }
    finally { await cdp.detach().catch(() => {}); }
  }
  await page.goto(url || cfg.GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  try { await page.locator(SEL.input).first().waitFor({ timeout: 30000 }); }
  catch {
    const at = page.url(); await page.close();
    if (/accounts\.google\.com|signin|ServiceLogin/i.test(at)) throw new BridgeError('SIGNED_OUT', 'Not signed in; run: node neon.js setup');
    throw new BridgeError('LAYOUT', 'Gemini input box not found at ' + at);
  }
  // Wait for Angular hydration and initial layout to settle before interacting.
  await pause(1200, 2200);
  await movePointer(page, spread(420, 880), spread(280, 560)).catch(() => {});
  return page;
}

async function openSession(name, temp, resumeUrl) {
  const page = await newGeminiPage(resumeUrl);
  const warnings = [];
  if (temp && !resumeUrl) {
    try {
      const toggle = page.locator(SEL.temp).first();
      await toggle.waitFor({ timeout: 8000 });
      await clickElement(page, toggle);
      await pause(650, 1100);
    } catch { warnings.push('temporary-chat toggle not found; this chat may be saved to history'); }
  }
  const s = { page, url: page.url(), temp, lastUsed: Date.now(), turns: 0 };
  sessions.set(name, s);
  return { s, warnings };
}

// Runs in the page: convert the latest rendered reply back to markdown.
// index: which reply to read (0-based); default the latest.
function domToMarkdown(index) {
  const replies = [...document.querySelectorAll('model-response')];
  const reply = index == null ? replies.pop() : replies[index];
  const root = reply && [...reply.querySelectorAll('message-content')].pop();
  if (!root) return '';
  const SKIP = new Set(['BUTTON', 'MAT-ICON', 'GEM-ICON', 'GEM-ICON-BUTTON', 'SOURCE-FOOTNOTE', 'SOURCES-CAROUSEL-INLINE', 'SOURCE-INLINE-CHIP', 'SUP', 'STYLE', 'SCRIPT']);
  const skipEl = el => SKIP.has(el.tagName) || el.hasAttribute('hide-from-message-actions') || el.classList.contains('code-block-decoration') || el.classList.contains('table-footer');
  const inline = n => {
    if (n.nodeType === 3) return n.textContent;
    if (n.nodeType !== 1 || skipEl(n)) return '';
    const t = n.tagName, inner = () => [...n.childNodes].map(inline).join('');
    if (t === 'B' || t === 'STRONG') { const x = inner(); return x.trim() ? `**${x}**` : x; }
    if (t === 'I' || t === 'EM') { const x = inner(); return x.trim() ? `*${x}*` : x; }
    if (t === 'CODE') return '`' + n.textContent + '`';
    if (t === 'A') return `[${inner()}](${n.getAttribute('href') || ''})`;
    if (t === 'BR') return '\n';
    return inner();
  };
  const block = (n, indent = '') => {
    if (n.nodeType === 3) return n.textContent.trim() ? n.textContent : '';
    if (n.nodeType !== 1 || skipEl(n)) return '';
    const t = n.tagName, kids = () => [...n.childNodes].map(c => block(c, indent)).join('');
    if (/^H[1-6]$/.test(t)) return '\n' + '#'.repeat(+t[1]) + ' ' + inline(n).trim() + '\n\n';
    if (t === 'P') return inline(n).trim() + '\n\n';
    if (t === 'HR') return '---\n\n';
    if (t === 'BLOCKQUOTE') return kids().trim().split('\n').map(l => '> ' + l).join('\n') + '\n\n';
    if (t === 'CODE-BLOCK') {
      const lang = ((n.querySelector('.code-block-decoration span') || {}).textContent || '').trim().toLowerCase();
      const code = (n.querySelector('code') || n).textContent.replace(/\n$/, '');
      return '```' + lang + '\n' + code + '\n```\n\n';
    }
    if (t === 'PRE') return '```\n' + n.textContent.replace(/\n$/, '') + '\n```\n\n';
    if (t === 'UL' || t === 'OL') {
      let i = 1;
      return [...n.children].filter(li => li.tagName === 'LI').map(li => {
        const bullet = t === 'OL' ? `${i++}. ` : '- ';
        let seen = false;
        const parts = [...li.childNodes].map(c => {
          if (c.nodeType === 1 && (c.tagName === 'UL' || c.tagName === 'OL')) { seen = true; return '\n' + block(c, indent + '   ').trimEnd(); }
          const txt = c.nodeType === 1 ? (c.tagName === 'P' ? inline(c) : block(c, indent + '   ')).trim() : c.textContent;
          if (!txt.trim()) return txt;
          const out = (seen ? '\n\n' + indent + '   ' : '') + txt + ' '; seen = true; return out;
        });
        return indent + bullet + parts.join('').trim();
      }).join('\n') + '\n\n';
    }
    if (t === 'TABLE') {
      const rows = [...n.querySelectorAll('tr')].map(r => [...r.children].map(c => inline(c).trim().replace(/\|/g, '\\|')));
      if (!rows.length) return '';
      return ['| ' + rows[0].join(' | ') + ' |', '| ' + rows[0].map(() => '---').join(' | ') + ' |', ...rows.slice(1).map(r => '| ' + r.join(' | ') + ' |')].join('\n') + '\n\n';
    }
    if (['SPAN', 'B', 'STRONG', 'I', 'EM', 'A', 'CODE'].includes(t)) return inline(n);
    return kids();
  };
  return block(root).replace(/\n{3,}/g, '\n\n').trim();
}

// Attach files. Gemini only creates its hidden file input once the "Upload & tools" menu is opened,
// so use the menu's "Upload files" item and its file chooser; fall back to an existing input.
async function uploadFiles(page, files) {
  const menu = await firstVisible(page.locator(SEL.uploadMenu));
  if (!menu) {
    if (await page.locator(SEL.file).count()) return page.locator(SEL.file).first().setInputFiles(files, { timeout: 5000 });
    throw new BridgeError('LAYOUT', 'Upload button not found');
  }
  await clickElement(page, menu);
  await pause(650, 1100);
  const item = await firstVisible(page.locator(SEL.uploadItem));
  if (item) {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 12000 }).catch(() => null),
      clickElement(page, item, { timeout: 10000 }),
    ]);
    if (chooser) return chooser.setFiles(files);
  }
  try {
    if (await page.locator(SEL.file).count()) return await page.locator(SEL.file).first().setInputFiles(files, { timeout: 5000 });
  } finally { await page.keyboard.press('Escape').catch(() => {}); }
  throw new BridgeError('UPLOAD', 'Could not open Gemini\'s file upload');
}

// ---------- generated images and videos ----------
function countMedia(index) {
  const all = [...document.querySelectorAll('model-response')];
  const r = index == null ? all.pop() : all[index];
  if (!r) return { images: 0, videos: 0, pending: 0 };
  const imgs = [...r.querySelectorAll('generated-image img, single-image img')].filter(i => i.complete && i.naturalWidth > 64);
  const vids = [...r.querySelectorAll('video')].filter(v => v.currentSrc || v.src || v.querySelector('source[src]'));
  const pending = r.querySelectorAll('generated-image:not(:has(img)), [class*="loading" i] video, generated-video:not(:has(video)), [aria-label*="generating" i]').length;
  return { images: new Set(imgs.map(i => i.closest('generated-image, single-image') || i)).size, videos: vids.length, pending };
}

const extFor = type => ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' })[String(type).split(';')[0]] || '';
function uniquePath(dir, name) {
  let f = path.join(dir, name), i = 1;
  const { name: base, ext } = path.parse(name);
  while (fs.existsSync(f)) f = path.join(dir, `${base}-${++i}${ext}`);
  return f;
}

// Right after an image is made, Gemini can ignore the first click or take a while to prepare the
// full-size file, so click again if nothing starts, and wait longer once a download is under way.
async function viaDownloadButton(page, button, dir, { startMs = 40000, finishMs = 240000, clicks = 3 } = {}) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dir, eventsEnabled: true });
    let name = null, guid = null, onBegin = () => {}, onEnd = () => {};
    const started = new Promise(res => { onBegin = res; });
    const finished = new Promise(res => { onEnd = res; });
    cdp.on('Browser.downloadWillBegin', e => { if (!guid) { guid = e.guid; name = e.suggestedFilename; onBegin(true); } });
    cdp.on('Browser.downloadProgress', e => { if (e.guid === guid && e.state !== 'inProgress') onEnd(e.state); });
    const within = (p, ms) => Promise.race([p, sleep(ms).then(() => null)]);
    let began = false;
    for (let i = 1; i <= clicks && !began; i++) {
      await button.hover({ timeout: 5000 }).catch(() => {});
      await button.click({ force: true });
      began = !!(await within(started, startMs));
      if (!began) log(`media download: nothing started ${startMs / 1000}s after click ${i}`);
    }
    if (!began) return null;
    const state = await within(finished, finishMs);
    if (state !== 'completed') { log('media download did not complete:', state || 'timed out'); return null; }
    const tmp = path.join(dir, guid), f = uniquePath(dir, (name || guid).replace(/[\\/:*?"<>|]/g, '_'));
    fs.renameSync(tmp, f);
    return f;
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
    await cdp.detach().catch(() => {});
  }
}

async function viaPage(page, handle, dir, label) {
  const r = await handle.evaluate(async el => {
    const toB64 = buf => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
    if (el.tagName === 'IMG') {
      const c = document.createElement('canvas'); c.width = el.naturalWidth; c.height = el.naturalHeight;
      c.getContext('2d').drawImage(el, 0, 0);
      return { type: 'image/png', b64: c.toDataURL('image/png').split(',')[1] };
    }
    const src = el.currentSrc || el.src || (el.querySelector('source[src]') || {}).src;
    const res = await fetch(src, { credentials: 'include' });
    return { type: res.headers.get('content-type') || 'video/mp4', b64: toB64(await res.arrayBuffer()) };
  });
  const f = uniquePath(dir, label + extFor(r.type));
  fs.writeFileSync(f, Buffer.from(r.b64, 'base64'));
  return f;
}

async function saveMedia(page, dir, warnings, index) {
  fs.mkdirSync(dir, { recursive: true });
  await ensureVisible(page);
  const all = await page.locator('model-response').all();
  const reply = index == null ? all.pop() : all[index];
  const out = [];
  const items = [
    ...(await reply.locator('generated-image, single-image:not(generated-image single-image)').all()).map(c => ({ kind: 'image', c, el: c.locator('img').first() })),
    ...(await reply.locator('video').all()).map(v => ({ kind: 'video', c: v.locator('xpath=ancestor::*[.//button[contains(translate(@aria-label,"DOWNLOAD","download"),"download")]][1]'), el: v })),
  ];
  let n = 0;
  for (const it of items) {
    n++;
    let file = null;
    try {
      await it.el.hover({ timeout: 5000 }).catch(() => {});
      const btn = it.c.locator('button[aria-label*="ownload" i]').first();
      if (await btn.count()) file = await viaDownloadButton(page, btn, dir);
    } catch (e) { log('media download button failed', e.message); }
    if (!file) {
      try {
        file = await viaPage(page, await it.el.elementHandle(), dir, `gemini-${it.kind}-${n}`);
        if (it.kind === 'image') warnings.push(`image ${n}: full-size download failed; saved the on-screen copy`);
      } catch (e) { warnings.push(`${it.kind} ${n} could not be saved: ${e.message.split('\n')[0]}`); }
    }
    if (file) out.push({ type: it.kind, file, bytes: fs.statSync(file).size });
  }
  return out;
}

async function getSession(name, temp) {
  let s = sessions.get(name), warnings = [];
  if (!s) {
    const stored = loadStore()[name];
    const r = await withUi(() => openSession(name, temp, stored && stored.url));
    s = r.s; warnings = r.warnings;
    if (stored) s.turns = stored.turns || 0;
  }
  return { s, warnings };
}

// Replies still being written when their request timed out, watched in the tab that sent them
// (a reopened chat doesn't update while Gemini is still answering): request id -> promise of the
// finished result, or null if it never finished.
const lateWatch = new Map();
const LATE_WATCH_MS = 30 * 60e3;

async function ask({ requestId, session, prompt, attach = [], temp = false, model = cfg.DEFAULT_MODEL, timeoutSec = 600, mediaDir, stallSec = cfg.STALL_SEC }) {
  const t0 = Date.now();
  const name = session || ('_once_' + t0 + Math.random().toString(36).slice(2, 6));
  const { s, warnings } = await getSession(name, temp);
  if (s.busy) throw new BridgeError('BUSY', `Session "${name}" is already handling a request`);
  s.busy = true;
  let page = s.page;
  let spare = null; // the original page, still watched after a stall resend
  let keep = false; // a timed-out reply is still being watched in this page
  try {
    const chatUrl = /\/app\/[0-9a-f]+/.test(page.url()) ? page.url() : null; // null = a new chat
    let before, abBefore;
    const send = () => withUi(async () => {
      await ensureVisible(page);
      await ensureModel(page, model);
      if (attach.length) {
        const chips0 = await page.locator(SEL.chip).count();
        await uploadFiles(page, attach);
        const until = Date.now() + 120000;
        while ((await page.locator(SEL.chip).count()) < chips0 + attach.length) {
          if (Date.now() > until) throw new BridgeError('UPLOAD', 'Attachments did not appear'); await sleep(500);
        }
        await pause(1200, 1900);
      }
      before = await page.locator(SEL.resp).count();
      abBefore = await page.getByText(SEL.abPick).count();
      const input = page.locator(SEL.input).first();
      await enterPrompt(page, input, prompt);
      await pause(350, 800);
      const until = Date.now() + 120000; // Enter is ignored while uploads finish; retry until the box clears
      while (true) {
        await pressKey(page, 'Enter');
        await pause(1100, 1700);
        if (!((await input.innerText().catch(() => '')) || '').trim()) break;
        const sendBtn = await firstVisible(page.locator(SEL.send));
        if (sendBtn && !(await sendBtn.isDisabled().catch(() => true))) {
          // Enter may finish submitting while the send button is being located.
          // A disappearing button is normal if the editor cleared or a reply started.
          try {
            await sendBtn.click({ timeout: 2500 });
          } catch (error) {
            if ((await page.locator(SEL.resp).count()) > before ||
                !(await input.innerText().catch(() => '')).trim()) break;
            throw error;
          }
          await pause(1000, 1500);
          if (!((await input.innerText().catch(() => '')) || '').trim()) break;
        }
        if (Date.now() > until) throw new BridgeError('SEND', 'Prompt could not be sent');
      }
    });
    await send();

    const deadline = Date.now() + timeoutSec * 1000;
    let sentAt = Date.now(), resent = false;
    while (true) {
      if ((await page.locator(SEL.resp).count()) > before) {
        if (spare) { await spare.page.close().catch(() => {}); spare = null; }
        break;
      }
      if (spare && (await spare.page.locator(SEL.resp).count().catch(() => 0)) > spare.before) {
        log('stall: the original request answered after all');
        const extra = page;
        page = s.page = spare.page; before = spare.before; abBefore = spare.abBefore; spare = null;
        await extra.close().catch(() => {});
        warnings[warnings.length - 1] += '; the original request answered first, so that answer is used';
        break;
      }
      if (Date.now() > deadline) throw new BridgeError('TIMEOUT', resent ? 'No reply started, even after resending once' : 'No reply started');
      if (!resent && stallSec > 0 && Date.now() - sentAt > stallSec * 1000) {
        resent = true;
        log('stall: no reply after', stallSec, 's; resending in', chatUrl ? 'the same chat' : 'a new chat', 'while still watching the original');
        warnings.push(`Gemini did not start replying within ${stallSec}s; resent the prompt once` + (chatUrl ? ' (it may appear twice in that chat)' : ' in a new chat'));
        spare = { page, before, abBefore };
        page = s.page = await withUi(() => newGeminiPage(chatUrl));
        await send();
        sentAt = Date.now();
        continue;
      }
      const ab = page.getByText(SEL.abPick);
      if ((await ab.count()) > abBefore) {
        let prev = -1, stable = Date.now();
        while (Date.now() - stable < 3000 && Date.now() < deadline) { await sleep(800); const n = await page.evaluate(() => document.body.innerText.length); if (n !== prev) { prev = n; stable = Date.now(); } }
        await withUi(async () => { await ensureVisible(page); await clickElement(page, ab.first()); });
        warnings.push('Gemini showed an A/B comparison; picked Choice A');
        await pause(1100, 1700);
      }
      await sleep(500);
    }
    const reply = await waitForReply(page, before, deadline, mediaDir, warnings);
    s.turns++; s.lastUsed = Date.now(); s.url = page.url();
    if (session) saveStore();
    // A reply still being written when time ran out keeps going in Gemini; note where it is, so
    // "result ID" can collect it later (see collect()).
    const late = reply.partial && !s.temp && /\/app\/[0-9a-f]+/.test(s.url) ? { url: s.url, index: before } : undefined;
    const result = { ok: true, answer: reply.text, media: reply.files, session: session || null, url: s.temp ? null : s.url, model, warnings, partial: reply.partial, late, ms: Date.now() - t0 };
    if (late && requestId) {
      // Keep the tab, and the session busy, until the reply finishes; then store the full answer.
      keep = true;
      const idx = before;
      const watch = (async () => {
        try {
          const w = warnings.filter(x => !/^timed out/.test(x));
          const more = await waitForReply(page, idx, Date.now() + LATE_WATCH_MS, mediaDir, w);
          if (more.partial) { log('late reply', requestId, 'still unfinished after', LATE_WATCH_MS / 60e3, 'min'); return null; }
          w.push('collected after the original request timed out');
          const done = { ...result, answer: more.text || result.answer, media: [...result.media, ...more.files], warnings: w, partial: false, late: undefined, ms: Date.now() - t0 };
          jobs.finish(requestId, done);
          return done;
        } catch (e) { log('late reply', requestId, 'failed:', e.message); return null; }
        finally {
          s.busy = false;
          if (!session) { sessions.delete(name); await page.close().catch(() => {}); }
          setTimeout(() => lateWatch.delete(requestId), 60e3);
        }
      })();
      lateWatch.set(requestId, watch);
    }
    return result;
  } finally {
    if (spare) await spare.page.close().catch(() => {});
    if (!keep) {
      s.busy = false;
      if (!session) { sessions.delete(name); await page.close().catch(() => {}); }
    }
  }
}

// Wait until reply number index (0-based) has finished: its text and media stop changing and
// nothing says it is still generating. Then read it, saving any generated images or videos.
async function waitForReply(page, index, deadline, mediaDir, warnings) {
  let last = '', stableSince = Date.now(), partial = false, media = { images: 0, videos: 0, pending: 0 };
  while (true) {
    if (Date.now() > deadline) { partial = true; warnings.push('timed out; answer may be partial'); break; }
    await sleep(1000);
    const st = await page.evaluate(i => {
      const r = document.querySelectorAll('model-response')[i];
      const m = r && [...r.querySelectorAll('message-content')].pop();
      return { txt: m ? m.innerText : '', busy: m && m.querySelector('[aria-busy="true"]') ? 1 : 0 };
    }, index);
    media = await page.evaluate(countMedia, index);
    const busy = (await page.locator(SEL.stop).count()) + media.pending + st.busy;
    const sig = st.txt + `|${media.images}|${media.videos}`;
    if (sig !== last) { last = sig; stableSince = Date.now(); }
    else if ((st.txt || media.images || media.videos) && !busy && Date.now() - stableSince > 2000) break;
  }
  const md = await page.evaluate(domToMarkdown, index);
  let files = [];
  if (media.images || media.videos) {
    const dir = mediaDir || path.join(cfg.TMP, `media-${Date.now()}`);
    files = await withUi(() => saveMedia(page, dir, warnings, index));
  }
  return { text: md || last.replace(/\|\d+\|\d+$/, ''), files, partial };
}

// Collect a reply that was still being written when its request timed out: reopen that chat
// and wait for the same reply to finish. The finished answer replaces the stored partial one.
async function collect({ id, timeoutSec = 600, mediaDir }) {
  const job = jobs.get(id);
  const r = job.result;
  if (!r || !r.partial || !r.late) return r || { ok: false, code: 'UNKNOWN', error: `no request "${id}" to collect` };
  const deadline = Date.now() + timeoutSec * 1000;
  const watch = lateWatch.get(job.id);
  if (watch) {
    const done = await Promise.race([watch, sleep(timeoutSec * 1000).then(() => undefined)]);
    if (done) return done;
    if (done === undefined) return { ...r, ok: false, code: 'TIMEOUT', error: `Neon is still answering; run "result ${job.id}" again later` };
    // null: the watcher gave up; look in the chat itself
  }
  const page = await withUi(() => newGeminiPage(r.late.url));
  try {
    let shownAt = Date.now();
    while ((await page.locator(SEL.resp).count()) <= r.late.index) {
      if (Date.now() > deadline) return { ...r, ok: false, code: 'TIMEOUT', error: `the reply has not appeared in its Gemini chat yet; run "result ${job.id}" again later` };
      // A reopened chat doesn't show a reply that is still being written; reload until it does.
      if (Date.now() - shownAt > 20000) { await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); shownAt = Date.now(); }
      await sleep(1000);
    }
    const warnings = (r.warnings || []).filter(w => !/^timed out/.test(w));
    const reply = await waitForReply(page, r.late.index, deadline, mediaDir, warnings);
    if (!reply.partial) warnings.push('collected after the original request timed out');
    const done = { ...r, answer: reply.text || r.answer, media: [...(r.media || []), ...reply.files], warnings, partial: reply.partial,
      late: reply.partial ? r.late : undefined, ms: Date.now() - job.startedAt };
    if (!reply.partial) jobs.finish(job.id, done);
    return done;
  } finally { await page.close().catch(() => {}); }
}

async function check({ model = cfg.DEFAULT_MODEL }) {
  const name = '_check_' + Date.now();
  const { s } = await getSession(name, false);
  try { await withUi(async () => { await ensureVisible(s.page); await ensureModel(s.page, model); }); return { ok: true, model }; }
  finally { sessions.delete(name); await s.page.close().catch(() => {}); }
}

async function endSession(name) {
  const s = sessions.get(name);
  if (s) { await s.page.close().catch(() => {}); sessions.delete(name); }
  const st = loadStore(); delete st[name]; fs.writeFileSync(cfg.STORE, JSON.stringify(st, null, 1));
}

async function shutdown() {
  log('shutdown');
  for (const s of sessions.values()) await s.page.close().catch(() => {});
  try { const c = await browser.newBrowserCDPSession(); await c.send('Browser.close'); } catch {}
  if (chromeProc) chromeProc.kill();
  process.exit(0);
}

const readBody = req => new Promise((res, rej) => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch (e) { rej(e); } }); });
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

(async () => {
  await startChrome();
  const server = http.createServer(async (req, res) => {
    lastActivity = Date.now();
    try {
      if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, sessions: [...sessions.keys()].filter(k => !k.startsWith('_')).length });
      if (req.method === 'GET' && req.url === '/sessions') {
        const stored = loadStore();
        const live = [...sessions].filter(([k]) => !k.startsWith('_')).map(([k, v]) => ({ name: k, url: v.temp ? null : v.url, temp: v.temp, turns: v.turns, live: true, busy: !!v.busy }));
        const saved = Object.keys(stored).filter(k => !sessions.has(k)).map(k => ({ name: k, url: stored[k].url, turns: stored[k].turns, live: false }));
        return send(res, 200, [...live, ...saved]);
      }
      if (req.method === 'GET' && (req.url === '/result' || req.url.startsWith('/result?'))) {
        const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
        return send(res, 200, jobs.get(id));
      }
      if (req.method === 'GET' && req.url === '/results') return send(res, 200, jobs.list());
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (req.url === '/ask') {
        const id = body.requestId;
        if (id) jobs.start(id, body);
        let r;
        try { r = await ask(body); }
        catch (e) { log('error', e.code || '', e.message); r = { ok: false, code: e.code || 'ERROR', error: e.message }; }
        if (id && r.late) r.late.request = id;
        if (id) jobs.finish(id, r);
        lastActivity = Date.now();
        return send(res, r.ok ? 200 : 500, r);
      }
      if (req.url === '/collect') { const r = await collect(body); return send(res, r.ok ? 200 : 500, r); }
      if (req.url === '/check') return send(res, 200, await check(body));
      if (req.url === '/end') { await endSession(body.session); return send(res, 200, { ok: true }); }
      if (req.url === '/shutdown') {
        const chk = shutdownCheck(sessions.values(), body.force);
        if (!chk.ok) return send(res, 409, chk);
        send(res, 200, { ok: true }); return setTimeout(shutdown, 100);
      }
      send(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      log('error', e.code || '', e.message);
      send(res, 500, { ok: false, code: e.code || 'ERROR', error: e.message });
    }
  });
  server.timeout = 0; server.requestTimeout = 0; server.headersTimeout = 0;
  server.listen(cfg.API_PORT, '127.0.0.1', () => log('listening on', cfg.API_PORT));
  setInterval(() => { if (Date.now() - lastActivity > cfg.IDLE_MIN * 60000 && ![...sessions.values()].some(s => s.busy)) shutdown(); }, 60000);
})().catch(e => { log('fatal', e.message); console.error(e.message); process.exit(1); });

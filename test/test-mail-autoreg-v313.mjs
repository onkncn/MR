import { createRequire } from 'module';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { io } = require('socket.io-client');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXPECTED_VER = process.env.MR_EXPECTED_VERSION || 'v3.14.0';
const REAL_MAIL_API = process.env.MR_REAL_MAIL_API || 'http://127.0.0.1:8890/api/mail';
const bin = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find((p) => fs.existsSync(p));
if (!bin) throw new Error('No chromium binary');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.error('  ✗ FAIL:', msg);
  }
}

// 1. Live read-only reachability check of the real Mail project API (zero mutation!)
console.log('\n▶ 1. Live Read-Only Health Check against Mail Project (127.0.0.1:8890/api/mail)');
try {
  const r = await fetch(REAL_MAIL_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'accounts' }),
  });
  const j = await r.json();
  assert(
    r.ok && Array.isArray(j.accounts) && j.accounts.some((a) => typeof a === 'string' && a.endsWith('@onkn.cn')),
    `Real Mail project API responds with @onkn.cn accounts (${JSON.stringify(j)})`
  );
} catch (err) {
  assert(false, `Real Mail project API unreachable: ${err.message}`);
}

// 2. Start isolated mock Mail API + isolated Meeting Room server.js instance (zero pollution to real Mailcow)
const createdSet = new Set(['existing@onkn.cn']);
const apiCalls = [];
let failNextCreate = false;

const mockMailServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let data = {};
    try { data = JSON.parse(body || '{}'); } catch (e) {}
    apiCalls.push(data);
    res.setHeader('Content-Type', 'application/json');
    if (data.op === 'create') {
      if (failNextCreate) {
        failNextCreate = false;
        res.statusCode = 502;
        res.end(JSON.stringify({ error: 'simulated mailcow busy' }));
        return;
      }
      const acct = String(data.acct || '').toLowerCase();
      if (createdSet.has(acct)) {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: 1, existed: 1 }));
      } else {
        createdSet.add(acct);
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: 1, created: 1 }));
      }
      return;
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ error: 'unknown op' }));
  });
});

await new Promise((resolve) => mockMailServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockMailServer.address().port;
const mockApiUrl = `http://127.0.0.1:${mockPort}/api/mail`;
const isolatedPort = 16890 + Math.floor(Math.random() * 100);
const isolatedUrl = `https://localhost:${isolatedPort}`;

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT_DIR,
  env: {
    ...process.env,
    MR_PORT: String(isolatedPort),
    MR_MAIL_API_URL: mockApiUrl,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function waitForHealth() {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${isolatedUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Isolated server failed to start');
}

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const browser = await puppeteer.launch({
  executablePath: bin,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors'],
});
const pageErrors = [];

try {
  const health = await waitForHealth();
  assert(health.ok === true && health.mailAutoReg === true, `Isolated server health reports mailAutoReg=true (${JSON.stringify(health)})`);

  // 3. Socket.IO protocol tests: English auto-create, cache hit, Chinese skipped, special chars skipped, error + retry
  console.log('\n▶ 2. Socket.IO Auto-Provisioning Rules (ASCII Create / Cache / Chinese Skip / Error + Retry)');
  const connectRaw = () => new Promise((resolve, reject) => {
    const s = io(isolatedUrl, { transports: ['websocket'], rejectUnauthorized: false, reconnection: false, timeout: 6000 });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });

  const waitMailStatus = (sock, pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { sock.off('mail-status', fn); reject(new Error('mail-status timeout')); }, timeoutMs);
    function fn(d) {
      if (!pred || pred(d)) {
        clearTimeout(t);
        sock.off('mail-status', fn);
        resolve(d);
      }
    }
    sock.on('mail-status', fn);
  });

  // 3a. Valid English/numeric username (mixed case -> lowercased) -> creates alice_01@onkn.cn
  const s1 = await connectRaw();
  const s1ReadyP = waitMailStatus(s1, (d) => d.status === 'ready');
  s1.emit('login', 'Alice_01');
  const s1Ready = await s1ReadyP;
  assert(
    s1Ready.email === 'alice_01@onkn.cn' && s1Ready.created === true && s1Ready.webUrl === 'https://onkn.cn:8888/static/mail/?acct=alice_01%40onkn.cn',
    `ASCII login "Alice_01" auto-creates alice_01@onkn.cn via Mail API (${JSON.stringify(s1Ready)})`
  );
  assert(
    apiCalls.some((c) => c.op === 'create' && c.acct === 'alice_01@onkn.cn'),
    `Mail API received { op: "create", acct: "alice_01@onkn.cn" }`
  );
  s1.disconnect();
  await new Promise((r) => setTimeout(r, 80));

  // 3b. Re-login same user -> served from server cache (no second HTTP call)
  const callsBeforeCache = apiCalls.length;
  const s1Again = await connectRaw();
  const s1CachedP = waitMailStatus(s1Again, (d) => d.status === 'ready');
  s1Again.emit('login', 'Alice_01');
  const s1Cached = await s1CachedP;
  assert(
    s1Cached.email === 'alice_01@onkn.cn' && s1Cached.created === false && apiCalls.length === callsBeforeCache,
    `Re-login served from server cache with 0 extra Mail API calls (${JSON.stringify(s1Cached)})`
  );
  s1Again.disconnect();

  // 3c. Chinese username & special-character username -> skipped cleanly (0 Mail API calls)
  const callsBeforeSkip = apiCalls.length;
  const sCn = await connectRaw();
  const sCnSkipP = waitMailStatus(sCn, (d) => d.status === 'skipped');
  sCn.emit('login', '中文测试用户');
  const sCnSkip = await sCnSkipP;
  sCn.disconnect();

  const sBad = await connectRaw();
  const sBadSkipP = waitMailStatus(sBad, (d) => d.status === 'skipped');
  sBad.emit('login', '-bad name!');
  const sBadSkip = await sBadSkipP;
  sBad.disconnect();

  assert(
    sCnSkip.reason === 'non-ascii' && sBadSkip.reason === 'non-ascii' && apiCalls.length === callsBeforeSkip,
    `Chinese & invalid-prefix usernames skipped with 0 Mail API calls (${JSON.stringify({ sCnSkip, sBadSkip })})`
  );

  // 3d. Mail API temporary failure -> graceful error status -> mail-retry succeeds
  failNextCreate = true;
  const sErr = await connectRaw();
  const sErrFailP = waitMailStatus(sErr, (d) => d.status === 'error');
  sErr.emit('login', 'RetryUser');
  const sErrFail = await sErrFailP;
  const sErrOkP = waitMailStatus(sErr, (d) => d.status === 'ready');
  sErr.emit('mail-retry');
  const sErrOk = await sErrOkP;
  sErr.disconnect();
  assert(
    sErrFail.status === 'error' && sErrOk.status === 'ready' && sErrOk.email === 'retryuser@onkn.cn' && sErrOk.created === true,
    `Temporary Mail API error degrades gracefully and mail-retry recovers cleanly (${JSON.stringify({ sErrFail, sErrOk })})`
  );

  // 4. Full Browser UI E2E (Desktop 1280×800): Sidebar pill display, one-click link, toast on create, hidden for Chinese
  console.log('\n▶ 3. Browser UI E2E: Sidebar Mailbox Pill, Creation Toast & Chinese Username Clean Hide');
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.setViewport({ width: 1280, height: 800, isMobile: false, hasTouch: false });
  await page.goto(`${isolatedUrl}/`, { waitUntil: 'networkidle2', timeout: 15000 });

  const uiAscii = await page.evaluate(async () => {
    window.__MR_FORCE_MAIL_PROVISION__ = true;
    document.getElementById('userName').value = 'WebBob99';
    document.getElementById('loginBtn').click();
    await new Promise((r) => setTimeout(r, 500));
    const link = document.getElementById('userMailLink');
    const txt = document.getElementById('userMailText');
    const toast = document.getElementById('__chatToast');
    return {
      ver: document.getElementById('appVersionTag')?.textContent?.trim(),
      visible: Boolean(link && !link.classList.contains('hidden')),
      href: link?.getAttribute('href'),
      target: link?.getAttribute('target'),
      text: txt?.textContent?.trim(),
      toastText: toast?.textContent?.trim() || '',
    };
  });
  assert(
    uiAscii.ver === EXPECTED_VER && uiAscii.visible && uiAscii.text === 'webbob99@onkn.cn' &&
    uiAscii.href === 'https://onkn.cn:8888/static/mail/?acct=webbob99%40onkn.cn' && uiAscii.target === '_blank' &&
    uiAscii.toastText.includes('webbob99@onkn.cn'),
    `Browser login displays clickable sidebar mailbox pill & creation toast (${JSON.stringify(uiAscii)})`
  );

  // Logout -> pill hidden -> login Chinese username -> pill stays hidden
  const uiCn = await page.evaluate(async () => {
    document.getElementById('logoutBtn').click();
    await new Promise((r) => setTimeout(r, 120));
    const hiddenAfterLogout = document.getElementById('userMailLink').classList.contains('hidden');
    document.getElementById('userName').value = '小明测试';
    document.getElementById('loginBtn').click();
    await new Promise((r) => setTimeout(r, 350));
    return {
      hiddenAfterLogout,
      hiddenForChinese: document.getElementById('userMailLink').classList.contains('hidden'),
    };
  });
  assert(
    uiCn.hiddenAfterLogout && uiCn.hiddenForChinese,
    `Sidebar mailbox pill resets on logout & stays hidden for Chinese usernames (${JSON.stringify(uiCn)})`
  );

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`MAIL AUTO-REG v3.13.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
  srv.kill('SIGTERM');
  mockMailServer.close();
}

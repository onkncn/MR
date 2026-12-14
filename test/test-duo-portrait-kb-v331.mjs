import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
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

const browser = await puppeteer.launch({
  executablePath: bin,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors'],
});

const pageErrors = [];

async function setupRoomWithHistory(page, w, h) {
  await page.setViewport({ width: w, height: h, isMobile: true, hasTouch: true, isLandscape: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await page.evaluate(() => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'duo-kb-test', name: 'DuoKbRoom', owner: 'MeUser', users: ['MeUser', 'Alice'] };
    chatToolbar.classList.remove('hidden');
    document.getElementById('participantsContainer').classList.remove('hidden');
    document.getElementById('screenShareContainer').classList.remove('hidden');
    // Seed rich historical chat messages (both other & self, including long text)
    const now = Date.now();
    addChatMessage({ id: 'h1', user: 'Alice', message: '这是一条较长的历史聊天记录消息，用来验证 iPhone Duo 竖屏弹出软键盘之后消息区域是否铺满整个屏幕宽度而不会缩窄到左侧三分之一。', time: '23:20' }, { isHistory: true });
    addChatMessage({ id: 'h2', user: 'MeUser', message: '收到！这条我发出的历史消息应当稳稳右对齐在右侧边缘附近。', time: '23:21' }, { isHistory: true });
    addChatMessage({ id: 'h3', user: 'Alice', message: '再补一条历史消息用于验证滚动区宽度与布局。', time: '23:22' }, { isHistory: true });
  });
  await new Promise((r) => setTimeout(r, 200));
}

async function measureChatGeometry(page) {
  return page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return {
        l: Math.round(b.left),
        t: Math.round(b.top),
        r: Math.round(b.right),
        b: Math.round(b.bottom),
        w: Math.round(b.width),
        h: Math.round(b.height),
      };
    };
    const cp = document.getElementById('chatPanel');
    const cm = document.getElementById('chatMessages');
    const hd = cp.querySelector('.chat-header');
    const ia = cp.querySelector('#wxComposerBar') || cp.querySelector('.chat-input-area');
    const selfMsg = cm.querySelector('.chat-message.self');
    const otherLongMsg = cm.querySelector('.chat-message.other');
    const mc = document.querySelector('.main-controls');
    const room = document.getElementById('room');
    return {
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      duoScreen: room.dataset.duoScreen,
      expanded: cp.classList.contains('mobile-expanded'),
      fullscreen: cp.classList.contains('mobile-fullscreen'),
      kbLock: cp.classList.contains('kb-portrait-lock'),
      isSplit: room.classList.contains('duo-portrait-chat-split'),
      cp: rect(cp),
      cm: rect(cm),
      hd: rect(hd),
      ia: rect(ia),
      selfMsg: rect(selfMsg),
      otherLongMsg: rect(otherLongMsg),
      cmOverflowX: cm.scrollWidth - cm.clientWidth,
      mcDisp: getComputedStyle(mc).display,
      viewportMeta: document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '',
      versionTag: document.getElementById('appVersionTag')?.textContent?.trim() || '',
    };
  });
}

try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // =========================================================================
  // CASE 1: Duo Inner Portrait (669×867) -> Layout Viewport Shrink (669×480)
  // =========================================================================
  console.log('\n▶ Case 1: Duo Inner Portrait (669×867 → 669×480 layout shrink)');
  await setupRoomWithHistory(page, 669, 867);
  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 420));

  const before1 = await measureChatGeometry(page);
  assert(before1.versionTag === (process.env.MR_EXPECTED_VERSION || 'v3.10.2'), `Version tag is v3.8.1 (got ${before1.versionTag})`);
  assert(!before1.viewportMeta.includes('interactive-widget=resizes-content'), `Viewport meta does not force resizes-content (${before1.viewportMeta})`);
  assert(before1.duoScreen === 'duo-inner-portrait' && before1.isSplit && !before1.fullscreen, `Opens cleanly in duo-inner-portrait split mode (${JSON.stringify({ ds: before1.duoScreen, isSplit: before1.isSplit, full: before1.fullscreen })})`);

  // Focus input & simulate soft keyboard shrinking viewport to 669×480 (width > height!)
  await page.focus('#chatInput');
  await page.setViewport({ width: 669, height: 480, isMobile: true, hasTouch: true, isLandscape: false });
  await new Promise((r) => setTimeout(r, 450));

  const kb1 = await measureChatGeometry(page);
  assert(kb1.duoScreen === 'duo-inner-portrait', `Case 1: duoScreen frozen at duo-inner-portrait (got ${kb1.duoScreen})`);
  assert(kb1.expanded && kb1.kbLock && kb1.fullscreen, `Case 1: chatPanel stays expanded + kb-portrait-lock + fullscreen (${JSON.stringify({ expanded: kb1.expanded, kbLock: kb1.kbLock, full: kb1.fullscreen })})`);
  assert(kb1.cp.w === 669 && kb1.cp.l === 0 && kb1.cp.h === 480, `Case 1: chatPanel spans full 669×480 (got ${JSON.stringify(kb1.cp)})`);
  assert(kb1.cm.w === 669 && kb1.cm.l === 0 && kb1.cm.h >= 240, `Case 1: chatMessages spans full 669px width (NOT 1/3!) (got ${JSON.stringify(kb1.cm)})`);
  assert(kb1.selfMsg && kb1.selfMsg.r >= 635, `Case 1: self history message aligns near right edge (r=${kb1.selfMsg?.r})`);
  assert(kb1.otherLongMsg && kb1.otherLongMsg.l <= 24 && kb1.otherLongMsg.w >= 400, `Case 1: long other message uses full bubble width >=400px (got ${JSON.stringify(kb1.otherLongMsg)})`);
  assert(kb1.cmOverflowX <= 1, `Case 1: zero horizontal overflow in chatMessages (overflowX=${kb1.cmOverflowX})`);

  // Dismiss keyboard: blur input + restore 669×867
  await page.evaluate(() => document.getElementById('chatInput').blur());
  await page.setViewport({ width: 669, height: 867, isMobile: true, hasTouch: true, isLandscape: false });
  await new Promise((r) => setTimeout(r, 450));

  const after1 = await measureChatGeometry(page);
  assert(after1.isSplit && !after1.kbLock && !after1.fullscreen, `Case 1 restore: returns to split mode without kb-portrait-lock (${JSON.stringify({ isSplit: after1.isSplit, kbLock: after1.kbLock, full: after1.fullscreen })})`);
  assert(after1.mcDisp !== 'none', `Case 1 restore: .main-controls restored (disp=${after1.mcDisp})`);

  // =========================================================================
  // CASE 2: Duo Inner Portrait (669×867) -> iOS visualViewport-only shrink (vv.height = 480, offsetTop = 40)
  // =========================================================================
  console.log('\n▶ Case 2: Duo Inner Portrait (669×867, iOS visualViewport.height = 480, offsetTop = 40)');
  await setupRoomWithHistory(page, 669, 867);
  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 420));

  // Mock iOS Safari visualViewport shrink while layout viewport stays 669×867
  await page.evaluate(() => {
    const listeners = { resize: [], scroll: [] };
    const fakeVV = {
      width: 669,
      height: 867,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
      addEventListener(type, fn) { if (listeners[type]) listeners[type].push(fn); },
      removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn); },
    };
    window.__fakeVV = fakeVV;
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fakeVV });
    // Trigger keyboard open: focus input + shrink vv
    document.getElementById('chatInput').focus();
    fakeVV.height = 480;
    fakeVV.offsetTop = 40;
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 450));

  const kb2 = await measureChatGeometry(page);
  assert(kb2.duoScreen === 'duo-inner-portrait', `Case 2: duoScreen remains duo-inner-portrait (got ${kb2.duoScreen})`);
  assert(kb2.expanded && kb2.kbLock && kb2.fullscreen, `Case 2: kb-portrait-lock + fullscreen active`);
  assert(kb2.cp.w === 669 && kb2.cp.l === 0 && kb2.cp.t === 40 && kb2.ia.b === 520, `Case 2: chatPanel top=40 & composer flush at vv bottom=520 (cp=${JSON.stringify(kb2.cp)}, ia=${JSON.stringify(kb2.ia)})`);
  assert(kb2.cm.w === 669 && kb2.cm.l === 0, `Case 2: chatMessages stays full 669px wide (got ${JSON.stringify(kb2.cm)})`);
  assert(kb2.selfMsg && kb2.selfMsg.r >= 635, `Case 2: self history message aligns near right edge (r=${kb2.selfMsg?.r})`);

  // Dismiss iOS keyboard
  await page.evaluate(() => {
    document.getElementById('chatInput').blur();
    window.__fakeVV.height = 867;
    window.__fakeVV.offsetTop = 0;
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 450));

  const after2 = await measureChatGeometry(page);
  assert(after2.isSplit && !after2.kbLock && after2.mcDisp !== 'none', `Case 2 restore: split mode & .main-controls cleanly restored (${JSON.stringify({ isSplit: after2.isSplit, kbLock: after2.kbLock, mcDisp: after2.mcDisp })})`);

  // =========================================================================
  // CASE 3: Duo Outer Portrait (466×678 → 466×340) & (382×580 → 382×280)
  // =========================================================================
  for (const vp of [
    { name: 'Duo Outer Portrait Standalone', w: 466, h: 678, kbH: 340 },
    { name: 'Duo Outer Portrait Safari SVH', w: 382, h: 580, kbH: 280 },
  ]) {
    console.log(`\n▶ Case 3: ${vp.name} (${vp.w}×${vp.h} → ${vp.w}×${vp.kbH})`);
    await setupRoomWithHistory(page, vp.w, vp.h);
    await page.click('#mobileChatBtn');
    await new Promise((r) => setTimeout(r, 420));

    await page.focus('#chatInput');
    await page.setViewport({ width: vp.w, height: vp.kbH, isMobile: true, hasTouch: true, isLandscape: false });
    await new Promise((r) => setTimeout(r, 450));

    const kb3 = await measureChatGeometry(page);
    assert(kb3.duoScreen === 'duo-outer-portrait', `${vp.name}: duoScreen frozen at duo-outer-portrait (got ${kb3.duoScreen})`);
    assert(kb3.expanded && kb3.kbLock, `${vp.name}: expanded + kb-portrait-lock active`);
    assert(kb3.cp.w === vp.w && kb3.cp.l === 0 && kb3.cp.h === vp.kbH, `${vp.name}: chatPanel spans full ${vp.w}×${vp.kbH} (got ${JSON.stringify(kb3.cp)})`);
    assert(kb3.cm.w === vp.w && kb3.cm.l === 0, `${vp.name}: chatMessages spans full ${vp.w}px width (got ${JSON.stringify(kb3.cm)})`);
    assert(kb3.selfMsg && kb3.selfMsg.r >= vp.w - 30, `${vp.name}: self message near right edge (r=${kb3.selfMsg?.r}/${vp.w})`);
    assert(kb3.cmOverflowX <= 1, `${vp.name}: zero horizontal overflow (overflowX=${kb3.cmOverflowX})`);

    // Restore viewport & collapse chat cleanly
    await page.evaluate(() => document.getElementById('chatInput').blur());
    await page.setViewport({ width: vp.w, height: vp.h, isMobile: true, hasTouch: true, isLandscape: false });
    await new Promise((r) => setTimeout(r, 350));
    await page.click('#chatCollapseBtn');
    await new Promise((r) => setTimeout(r, 350));
    const closed3 = await measureChatGeometry(page);
    assert(!closed3.expanded && !closed3.kbLock && closed3.mcDisp !== 'none', `${vp.name}: collapse restores room cleanly`);
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`DUO PORTRAIT KEYBOARD v3.3.1 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

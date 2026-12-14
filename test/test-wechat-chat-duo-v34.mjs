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

async function setupRoom(page, w, h, isLandscape = false) {
  await page.setViewport({ width: w, height: h, isMobile: true, hasTouch: true, isLandscape });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await page.evaluate(() => {
    localStorage.removeItem('mr_recent_emojis_v1');
    localStorage.removeItem('mr_wx_kb_height_v2');
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'wx-test', name: 'WxRoom', owner: 'MeUser', users: ['MeUser', 'Alice'] };
    chatToolbar.classList.remove('hidden');
    document.getElementById('participantsContainer').classList.remove('hidden');
    document.getElementById('screenShareContainer').classList.remove('hidden');
    window.__sentMessages = [];
    const origEmit = socket.emit.bind(socket);
    socket.emit = (ev, payload) => {
      if (ev === 'chat-message') {
        window.__sentMessages.push(payload);
        addChatMessage({ id: 'sent_' + window.__sentMessages.length, ...payload }, { isHistory: false });
        return;
      }
      return origEmit(ev, payload);
    };
    for (let i = 1; i <= 18; i++) {
      addChatMessage({
        id: 'hist_' + i,
        user: i % 2 === 0 ? 'MeUser' : 'Alice',
        message: `历史消息 #${i}：测试 iPhone Duo 微信 1:1 单行输入栏、统一底部槽位 0px 跳动切换与滚动体验`,
        time: '00:25',
      }, { isHistory: true });
    }
  });
  await new Promise((r) => setTimeout(r, 200));
}

try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // =========================================================================
  // 1. iPhone Duo Unfolded Portrait (669×867): WeChat 1:1 Layout + 0px-Jump Switch
  // =========================================================================
  console.log('\n▶ 1. iPhone Duo Unfolded Portrait (669×867): WeChat 4-Zone Layout & 0px-Jump Keyboard ⇄ Emoji ⇄ ⊕');
  await setupRoom(page, 669, 867, false);
  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 420));

  const init = await page.evaluate(() => {
    const bar = document.getElementById('wxComposerBar').getBoundingClientRect();
    const moreBtn = document.getElementById('wxMoreBtn');
    const sendBtn = document.getElementById('chatSendBtn');
    const tb = document.getElementById('chatToolbar');
    const title = document.querySelector('.chat-header .chat-title')?.textContent?.trim();
    const avatars = document.querySelectorAll('.wx-msg-avatar').length;
    return {
      ver: document.getElementById('appVersionTag')?.textContent?.trim(),
      isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
      barH: Math.round(bar.height),
      moreVisible: getComputedStyle(moreBtn).display !== 'none',
      sendHiddenWhenEmpty: getComputedStyle(sendBtn).display === 'none',
      tbHiddenInIdle: getComputedStyle(tb).display === 'none',
      title,
      avatars,
    };
  });
  assert(init.ver === (process.env.MR_EXPECTED_VERSION || 'v3.11.0'), `Version badge is v3.8.1 (got ${init.ver})`);
  assert(init.isSplit, `Duo inner portrait opens cleanly in split mode`);
  assert(init.barH <= 64 && init.moreVisible && init.sendHiddenWhenEmpty && init.tbHiddenInIdle, `WeChat single-row composer bar (${JSON.stringify(init)})`);
  assert(init.title === 'WxRoom (2)' && init.avatars === 18, `WeChat header title 'WxRoom (2)' & rounded-square avatars rendered (${init.title}, avatars=${init.avatars})`);

  // Step A: Open iOS keyboard (vv.height: 867 -> 567, kbH = 300px)
  await page.evaluate(() => {
    const fakeVV = {
      width: 669,
      height: 567,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
      addEventListener() {},
      removeEventListener() {},
    };
    window.__fakeVV = fakeVV;
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fakeVV });
    document.getElementById('chatInput').focus();
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 380));

  const kbState = await page.evaluate(() => {
    const bar = document.getElementById('wxComposerBar').getBoundingClientRect();
    const dock = document.getElementById('wxBottomDock').getBoundingClientRect();
    const cm = document.getElementById('chatMessages');
    return {
      barTop: Math.round(bar.top),
      barBottom: Math.round(bar.bottom),
      dockH: Math.round(dock.height),
      cmW: Math.round(cm.getBoundingClientRect().width),
      distFromBottom: Math.round(cm.scrollHeight - cm.scrollTop - cm.clientHeight),
    };
  });
  assert(kbState.barBottom === 567 && kbState.dockH === 300 && kbState.cmW === 669, `Keyboard open: composer bottom flush at vv=567, dock=300px, messages=669px (${JSON.stringify(kbState)})`);
  assert(kbState.distFromBottom <= 8, `Keyboard push pins chat to latest message (dist=${kbState.distFromBottom})`);

  // Step B: Keyboard -> Emoji (tap 😀 WHILE vv.height is STILL 567 simulating iOS keyboard animating down!)
  await page.click('#toolbarEmojiBtn');
  await new Promise((r) => setTimeout(r, 40));
  const midKbToEmoji = await page.evaluate(() => {
    const bar = document.getElementById('wxComposerBar').getBoundingClientRect();
    const ep = document.getElementById('chatEmojiPanel').getBoundingClientRect();
    return {
      barBottom: Math.round(bar.bottom),
      epTop: Math.round(ep.top),
      epH: Math.round(ep.height),
      inputFocused: document.activeElement === document.getElementById('chatInput'),
      btnMode: document.getElementById('toolbarEmojiBtn').dataset.wxMode,
    };
  });
  assert(Math.abs(midKbToEmoji.barBottom - kbState.barBottom) <= 1, `Keyboard → Emoji mid-animation: 0px composer jump! (${kbState.barBottom} → ${midKbToEmoji.barBottom})`);
  assert(!midKbToEmoji.inputFocused && midKbToEmoji.btnMode === 'keyboard' && midKbToEmoji.epH === 300, `Keyboard → Emoji: blurred input, keyboard icon, 300px emoji tray ready (${JSON.stringify(midKbToEmoji)})`);

  // Complete iOS keyboard slide-down (vv.height returns to 867)
  await page.evaluate(() => {
    window.__fakeVV.height = 867;
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 450));
  const settledEmoji = await page.evaluate(() => {
    const bar = document.getElementById('wxComposerBar').getBoundingClientRect();
    const ep = document.getElementById('chatEmojiPanel').getBoundingClientRect();
    return { barBottom: Math.round(bar.bottom), epTop: Math.round(ep.top), epBottom: Math.round(ep.bottom), epW: Math.round(ep.width), epH: Math.round(ep.height) };
  });
  assert(Math.abs(settledEmoji.barBottom - kbState.barBottom) <= 1, `Keyboard → Emoji settled: STILL 0px composer jump! (${kbState.barBottom} → ${settledEmoji.barBottom})`);
  assert(settledEmoji.epW === 669 && settledEmoji.epTop === settledEmoji.barBottom && settledEmoji.epBottom === 867, `Emoji tray fills exact 669×300 bottom dock flush under composer (${JSON.stringify(settledEmoji)})`);

  // Step C: Tap multiple emojis + verify Send replaces ⊕ + grapheme backspace + combo send
  await page.evaluate(() => {
    const cells = Array.from(document.querySelectorAll('#chatEmojiPanel .emoji-cell'));
    const pick = (ch) => cells.find((c) => c.textContent === ch)?.click();
    pick('😂');
    pick('😮‍💨');
    pick('🔥');
  });
  await new Promise((r) => setTimeout(r, 100));
  const afterPick = await page.evaluate(() => ({
    val: document.getElementById('chatInput').value,
    inputFocused: document.activeElement === document.getElementById('chatInput'),
    sendVisible: getComputedStyle(document.getElementById('chatSendBtn')).display !== 'none',
    moreHidden: getComputedStyle(document.getElementById('wxMoreBtn')).display === 'none',
    recentFirst: document.querySelector('#wxRecentEmojiGrid .emoji-cell')?.textContent,
  }));
  assert(afterPick.val === '😂😮‍💨🔥' && !afterPick.inputFocused, `Multi-emoji pick inserts without focusing input (${JSON.stringify(afterPick)})`);
  assert(afterPick.sendVisible && afterPick.moreHidden && afterPick.recentFirst === '🔥', `Typing/emoji switches ⊕ → 发送 & updates Recent (${JSON.stringify(afterPick)})`);

  await page.click('#emojiBackspaceBtn');
  await page.click('#emojiBackspaceBtn');
  assert((await page.$eval('#chatInput', (e) => e.value)) === '😂', `Grapheme backspace cleanly deletes 🔥 and 😮‍💨`);

  await page.click('#emojiSendBtn');
  await new Promise((r) => setTimeout(r, 140));
  const afterCombo = await page.evaluate(() => ({
    sent: window.__sentMessages.length,
    emojiStillOpen: !document.getElementById('chatEmojiPanel').classList.contains('hidden'),
    moreRestored: getComputedStyle(document.getElementById('wxMoreBtn')).display !== 'none',
  }));
  assert(afterCombo.sent === 1 && afterCombo.emojiStillOpen && afterCombo.moreRestored, `Combo send emits msg, keeps emoji tray open, restores ⊕ (${JSON.stringify(afterCombo)})`);

  // Step D: Emoji -> Keyboard (tap ⌨ icon) + test INTERMEDIATE keyboard rise frames (kbOverlayH = 60px, 120px, 200px, 300px)!
  await page.click('#toolbarEmojiBtn');
  await new Promise((r) => setTimeout(r, 40));
  const midFrames = await page.evaluate(() => {
    const samples = [];
    for (const kbH of [0, 60, 120, 200, 300]) {
      window.__fakeVV.height = 867 - kbH;
      syncChatKeyboardViewport();
      samples.push({ kbH, barBottom: Math.round(document.getElementById('wxComposerBar').getBoundingClientRect().bottom) });
    }
    return {
      samples,
      inputFocused: document.activeElement === document.getElementById('chatInput'),
      btnMode: document.getElementById('toolbarEmojiBtn').dataset.wxMode,
    };
  });
  assert(midFrames.inputFocused && midFrames.btnMode === 'emoji', `Emoji → Keyboard: synchronously focuses input & flips ⌨ → 😀`);
  assert(midFrames.samples.every((s) => Math.abs(s.barBottom - kbState.barBottom) <= 1), `Emoji → Keyboard across ALL mid-rise frames (kbH=0/60/120/200/300): 0px drop! (${JSON.stringify(midFrames.samples)})`);

  // Step D2: Tap Shrink button (#chatFullscreenToggleBtn) WHILE in Keyboard Fullscreen + residual vv.resize frames!
  await page.click('#chatFullscreenToggleBtn');
  await new Promise((r) => setTimeout(r, 40));
  // Simulate iOS keyboard still sliding down (vv.height = 680 < innerHeight - 60) firing vv.resize!
  await page.evaluate(() => {
    window.__fakeVV.height = 680;
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 120));
  const afterShrinkFromKb = await page.evaluate(() => ({
    isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
    isFull: document.getElementById('chatPanel').classList.contains('mobile-fullscreen'),
    inputFocused: document.activeElement === document.getElementById('chatInput'),
    mcDisp: getComputedStyle(document.querySelector('.main-controls')).display,
  }));
  assert(afterShrinkFromKb.isSplit && !afterShrinkFromKb.isFull && !afterShrinkFromKb.inputFocused && afterShrinkFromKb.mcDisp !== 'none', `Shrink button exits Keyboard Fullscreen cleanly even during residual vv.resize (${JSON.stringify(afterShrinkFromKb)})`);

  // Restore vv=867, open Emoji (auto-fullscreen), then verify Shrink button ALSO exits Emoji Fullscreen!
  await page.evaluate(() => { window.__fakeVV.height = 867; });
  await page.click('#toolbarEmojiBtn');
  await new Promise((r) => setTimeout(r, 120));
  await page.click('#chatFullscreenToggleBtn');
  await new Promise((r) => setTimeout(r, 120));
  const afterShrinkFromEmoji = await page.evaluate(() => ({
    isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
    isFull: document.getElementById('chatPanel').classList.contains('mobile-fullscreen'),
    emojiHidden: document.getElementById('chatEmojiPanel').classList.contains('hidden'),
  }));
  assert(afterShrinkFromEmoji.isSplit && !afterShrinkFromEmoji.isFull && afterShrinkFromEmoji.emojiHidden, `Shrink button exits Emoji Fullscreen cleanly (${JSON.stringify(afterShrinkFromEmoji)})`);

  // Re-enter keyboard (300px) so Step E tests Keyboard -> ⊕ More (0px jump)
  await page.evaluate(() => {
    window.__fakeVV.height = 567;
    document.getElementById('chatInput').focus();
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 150));

  // Step E: Keyboard -> ⊕ More Grid (0px jump!)
  await page.click('#wxMoreBtn');
  await new Promise((r) => setTimeout(r, 60));
  await page.evaluate(() => {
    window.__fakeVV.height = 867;
    syncChatKeyboardViewport();
  });
  await new Promise((r) => setTimeout(r, 120));
  const moreState = await page.evaluate(() => {
    const bar = document.getElementById('wxComposerBar').getBoundingClientRect();
    const tb = document.getElementById('chatToolbar');
    const tbRect = tb.getBoundingClientRect();
    return {
      barBottom: Math.round(bar.bottom),
      moreOpen: document.getElementById('chatPanel').classList.contains('wx-more-open'),
      tbDisp: getComputedStyle(tb).display,
      tbW: Math.round(tbRect.width),
      tbH: Math.round(tbRect.height),
      cards: tb.querySelectorAll('.wx-more-card').length,
    };
  });
  assert(moreState.moreOpen && moreState.tbDisp === 'grid' && moreState.cards >= 5, `⊕ opens WeChat 4-col icon-card grid (${JSON.stringify(moreState)})`);
  assert(Math.abs(moreState.barBottom - kbState.barBottom) <= 1 && moreState.tbW === 669 && moreState.tbH === 300, `Keyboard → ⊕ More: 0px jump & 669×300 dock (${JSON.stringify(moreState)})`);

  // Step F: Swipe on #chatMessages dismisses ⊕ dock & restores Duo split mode!
  await page.evaluate(() => {
    const cm = document.getElementById('chatMessages');
    const mkTouch = (y) => new Touch({ identifier: 1, target: cm, clientX: 200, clientY: y });
    cm.dispatchEvent(new TouchEvent('touchstart', { touches: [mkTouch(260)], changedTouches: [mkTouch(260)], bubbles: true }));
    cm.dispatchEvent(new TouchEvent('touchmove', { touches: [mkTouch(300)], changedTouches: [mkTouch(300)], bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 380));
  const afterSwipe = await page.evaluate(() => ({
    moreOpen: document.getElementById('chatPanel').classList.contains('wx-more-open'),
    isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
    mcDisp: getComputedStyle(document.querySelector('.main-controls')).display,
  }));
  assert(!afterSwipe.moreOpen && afterSwipe.isSplit && afterSwipe.mcDisp !== 'none', `Swiping chat messages closes dock & restores Duo split mode (${JSON.stringify(afterSwipe)})`);

  // =========================================================================
  // 2. iPhone Duo Outer Portrait (466×678): Full-Width WeChat Single-Row & Dock
  // =========================================================================
  console.log('\n▶ 2. iPhone Duo Outer Portrait (466×678): Full-Width WeChat Composer & Emoji Dock');
  await setupRoom(page, 466, 678, false);
  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 420));
  await page.click('#toolbarEmojiBtn');
  await new Promise((r) => setTimeout(r, 300));

  const outerEmoji = await page.evaluate(() => {
    const ep = document.getElementById('chatEmojiPanel').getBoundingClientRect();
    const cm = document.getElementById('chatMessages').getBoundingClientRect();
    const bar = document.getElementById('wxComposerBar').getBoundingClientRect();
    return {
      epW: Math.round(ep.width),
      epB: Math.round(ep.bottom),
      epT: Math.round(ep.top),
      barB: Math.round(bar.bottom),
      cmW: Math.round(cm.width),
      cmH: Math.round(cm.height),
    };
  });
  assert(outerEmoji.epW === 466 && outerEmoji.epB === 678 && outerEmoji.epT === outerEmoji.barB, `Outer portrait emoji dock flush 466px directly below single-row composer (${JSON.stringify(outerEmoji)})`);
  assert(outerEmoji.cmW === 466 && outerEmoji.cmH >= 220, `Outer portrait messages retain full 466px width & >=220px height (${JSON.stringify(outerEmoji)})`);

  // =========================================================================
  // 3. Real iOS Touch-Jitter Test (touchstart -> touchmove(+3px) -> touchend) WHILE Keyboard Open
  // =========================================================================
  console.log('\n▶ 3. Real iOS Touch-Jitter (+3px) while Keyboard Open: Emoji / ⊕ / Shrink / Back (<)');
  await setupRoom(page, 669, 867, false);
  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 420));

  const touchJitterRes = await page.evaluate(() => {
    const fakeVV = { width: 669, height: 567, offsetTop: 0, offsetLeft: 0, scale: 1, addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fakeVV });
    const touchTapWithJitter = (sel) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const t1 = new Touch({ identifier: 9, target: el, clientX: x, clientY: y });
      const t2 = new Touch({ identifier: 9, target: el, clientX: x + 2, clientY: y + 3 });
      const evStart = new TouchEvent('touchstart', { touches: [t1], changedTouches: [t1], bubbles: true, cancelable: true });
      const evMove = new TouchEvent('touchmove', { touches: [t2], changedTouches: [t2], bubbles: true, cancelable: true });
      const evEnd = new TouchEvent('touchend', { touches: [], changedTouches: [t2], bubbles: true, cancelable: true });
      el.dispatchEvent(evStart);
      el.dispatchEvent(evMove);
      const movePrevented = evMove.defaultPrevented;
      el.dispatchEvent(evEnd);
      return { movePrevented };
    };

    // 1) Keyboard open -> touch-jitter tap Emoji (😀)
    document.getElementById('chatInput').focus();
    syncChatKeyboardViewport();
    const rEmoji = touchTapWithJitter('#toolbarEmojiBtn');
    const emojiOpened = !document.getElementById('chatEmojiPanel').classList.contains('hidden');

    // 2) Re-open keyboard -> touch-jitter tap ⊕ More
    document.getElementById('chatInput').focus();
    syncChatKeyboardViewport();
    const rMore = touchTapWithJitter('#wxMoreBtn');
    const moreOpened = document.getElementById('chatPanel').classList.contains('wx-more-open');

    // 3) Re-open keyboard -> touch-jitter tap Shrink (#chatFullscreenToggleBtn)
    document.getElementById('chatInput').focus();
    syncChatKeyboardViewport();
    const rShrink = touchTapWithJitter('#chatFullscreenToggleBtn');
    const shrunkToSplit = document.getElementById('room').classList.contains('duo-portrait-chat-split');

    // 4) Enter fullscreen -> touch-jitter tap Back (#chatCollapseBtn)
    touchTapWithJitter('#chatFullscreenToggleBtn');
    const wasFull = document.getElementById('chatPanel').classList.contains('mobile-fullscreen');
    const rBack = touchTapWithJitter('#chatCollapseBtn');
    const collapsedClean = !document.getElementById('chatPanel').classList.contains('mobile-expanded');

    return {
      anyMovePrevented: rEmoji.movePrevented || rMore.movePrevented || rShrink.movePrevented || rBack.movePrevented,
      emojiOpened,
      moreOpened,
      shrunkToSplit,
      wasFull,
      collapsedClean,
    };
  });
  assert(!touchJitterRes.anyMovePrevented, `3px thumb jitter on buttons NEVER triggers touchmove preventDefault (${JSON.stringify(touchJitterRes)})`);
  assert(touchJitterRes.emojiOpened && touchJitterRes.moreOpened, `Keyboard open + 3px touch jitter opens Emoji & ⊕ on 1st tap (${JSON.stringify(touchJitterRes)})`);
  assert(touchJitterRes.shrunkToSplit && touchJitterRes.wasFull && touchJitterRes.collapsedClean, `Fullscreen + 3px touch jitter Shrink & Back (<) work on 1st tap (${JSON.stringify(touchJitterRes)})`);

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`WECHAT CHAT DUO v3.8.1 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

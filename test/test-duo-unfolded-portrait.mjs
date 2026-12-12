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
try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  for (const vp of [
    { name: 'Duo Unfolded Portrait SVH', w: 669, h: 867 },
    { name: 'Duo Unfolded Portrait Standalone', w: 669, h: 951 },
  ]) {
    console.log(`\n▶ Testing ${vp.name} (${vp.w}×${vp.h})`);
    await page.setViewport({ width: vp.w, height: vp.h, isMobile: true, hasTouch: true, isLandscape: false });
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
    await page.evaluate(() => {
      document.getElementById('lobby').classList.add('hidden');
      const room = document.getElementById('room');
      room.classList.remove('hidden', 'no-channel');
      userName = 'MeUser';
      currentChannel = { id: 'duo', name: 'DuoRoom', owner: 'MeUser', users: ['MeUser', 'Alice'] };
      chatToolbar.classList.remove('hidden');
      document.getElementById('participantsContainer').classList.remove('hidden');
      document.getElementById('screenShareContainer').classList.remove('hidden');
    });
    await new Promise((r) => setTimeout(r, 200));

    // 1. Tap Chat button -> enters Split Mode (top 46dvh share/room + capsule floating above chat + bottom 54dvh chat!)
    await page.click('#mobileChatBtn');
    await new Promise((r) => setTimeout(r, 450));

    const split = await page.evaluate(() => {
      const r = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height), disp: cs.display, z: cs.zIndex, padTop: cs.paddingTop };
      };
      const mc = document.querySelector('.main-controls');
      const spk = document.getElementById('toggleVideoBtn');
      const spkR = spk.getBoundingClientRect();
      const topHit = document.elementFromPoint(spkR.left + spkR.width / 2, spkR.top + spkR.height / 2);
      return {
        duoScreen: document.getElementById('room').dataset.duoScreen,
        isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
        isFull: document.getElementById('chatPanel').classList.contains('mobile-fullscreen'),
        chatPanel: r('#chatPanel'),
        shareBox: r('#screenShareContainer'),
        mainControls: r('.main-controls'),
        spkHitSelf: !!(topHit && (topHit === spk || spk.contains(topHit))),
        collapseBtn: r('#chatCollapseBtn'),
        fullBtn: r('#chatFullscreenToggleBtn'),
        membersBtn: r('#mobileMembersBtn'),
        sendBtn: r('#wxMoreBtn'),
        emojiBtn: r('#toolbarEmojiBtn'),
        composerBar: r('#wxComposerBar'),
        inputFontSize: parseFloat(getComputedStyle(document.getElementById('chatInput')).fontSize),
      };
    });

    assert(split.duoScreen === 'duo-inner-portrait', `${vp.name}: duo-inner-portrait detected`);
    assert(split.isSplit && !split.isFull, `${vp.name}: opens in split mode (not fullscreen takeover)`);
    assert(split.mainControls.disp !== 'none' && split.mainControls.b <= split.chatPanel.t + 1, `${vp.name}: .main-controls floats cleanly ABOVE chat panel (mc.b=${split.mainControls.b}, chat.t=${split.chatPanel.t})`);
    assert(split.spkHitSelf, `${vp.name}: voice control buttons remain 100% clickable while chat split is open`);
    assert(split.shareBox.b <= split.chatPanel.t + 2 && split.shareBox.h >= 300, `${vp.name}: shared screen occupies clean top half (h=${split.shareBox.h}, b=${split.shareBox.b} <= chat.t=${split.chatPanel.t})`);
    assert(split.chatPanel.h >= 400 && split.chatPanel.b === vp.h, `${vp.name}: bottom chat split docks flush to bottom (h=${split.chatPanel.h}, b=${split.chatPanel.b})`);
    assert(split.collapseBtn.w >= 40 && split.fullBtn.w >= 40 && split.membersBtn.w >= 40, `${vp.name}: header buttons >= 40px (${split.collapseBtn.w}/${split.fullBtn.w}/${split.membersBtn.w})`);
    assert(split.sendBtn.w >= 38 && split.emojiBtn.w >= 38, `${vp.name}: WeChat composer right buttons >=38px (${split.sendBtn.w}/${split.emojiBtn.w})`);
    assert(split.inputFontSize >= 16, `${vp.name}: input fontSize >= 16px iOS no-zoom floor (got ${split.inputFontSize})`);
    assert(split.composerBar.h >= 50 && split.composerBar.h <= 66, `${vp.name}: WeChat single-row composer bar compact (${split.composerBar.h}px)`);

    // 2. Tap #toggleVideoBtn directly while split chat is open!
    const beforeSpk = await page.$eval('#toggleVideoBtn', (e) => e.classList.contains('speaker-active'));
    await page.click('#toggleVideoBtn');
    const afterSpk = await page.$eval('#toggleVideoBtn', (e) => e.classList.contains('speaker-active'));
    assert(afterSpk !== beforeSpk, `${vp.name}: toggling speaker works directly while chatting in split mode`);

    // 3. Tap #chatFullscreenToggleBtn -> expands to full screen cleanly with proper header padding
    await page.click('#chatFullscreenToggleBtn');
    await new Promise((r) => setTimeout(r, 350));
    const fullState = await page.evaluate(() => {
      const cp = document.getElementById('chatPanel');
      const hd = document.querySelector('.chat-header');
      const cb = document.getElementById('chatCollapseBtn').getBoundingClientRect();
      return {
        isFull: cp.classList.contains('mobile-fullscreen'),
        isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
        cpH: Math.round(cp.getBoundingClientRect().height),
        hdPadTop: parseFloat(getComputedStyle(hd).paddingTop),
        cbTop: Math.round(cb.top),
      };
    });
    assert(fullState.isFull && !fullState.isSplit && fullState.cpH === vp.h, `${vp.name}: fullscreen toggle expands to full height (${JSON.stringify(fullState)})`);
    assert(fullState.hdPadTop >= 12 && fullState.cbTop >= 12, `${vp.name}: fullscreen header respects top clearance (>=12px, NOT 4px bug: padTop=${fullState.hdPadTop}, cbTop=${fullState.cbTop})`);

    // 4. Tap #chatFullscreenToggleBtn again -> smoothly restores split view & voice controls!
    await page.click('#chatFullscreenToggleBtn');
    await new Promise((r) => setTimeout(r, 350));
    const restored = await page.evaluate(() => ({
      isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
      isFull: document.getElementById('chatPanel').classList.contains('mobile-fullscreen'),
      mcDisp: getComputedStyle(document.querySelector('.main-controls')).display,
    }));
    assert(restored.isSplit && !restored.isFull && restored.mcDisp !== 'none', `${vp.name}: second tap restores split view & .main-controls (${JSON.stringify(restored)})`);

    // 5. Tap #chatCollapseBtn -> closes chat cleanly & returns capsule to bottom
    await page.click('#chatCollapseBtn');
    await new Promise((r) => setTimeout(r, 350));
    const closed = await page.evaluate(() => ({
      expanded: document.getElementById('chatPanel').classList.contains('mobile-expanded'),
      isSplit: document.getElementById('room').classList.contains('duo-portrait-chat-split'),
      mcBotGap: Math.round(window.innerHeight - document.querySelector('.main-controls').getBoundingClientRect().bottom),
    }));
    assert(!closed.expanded && !closed.isSplit && closed.mcBotGap >= 18 && closed.mcBotGap <= 36, `${vp.name}: closing chat restores capsule to bottom (${JSON.stringify(closed)})`);
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`DUO UNFOLDED PORTRAIT RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

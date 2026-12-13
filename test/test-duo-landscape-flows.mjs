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

function rectsOverlap(a, b) {
  return !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1);
}

const browser = await puppeteer.launch({
  executablePath: bin,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});

const pageErrors = [];
try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Duo Outer Landscape (594×368) Lobby fit check
  console.log('▶ 1. Duo Outer Landscape (594×368) Lobby fit');
  await page.setViewport({ width: 594, height: 368, isMobile: true, hasTouch: true, isLandscape: true });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  const lobbyCheck = await page.evaluate(() => {
    const card = document.querySelector('.lobby-container').getBoundingClientRect();
    const btn = document.getElementById('loginBtn').getBoundingClientRect();
    return { cardBottom: Math.round(card.bottom), btnBottom: Math.round(btn.bottom), vh: window.innerHeight };
  });
  assert(lobbyCheck.cardBottom <= lobbyCheck.vh && lobbyCheck.btnBottom <= lobbyCheck.vh, `594×368 lobby fits viewport (${JSON.stringify(lobbyCheck)})`);

  // 2. Duo Inner Landscape (951×585) Login -> Sidebar starts CLOSED, placeholder actions VISIBLE, channel click auto-closes sidebar
  console.log('▶ 2. Duo Inner Landscape (951×585) Login & Sidebar auto-close + avatar clearance');
  await page.setViewport({ width: 951, height: 585, isMobile: true, hasTouch: true, isLandscape: true });
  await new Promise((r) => setTimeout(r, 200));
  await page.evaluate(() => {
    document.getElementById('userName').value = 'duo_flow_probe';
    document.getElementById('loginBtn').click();
  });
  await page.waitForFunction(() => !document.getElementById('room').classList.contains('hidden'), { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 500));

  const postLoginInner = await page.evaluate(() => {
    const sb = document.getElementById('sidebar');
    const actions = document.querySelector('.placeholder-actions');
    return {
      sbOpen: sb.classList.contains('open'),
      sbClosed: sb.classList.contains('closed'),
      actionsDisplay: getComputedStyle(actions).display,
      actionsVisible: actions.getBoundingClientRect().height > 0,
    };
  });
  assert(!postLoginInner.sbOpen && postLoginInner.sbClosed, `951×585 post-login sidebar is CLOSED (${JSON.stringify(postLoginInner)})`);
  assert(postLoginInner.actionsVisible, `951×585 placeholder actions visible (${JSON.stringify(postLoginInner)})`);

  // Open sidebar via hamburger, check toggle does NOT overlap #localAvatar
  await page.click('#sidebarToggle');
  await new Promise((r) => setTimeout(r, 350));
  const sbLayout = await page.evaluate(() => {
    const t = document.getElementById('sidebarToggle').getBoundingClientRect();
    const a = document.getElementById('localAvatar').getBoundingClientRect();
    const hasCh = !!document.querySelector('#channelList .channel-item');
    return {
      open: document.getElementById('sidebar').classList.contains('open'),
      toggle: { left: t.left, top: t.top, right: t.right, bottom: t.bottom },
      avatar: { left: a.left, top: a.top, right: a.right, bottom: a.bottom },
      hasCh,
    };
  });
  assert(sbLayout.open, '951×585 hamburger opens sidebar');
  assert(!rectsOverlap(sbLayout.toggle, sbLayout.avatar), `951×585 sidebarToggle does NOT overlap localAvatar (${JSON.stringify(sbLayout)})`);

  // Click first channel -> must auto-close sidebar on 951×585!
  if (sbLayout.hasCh) {
    await page.click('#channelList .channel-item');
    await new Promise((r) => setTimeout(r, 400));
    const sbAfterCh = await page.$eval('#sidebar', (el) => el.classList.contains('open'));
    assert(!sbAfterCh, '951×585 selecting a channel auto-closes sidebar');
  } else {
    await page.evaluate(() => {
      if (!currentChannel) {
        currentChannel = { id: 'mock-ch', name: '测试频道', owner: userName || 'Tester', users: [userName || 'Tester'] };
      }
      document.getElementById('room').classList.remove('no-channel');
      if (typeof closeSidebar === 'function') closeSidebar();
    });
  }

  // 3. Duo Inner Landscape (951×585): Chat drawer shows #chatCollapseBtn and tapping it closes drawer
  console.log('▶ 3. Duo Inner Landscape (951×585) Chat drawer close button & Channel header pill');
  const headerPill = await page.evaluate(() => {
    const t = document.getElementById('sidebarToggle').getBoundingClientRect();
    const h = document.getElementById('channelHeader').getBoundingClientRect();
    const inv = document.getElementById('inviteBtn').getBoundingClientRect();
    return {
      toggle: { left: t.left, top: t.top, right: t.right, bottom: t.bottom },
      header: { left: h.left, top: h.top, right: h.right, bottom: h.bottom, w: h.width, h: h.height },
      inviteVisible: inv.width > 0 && inv.height > 0,
    };
  });
  assert(headerPill.header.w > 60 && headerPill.header.h > 30, `951×585 floating channel header pill visible (${JSON.stringify(headerPill.header)})`);
  assert(!rectsOverlap(headerPill.toggle, headerPill.header), '951×585 sidebarToggle does NOT overlap channel header pill');
  assert(headerPill.inviteVisible, '951×585 #inviteBtn accessible in landscape');

  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 350));
  const chatCloseCheck = await page.evaluate(() => {
    const btn = document.getElementById('chatCollapseBtn');
    const r = btn.getBoundingClientRect();
    return {
      expanded: document.getElementById('chatPanel').classList.contains('mobile-expanded'),
      closeVisible: r.width > 0 && r.height > 0 && getComputedStyle(btn).display !== 'none',
    };
  });
  assert(chatCloseCheck.expanded && chatCloseCheck.closeVisible, `951×585 chat drawer shows #chatCollapseBtn (${JSON.stringify(chatCloseCheck)})`);
  await page.click('#chatCollapseBtn');
  await new Promise((r) => setTimeout(r, 300));
  const chatClosed = await page.$eval('#chatPanel', (el) => !el.classList.contains('mobile-expanded'));
  assert(chatClosed, '951×585 clicking #chatCollapseBtn closes chat drawer');

  // 4. Duo Outer Landscape (594×368): Drawer mutual exclusion, popup exclusion, modals fit, edge-swipe threshold
  console.log('▶ 4. Duo Outer Landscape (594×368) Mutual exclusion, modals, edge-swipe guard');
  await page.setViewport({ width: 594, height: 368, isMobile: true, hasTouch: true, isLandscape: true });
  await new Promise((r) => setTimeout(r, 300));

  // Mutual exclusion: open sidebar -> open chat -> sidebar auto-closes; open sidebar -> chat auto-closes
  await page.click('#sidebarToggle');
  await new Promise((r) => setTimeout(r, 200));
  assert(await page.$eval('#sidebar', (e) => e.classList.contains('open')), '594×368 sidebar opens');
  await page.click('#mobileChatBtn');
  await new Promise((r) => setTimeout(r, 250));
  const mutex1 = await page.evaluate(() => ({
    sb: document.getElementById('sidebar').classList.contains('open'),
    cp: document.getElementById('chatPanel').classList.contains('mobile-expanded'),
  }));
  assert(!mutex1.sb && mutex1.cp, `594×368 opening chat closes sidebar (${JSON.stringify(mutex1)})`);

  await page.click('#sidebarToggle');
  await new Promise((r) => setTimeout(r, 250));
  const mutex2 = await page.evaluate(() => ({
    sb: document.getElementById('sidebar').classList.contains('open'),
    cp: document.getElementById('chatPanel').classList.contains('mobile-expanded'),
  }));
  assert(mutex2.sb && !mutex2.cp, `594×368 opening sidebar closes chat (${JSON.stringify(mutex2)})`);
  await page.click('#sidebarToggle');
  await new Promise((r) => setTimeout(r, 200));

  // Edge tap WITHOUT swipe must NOT open sidebar!
  await page.touchscreen.tap(14, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert(await page.$eval('#sidebar', (e) => !e.classList.contains('open')), '594×368 tapping near left edge without horizontal swipe does NOT open sidebar');

  // Modals fit inside 594×368!
  await page.click('#inviteBtn');
  await new Promise((r) => setTimeout(r, 200));
  const modalFit = await page.evaluate(() => {
    const m = document.querySelector('#inviteModal .modal-content').getBoundingClientRect();
    const f = document.querySelector('#inviteModal .modal-footer').getBoundingClientRect();
    return { mBottom: Math.round(m.bottom), fBottom: Math.round(f.bottom), vh: window.innerHeight };
  });
  assert(modalFit.mBottom <= modalFit.vh && modalFit.fBottom <= modalFit.vh, `594×368 #inviteModal fits inside 368px (${JSON.stringify(modalFit)})`);
  await page.click('#closeInviteModal');
  await new Promise((r) => setTimeout(r, 150));

  // Popup mutual exclusion: volume slider vs moreMenu
  await page.evaluate(() => document.getElementById('micControlWrapper').classList.add('active'));
  await page.click('#moreMenuBtn');
  await new Promise((r) => setTimeout(r, 150));
  const popExcl = await page.evaluate(() => ({
    slider: document.getElementById('micControlWrapper').classList.contains('active'),
    menu: document.getElementById('moreMenu').classList.contains('open'),
  }));
  assert(!popExcl.slider && popExcl.menu, `594×368 opening #moreMenu closes volume slider (${JSON.stringify(popExcl)})`);
  await page.click('#moreMenuBtn');

  // 5. Share-Stage on Duo Outer Landscape (594×368): overlay buttons non-overlap + clicking video closes open drawer WITHOUT hiding HUD
  console.log('▶ 5. Duo Outer Landscape (594×368) Share-stage overlay buttons & drawer-first tap');
  await page.evaluate(() => {
    document.getElementById('participantsContainer').classList.remove('hidden');
    document.getElementById('screenShareContainer').classList.remove('hidden');
    document.getElementById('screenSharingUser').textContent = 'VeryLongUserNameForOverlapTest';
  });
  await new Promise((r) => setTimeout(r, 250));
  const shareCheck = await page.evaluate(() => {
    const ids = ['screenShareLabel', 'screenStopViewBtn', 'screenOrientationBtn', 'screenMinimizeBtn', 'screenFullscreenBtn'];
    const label = document.querySelector('.screen-share-label').getBoundingClientRect();
    const stop = document.getElementById('screenStopViewBtn').getBoundingClientRect();
    const ori = document.getElementById('screenOrientationBtn').getBoundingClientRect();
    const min = document.getElementById('screenMinimizeBtn').getBoundingClientRect();
    const full = document.getElementById('screenFullscreenBtn').getBoundingClientRect();
    return {
      label: { left: label.left, top: label.top, right: label.right, bottom: label.bottom },
      stop: { left: stop.left, top: stop.top, right: stop.right, bottom: stop.bottom },
      ori: { left: ori.left, top: ori.top, right: ori.right, bottom: ori.bottom },
      min: { left: min.left, top: min.top, right: min.right, bottom: min.bottom },
      full: { left: full.left, top: full.top, right: full.right, bottom: full.bottom },
      vw: window.innerWidth,
    };
  });
  assert(!rectsOverlap(shareCheck.label, shareCheck.stop), `594×368 share label does NOT overlap stop button (${JSON.stringify({ label: shareCheck.label, stop: shareCheck.stop })})`);
  assert(!rectsOverlap(shareCheck.stop, shareCheck.ori) && !rectsOverlap(shareCheck.ori, shareCheck.min) && !rectsOverlap(shareCheck.min, shareCheck.full), '594×368 share overlay buttons do not overlap each other');

  // Open sidebar during share stage -> tap center of video -> closes sidebar and keeps HUD VISIBLE!
  await page.click('#sidebarToggle');
  await new Promise((r) => setTimeout(r, 200));
  await page.touchscreen.tap(420, 200);
  await new Promise((r) => setTimeout(r, 200));
  const afterShareTap = await page.evaluate(() => ({
    sbOpen: document.getElementById('sidebar').classList.contains('open'),
    hudHidden: document.getElementById('room').classList.contains('hud-hidden'),
  }));
  assert(!afterShareTap.sbOpen && !afterShareTap.hudHidden, `594×368 share video tap closes open sidebar without hiding HUD (${JSON.stringify(afterShareTap)})`);

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);

  console.log(`\n══════════════════════════════════════════`);
  console.log(`FLOW RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

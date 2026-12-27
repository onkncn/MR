import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
const CHROME_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
];
const executablePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!executablePath) throw new Error('No chromium binary found');

let passed = 0;
let failed = 0;
const failures = [];
function assert(cond, msg) {
  if (cond) {
    passed++;
  } else {
    failed++;
    failures.push(msg);
    console.error('  ✗ FAIL:', msg);
  }
}

async function enterChannelWithoutPolluting(page) {
  // Login as ephemeral test user and enter first existing channel (no channel creation / no message sending)
  await page.evaluate(() => {
    window.__MR_SKIP_MAIL_PROVISION__ = true;
    const input = document.getElementById('userName');
    const btn = document.getElementById('loginBtn');
    if (input && btn && !document.getElementById('lobby').classList.contains('hidden')) {
      input.value = 'duo_e2e_probe';
      btn.click();
    }
  });
  await page.waitForFunction(() => !document.getElementById('room').classList.contains('hidden'), { timeout: 8000 });
  // Wait for channels to render and join the first channel OR simulate joined room state if none
  await new Promise((r) => setTimeout(r, 500));
  const joined = await page.evaluate(() => {
    const item = document.querySelector('#channelList .channel-item');
    if (item) {
      item.click();
      return true;
    }
    // Fallback: ensure room isn't stuck in no-channel so controls are visible
    document.getElementById('room').classList.remove('no-channel');
    return false;
  });
  await new Promise((r) => setTimeout(r, 400));
  // Ensure controls & chat are usable even if there are 0 channels on server
  await page.evaluate(() => {
    if (!currentChannel) {
      currentChannel = { id: 'mock-ch', name: '测试频道', owner: userName || 'Tester', users: [userName || 'Tester'] };
    }
    document.getElementById('room').classList.remove('no-channel');
  });
  return joined;
}

const POSTURES = [
  { name: 'Duo Outer Portrait (Safari)', w: 382, h: 580, touch: true, expectScreen: 'duo-outer-portrait', landscape: false },
  { name: 'Duo Outer Portrait (Standalone)', w: 466, h: 678, touch: true, expectScreen: 'duo-outer-portrait', landscape: false },
  { name: 'Duo Inner Split View', w: 385, h: 571, touch: true, expectScreen: 'duo-outer-portrait', landscape: false },
  { name: 'Duo Inner Portrait (SVH)', w: 669, h: 867, touch: true, expectScreen: 'duo-inner-portrait', landscape: false },
  { name: 'Duo Inner Portrait (Standalone)', w: 669, h: 951, touch: true, expectScreen: 'duo-inner-portrait', landscape: false },
  { name: 'Duo Outer Landscape (Safari)', w: 594, h: 368, touch: true, expectScreen: 'duo-outer-landscape', landscape: true },
  { name: 'Duo Outer Landscape (Standalone)', w: 678, h: 466, touch: true, expectScreen: 'duo-outer-landscape', landscape: true },
  { name: 'Duo Inner Landscape (SVH)', w: 951, h: 585, touch: true, expectScreen: 'duo-inner-landscape', landscape: true },
  { name: 'Duo Inner Landscape (Standalone)', w: 951, h: 669, touch: true, expectScreen: 'duo-inner-landscape', landscape: true },
  { name: 'iPhone 17 PM Portrait', w: 440, h: 956, touch: true, expectScreen: 'phone-portrait', landscape: false },
  { name: 'iPhone 17 PM Landscape', w: 956, h: 440, touch: true, expectScreen: 'phone-landscape', landscape: true },
  { name: 'Desktop', w: 1280, h: 900, touch: false, expectScreen: 'desktop', landscape: false },
];

const browser = await puppeteer.launch({
  executablePath,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});

const pageErrors = [];
try {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewport({ width: 951, height: 585, isMobile: true, hasTouch: true, isLandscape: true });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await enterChannelWithoutPolluting(page);

  // 1. Check CSS dual-screen Viewport Segments rules & iOS meta tags loaded
  const metaAndCss = await page.evaluate(() => {
    const cap = document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.content;
    const sb = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.content;
    const ver = document.getElementById('appVersionTag')?.textContent?.trim();
    let hasHorizSeg = false;
    let hasVertSeg = false;
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const r of rules) {
        const t = r.conditionText || r.media?.mediaText || '';
        if (t.includes('horizontal-viewport-segments')) hasHorizSeg = true;
        if (t.includes('vertical-viewport-segments')) hasVertSeg = true;
      }
    }
    return { cap, sb, ver, hasHorizSeg, hasVertSeg };
  });
  assert(metaAndCss.cap === 'yes', 'apple-mobile-web-app-capable=yes');
  assert(metaAndCss.sb === 'black-translucent', 'apple-mobile-web-app-status-bar-style=black-translucent');
  assert(metaAndCss.ver === (process.env.MR_EXPECTED_VERSION || 'v3.14.0'), `version tag is v3.8.1 (got ${metaAndCss.ver})`);
  assert(metaAndCss.hasHorizSeg, 'CSS has @media (horizontal-viewport-segments: 2)');
  assert(metaAndCss.hasVertSeg, 'CSS has @media (vertical-viewport-segments: 2)');

  // 2. Test all 12 postures (layout, hit-test, stacking context, zero overflow)
  for (const p of POSTURES) {
    console.log(`\n▶ Testing posture: ${p.name} (${p.w}×${p.h})`);
    await page.setViewport({
      width: p.w,
      height: p.h,
      isMobile: p.touch,
      hasTouch: p.touch,
      isLandscape: p.w >= p.h,
    });
    await new Promise((r) => setTimeout(r, 250));

    const probe = await page.evaluate(() => {
      const room = document.getElementById('room');
      const mc = document.querySelector('.main-controls');
      const mainContent = document.querySelector('.main-content');
      const mcStyle = getComputedStyle(mc);
      const mainContentStyle = getComputedStyle(mainContent);
      const mcRect = mc.getBoundingClientRect();
      const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;

      const btnIds = ['toggleAudioBtn', 'toggleVideoBtn', 'toggleScreenShareBtn', 'mobileChatBtn', 'moreMenuBtn', 'sidebarToggle'];
      const hits = {};
      for (const id of btnIds) {
        const el = document.getElementById(id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const visible = r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
        if (!visible) {
          hits[id] = { visible: false };
          continue;
        }
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const topEl = document.elementFromPoint(cx, cy);
        const hitSelf = !!(topEl && (topEl === el || el.contains(topEl)));
        hits[id] = {
          visible: true,
          hitSelf,
          topTag: topEl ? `${topEl.tagName}#${topEl.id}.${topEl.className}` : 'null',
          cx: Math.round(cx),
          cy: Math.round(cy),
          rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) },
        };
      }
      return {
        duoScreen: room.dataset.duoScreen,
        overflowX,
        mcRect: { l: Math.round(mcRect.left), t: Math.round(mcRect.top), r: Math.round(mcRect.right), b: Math.round(mcRect.bottom), w: Math.round(mcRect.width), h: Math.round(mcRect.height) },
        bottomGap: Math.round(window.innerHeight - mcRect.bottom),
        mcZ: mcStyle.zIndex,
        mcPE: mcStyle.pointerEvents,
        mainContentZ: mainContentStyle.zIndex,
        mainContentPos: mainContentStyle.position,
        mainContentOverflow: mainContentStyle.overflow,
        hits,
      };
    });

    assert(probe.duoScreen === p.expectScreen, `${p.name}: data-duo-screen=${probe.duoScreen} (expected ${p.expectScreen})`);
    assert(!probe.overflowX, `${p.name}: zero horizontal overflow`);
    assert(probe.mcPE === 'auto', `${p.name}: .main-controls pointer-events=auto (got ${probe.mcPE})`);
    assert(probe.mcRect.l >= 0 && probe.mcRect.r <= p.w + 1, `${p.name}: capsule within X viewport [${probe.mcRect.l}..${probe.mcRect.r}] vs ${p.w}`);
    assert(probe.mcRect.t >= 0 && probe.mcRect.b <= p.h, `${p.name}: capsule within Y viewport [${probe.mcRect.t}..${probe.mcRect.b}] vs ${p.h}`);

    if (p.landscape) {
      assert(probe.mainContentZ === 'auto', `${p.name}: .main-content z-index=auto (got ${probe.mainContentZ})`);
      assert(probe.mainContentOverflow === 'visible', `${p.name}: .main-content overflow=visible (got ${probe.mainContentOverflow})`);
      assert(Number(probe.mcZ) >= 400, `${p.name}: .main-controls z-index>=400 (got ${probe.mcZ})`);
      assert(probe.bottomGap >= 15, `${p.name}: capsule clears bottom gesture bar (>=15px, got ${probe.bottomGap}px)`);
    }

    // Verify hit-testing on all visible capsule buttons + sidebarToggle
    for (const [id, info] of Object.entries(probe.hits)) {
      if (info.visible) {
        assert(info.hitSelf, `${p.name}: elementFromPoint(${info.cx},${info.cy}) hits #${id} (got ${info.topTag})`);
      }
    }

    // Real touchscreen.tap interaction test on Duo Outer Landscape & Duo Inner Landscape!
    if (p.expectScreen === 'duo-outer-landscape' || p.expectScreen === 'duo-inner-landscape') {
      // A) Tap Speaker button (#toggleVideoBtn) → must toggle .speaker-active immediately WITHOUT opening slider!
      const beforeSpk = await page.$eval('#toggleVideoBtn', (el) => el.classList.contains('speaker-active'));
      await page.touchscreen.tap(probe.hits.toggleVideoBtn.cx, probe.hits.toggleVideoBtn.cy);
      await new Promise((r) => setTimeout(r, 120));
      const afterSpk = await page.evaluate(() => ({
        active: document.getElementById('toggleVideoBtn').classList.contains('speaker-active'),
        sliderOpen: document.getElementById('speakerControlWrapper').classList.contains('active'),
      }));
      assert(afterSpk.active !== beforeSpk, `${p.name}: tap #toggleVideoBtn toggles speaker (${beforeSpk} -> ${afterSpk.active})`);
      assert(!afterSpk.sliderOpen, `${p.name}: quick tap #toggleVideoBtn does NOT trigger hover-reveal slider`);
      // Tap again to restore
      await page.touchscreen.tap(probe.hits.toggleVideoBtn.cx, probe.hits.toggleVideoBtn.cy);
      await new Promise((r) => setTimeout(r, 120));

      // B) Tap Mic button (#toggleAudioBtn) → click event must reach button cleanly without slider hijack
      await page.evaluate(() => {
        window.__micClicked = 0;
        const btn = document.getElementById('toggleAudioBtn');
        btn.addEventListener('click', () => { window.__micClicked++; }, { once: true });
      });
      await page.touchscreen.tap(probe.hits.toggleAudioBtn.cx, probe.hits.toggleAudioBtn.cy);
      await new Promise((r) => setTimeout(r, 120));
      const micRes = await page.evaluate(() => ({
        clicked: window.__micClicked,
        sliderOpen: document.getElementById('micControlWrapper').classList.contains('active'),
      }));
      assert(micRes.clicked === 1, `${p.name}: tap #toggleAudioBtn fires click cleanly (got ${micRes.clicked})`);
      assert(!micRes.sliderOpen, `${p.name}: quick tap #toggleAudioBtn does NOT trigger hover-reveal slider`);

      // C) Tap More Menu (#moreMenuBtn) → opens above capsule inside viewport, then tap outside closes & cleans backdrop
      await page.touchscreen.tap(probe.hits.moreMenuBtn.cx, probe.hits.moreMenuBtn.cy);
      await new Promise((r) => setTimeout(r, 120));
      const menuState = await page.evaluate(() => {
        const mm = document.getElementById('moreMenu');
        const mc = document.querySelector('.main-controls');
        const mr = mm.getBoundingClientRect();
        const cr = mc.getBoundingClientRect();
        return {
          open: mm.classList.contains('open'),
          top: Math.round(mr.top),
          bottom: Math.round(mr.bottom),
          ctrlTop: Math.round(cr.top),
          left: Math.round(mr.left),
          right: Math.round(mr.right),
          vw: window.innerWidth,
        };
      });
      assert(menuState.open, `${p.name}: tap #moreMenuBtn opens #moreMenu`);
      assert(menuState.top >= 0 && menuState.bottom <= menuState.ctrlTop + 2, `${p.name}: #moreMenu floats above capsule (top=${menuState.top}, bottom=${menuState.bottom}, ctrlTop=${menuState.ctrlTop})`);
      assert(menuState.left >= 0 && menuState.right <= menuState.vw + 1, `${p.name}: #moreMenu inside X viewport`);
      // Tap top-left neutral area to close menu
      await page.touchscreen.tap(Math.round(p.w * 0.25), 24);
      await new Promise((r) => setTimeout(r, 120));
      const menuClosed = await page.evaluate(() => ({
        open: document.getElementById('moreMenu').classList.contains('open'),
        backdrops: document.querySelectorAll('.more-menu-backdrop').length,
      }));
      assert(!menuClosed.open && menuClosed.backdrops === 0, `${p.name}: tap outside closes #moreMenu & removes backdrop`);

      // D) Tap Chat button (#mobileChatBtn) → opens right drawer WITHOUT hiding .main-controls!
      await page.touchscreen.tap(probe.hits.mobileChatBtn.cx, probe.hits.mobileChatBtn.cy);
      await new Promise((r) => setTimeout(r, 480)); // wait past 400ms kbSettleTimer!
      const chatOpenState = await page.evaluate(() => {
        const cp = document.getElementById('chatPanel');
        const mc = document.querySelector('.main-controls');
        const ch = document.querySelector('.current-channel');
        return {
          expanded: cp.classList.contains('mobile-expanded'),
          mcDisplay: getComputedStyle(mc).display,
          chDisplay: getComputedStyle(ch).display,
        };
      });
      assert(chatOpenState.expanded, `${p.name}: tap #mobileChatBtn opens chat drawer`);
      assert(chatOpenState.mcDisplay !== 'none', `${p.name}: opening landscape chat drawer does NOT hide .main-controls (display=${chatOpenState.mcDisplay})`);
      assert(chatOpenState.chDisplay !== 'none', `${p.name}: opening landscape chat drawer does NOT hide .current-channel (display=${chatOpenState.chDisplay})`);
      // Close chat drawer via collapse button or main content tap
      await page.evaluate(() => {
        if (typeof collapseMobileChat === 'function') collapseMobileChat();
      });
      await new Promise((r) => setTimeout(r, 150));

      // E) Tap Sidebar toggle (#sidebarToggle) → opens & closes sidebar
      await page.touchscreen.tap(probe.hits.sidebarToggle.cx, probe.hits.sidebarToggle.cy);
      await new Promise((r) => setTimeout(r, 120));
      const sbOpen = await page.$eval('#sidebar', (el) => el.classList.contains('open'));
      assert(sbOpen, `${p.name}: tap #sidebarToggle opens sidebar`);
      await page.touchscreen.tap(probe.hits.sidebarToggle.cx, probe.hits.sidebarToggle.cy);
      await new Promise((r) => setTimeout(r, 120));
      const sbClosed = await page.$eval('#sidebar', (el) => !el.classList.contains('open'));
      assert(sbClosed, `${p.name}: second tap #sidebarToggle closes sidebar`);
    }
  }

  // 3. Delayed 3.5s test in Duo Inner Landscape (951×585) — confirm controls NEVER auto-hide or lock!
  console.log('\n▶ Testing 3.5s idle stability + portrait→landscape rotation + share stage HUD on Duo Inner Landscape');
  await page.setViewport({ width: 669, height: 867, isMobile: true, hasTouch: true, isLandscape: false });
  await new Promise((r) => setTimeout(r, 200));
  await page.setViewport({ width: 951, height: 585, isMobile: true, hasTouch: true, isLandscape: true });
  await new Promise((r) => setTimeout(r, 3600));
  const afterIdle = await page.evaluate(() => {
    const mc = document.querySelector('.main-controls');
    const spk = document.getElementById('toggleVideoBtn');
    const r = spk.getBoundingClientRect();
    const cs = getComputedStyle(mc);
    return {
      opacity: cs.opacity,
      pe: cs.pointerEvents,
      display: cs.display,
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
      before: spk.classList.contains('speaker-active'),
    };
  });
  assert(afterIdle.opacity === '1' && afterIdle.pe === 'auto' && afterIdle.display !== 'none', `Duo Inner Landscape after 3.5s idle stays visible & clickable (op=${afterIdle.opacity}, pe=${afterIdle.pe}, disp=${afterIdle.display})`);
  await page.touchscreen.tap(afterIdle.cx, afterIdle.cy);
  await new Promise((r) => setTimeout(r, 120));
  const afterIdleTap = await page.$eval('#toggleVideoBtn', (el) => el.classList.contains('speaker-active'));
  assert(afterIdleTap !== afterIdle.before, 'Duo Inner Landscape tap after 3.5s idle toggles speaker');

  // 4. Share-stage HUD wake + button tap in Duo Inner Landscape
  await page.evaluate(() => {
    document.getElementById('participantsContainer').classList.remove('hidden');
    document.getElementById('screenShareContainer').classList.remove('hidden');
  });
  await new Promise((r) => setTimeout(r, 2800)); // let HUD auto-hide after 2.5s
  const hudHiddenCheck = await page.$eval('#room', (el) => ({
    stage: el.classList.contains('mobile-share-stage'),
    hidden: el.classList.contains('hud-hidden'),
  }));
  assert(hudHiddenCheck.stage && hudHiddenCheck.hidden, `Share stage activates & auto-hides HUD (${JSON.stringify(hudHiddenCheck)})`);
  // Tap screen center to wake HUD
  await page.touchscreen.tap(475, 290);
  await new Promise((r) => setTimeout(r, 150));
  const hudWoke = await page.$eval('#room', (el) => !el.classList.contains('hud-hidden'));
  assert(hudWoke, 'Tap screen wakes HUD in Duo landscape share stage');
  // Now tap speaker button while share stage HUD is visible!
  const beforeShareSpk = await page.$eval('#toggleVideoBtn', (el) => el.classList.contains('speaker-active'));
  const shareSpkPt = await page.$eval('#toggleVideoBtn', (el) => {
    const r = el.getBoundingClientRect();
    return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
  });
  await page.touchscreen.tap(shareSpkPt.cx, shareSpkPt.cy);
  await new Promise((r) => setTimeout(r, 120));
  const afterShareSpk = await page.$eval('#toggleVideoBtn', (el) => el.classList.contains('speaker-active'));
  assert(afterShareSpk !== beforeShareSpk, 'Tap #toggleVideoBtn works during share stage on Duo landscape');

  // Cleanup share stage
  await page.evaluate(() => {
    document.getElementById('screenShareContainer').classList.add('hidden');
  });

  // 5. Zero JS page errors
  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);

  console.log(`\n══════════════════════════════════════════`);
  console.log(`RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}

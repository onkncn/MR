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
function overlaps(a, b) {
  return !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1);
}

const browser = await puppeteer.launch({
  executablePath: bin,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors'],
});

const pageErrors = [];

async function setupShareRoom(page, w, h, isMobile = false, isLandscape = false) {
  await page.setViewport({ width: w, height: h, isMobile, hasTouch: isMobile, isLandscape });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await page.evaluate(() => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'pip-test', name: 'PipRoom', owner: 'MeUser', users: ['MeUser', 'Alice'] };
    document.getElementById('participantsContainer').classList.remove('hidden');
    showScreenShare('Alice');
  });
  await new Promise((r) => setTimeout(r, 200));
}

try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Desktop (1280x900): Standard Picture-in-Picture API + Placeholder + Restore + Zero Overlap
  console.log('\n▶ 1. Desktop (1280×900): Standard PiP API, Placeholder, Restore & Non-Overlap');
  await setupShareRoom(page, 1280, 900, false, false);
  const deskRes = await page.evaluate(async () => {
    const ver = document.getElementById('appVersionTag')?.textContent?.trim();
    const pipBtn = document.getElementById('screenPipBtn');
    const fullBtn = document.getElementById('screenFullscreenBtn');
    const oriBtn = document.getElementById('screenOrientationBtn');
    const stopBtn = document.getElementById('screenStopViewBtn');
    const r = (el) => {
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, w: Math.round(b.width), h: Math.round(b.height) };
    };
    // Mock live MediaStream + Standard PiP API
    const v = document.getElementById('remoteScreenVideo');
    const fakeStream = new MediaStream();
    v.srcObject = fakeStream;
    let pipEl = null;
    let reqCalls = 0;
    let exitCalls = 0;
    Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, get: () => true });
    Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, get: () => pipEl });
    v.requestPictureInPicture = async () => {
      reqCalls++;
      pipEl = v;
      v.dispatchEvent(new Event('enterpictureinpicture'));
      return {};
    };
    document.exitPictureInPicture = async () => {
      exitCalls++;
      pipEl = null;
      v.dispatchEvent(new Event('leavepictureinpicture'));
    };

    pipBtn.click();
    await new Promise((res) => setTimeout(res, 60));
    const entered = {
      reqCalls,
      active: pipBtn.classList.contains('active'),
      placeholderVisible: !document.getElementById('screenPipPlaceholder').classList.contains('hidden'),
    };
    document.getElementById('screenPipRestoreBtn').click();
    await new Promise((res) => setTimeout(res, 60));
    const exited = {
      exitCalls,
      active: pipBtn.classList.contains('active'),
      placeholderHidden: document.getElementById('screenPipPlaceholder').classList.contains('hidden'),
    };
    return { ver, rects: { pip: r(pipBtn), full: r(fullBtn), ori: r(oriBtn), stop: r(stopBtn) }, entered, exited };
  });
  assert(deskRes.ver === (process.env.MR_EXPECTED_VERSION || 'v3.10.1'), `Version badge is v3.8.1 (got ${deskRes.ver})`);
  assert(deskRes.rects.pip.w >= 40 && !overlaps(deskRes.rects.pip, deskRes.rects.full) && !overlaps(deskRes.rects.pip, deskRes.rects.ori) && !overlaps(deskRes.rects.ori, deskRes.rects.stop), `Desktop PiP button non-overlapping (${JSON.stringify(deskRes.rects)})`);
  assert(deskRes.entered.reqCalls === 1 && deskRes.entered.active && deskRes.entered.placeholderVisible, `Desktop enters native PiP & shows placeholder (${JSON.stringify(deskRes.entered)})`);
  assert(deskRes.exited.exitCalls === 1 && !deskRes.exited.active && deskRes.exited.placeholderHidden, `Desktop restore button exits native PiP cleanly (${JSON.stringify(deskRes.exited)})`);

  // 2. iOS / iPhone Duo Unfolded Portrait (669x867): Synchronous WebKit Native PiP via Touch + Auto-Exit on Share End
  console.log('\n▶ 2. iPhone Duo Portrait (669×867): iOS WebKit Synchronous System PiP & Auto-Exit');
  await setupShareRoom(page, 669, 867, true, false);
  const iosRes = await page.evaluate(() => {
    document.documentElement.classList.add('ios-device');
    const v = document.getElementById('remoteScreenVideo');
    let mode = 'inline';
    const modeHistory = [];
    v.webkitSupportsPresentationMode = (m) => m === 'picture-in-picture' || m === 'inline';
    Object.defineProperty(v, 'webkitPresentationMode', { configurable: true, get: () => mode });
    v.webkitSetPresentationMode = (m) => {
      mode = m;
      modeHistory.push(m);
      v.dispatchEvent(new Event('webkitpresentationmodechanged'));
    };

    const pipBtn = document.getElementById('screenPipBtn');
    const r = pipBtn.getBoundingClientRect();
    const t = new Touch({ identifier: 1, target: pipBtn, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
    pipBtn.dispatchEvent(new TouchEvent('touchstart', { touches: [t], changedTouches: [t], bubbles: true, cancelable: true }));
    pipBtn.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [t], bubbles: true, cancelable: true }));

    // Check SYNCHRONOUSLY right after touchend (iOS user-gesture requirement!)
    const syncEntered = {
      mode,
      active: pipBtn.classList.contains('active'),
      placeholderVisible: !document.getElementById('screenPipPlaceholder').classList.contains('hidden'),
    };
    // Simulate sharer stopping share -> must auto-exit iOS PiP
    showScreenShare(null);
    const afterEnd = {
      mode,
      active: pipBtn.classList.contains('active'),
      modeHistory,
    };
    return { syncEntered, afterEnd };
  });
  assert(iosRes.syncEntered.mode === 'picture-in-picture' && iosRes.syncEntered.active && iosRes.syncEntered.placeholderVisible, `iOS WebKit PiP enters synchronously on touchend (${JSON.stringify(iosRes.syncEntered)})`);
  assert(iosRes.afterEnd.mode === 'inline' && !iosRes.afterEnd.active, `Ending screen share auto-exits iOS PiP (${JSON.stringify(iosRes.afterEnd)})`);

  // 3. Fallback Draggable In-Page PiP (when native PiP unavailable) + Live Sharer Switch + Drag Snap + Restore + Cleanup
  console.log('\n▶ 3. Fallback Draggable In-Page PiP (669×867): Open, Switch Sharer, Drag, Restore & Cleanup');
  await setupShareRoom(page, 669, 867, true, false);
  const inlineRes = await page.evaluate(() => {
    const v = document.getElementById('remoteScreenVideo');
    Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, get: () => false });
    v.webkitSupportsPresentationMode = undefined;
    document.getElementById('screenPipBtn').click();

    const pip = document.getElementById('screenInlinePip');
    const opened = {
      exists: Boolean(pip),
      stageHidden: document.getElementById('screenShareContainer').classList.contains('hidden'),
      label: pip?.querySelector('.screen-inline-pip-label')?.textContent,
      w: pip ? Math.round(pip.getBoundingClientRect().width) : 0,
    };

    // Switch sharer while inline PiP is open -> updates label & keeps stage hidden
    showScreenShare('Bob');
    const afterSwitch = {
      label: pip?.querySelector('.screen-inline-pip-label')?.textContent,
      stageStillHidden: document.getElementById('screenShareContainer').classList.contains('hidden'),
    };

    // Drag to top-left corner and release -> snaps to left edge
    const b0 = pip.getBoundingClientRect();
    pip.dispatchEvent(new PointerEvent('pointerdown', { clientX: b0.left + 20, clientY: b0.top + 20, pointerId: 1, bubbles: true }));
    pip.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 80, pointerId: 1, bubbles: true }));
    pip.dispatchEvent(new PointerEvent('pointerup', { clientX: 40, clientY: 80, pointerId: 1, bubbles: true }));
    const snappedLeft = parseInt(pip.style.left, 10);

    // Click restore -> removes inline PiP & shows main screen share stage
    pip.querySelector('.screen-inline-pip-btn.restore').click();
    const afterRestore = {
      pipGone: !document.getElementById('screenInlinePip'),
      stageVisible: !document.getElementById('screenShareContainer').classList.contains('hidden'),
    };

    // Open again and verify showScreenShare(null) cleans it up cleanly
    document.getElementById('screenPipBtn').click();
    const reopened = Boolean(document.getElementById('screenInlinePip'));
    showScreenShare(null);
    const cleanedOnEnd = !document.getElementById('screenInlinePip') && document.getElementById('screenShareContainer').classList.contains('hidden');

    return { opened, afterSwitch, snappedLeft, afterRestore, reopened, cleanedOnEnd };
  });
  assert(inlineRes.opened.exists && inlineRes.opened.stageHidden && inlineRes.opened.label === 'Alice 的屏幕' && inlineRes.opened.w >= 200, `Inline PiP fallback opens cleanly (${JSON.stringify(inlineRes.opened)})`);
  assert(inlineRes.afterSwitch.label === 'Bob 的屏幕' && inlineRes.afterSwitch.stageStillHidden, `Inline PiP syncs sharer switch live (${JSON.stringify(inlineRes.afterSwitch)})`);
  assert(inlineRes.snappedLeft === 12, `Inline PiP drags and snaps magnetically to corner (left=${inlineRes.snappedLeft})`);
  assert(inlineRes.afterRestore.pipGone && inlineRes.afterRestore.stageVisible, `Inline PiP restore button restores full stage (${JSON.stringify(inlineRes.afterRestore)})`);
  assert(inlineRes.reopened && inlineRes.cleanedOnEnd, `Inline PiP cleans up completely on share end`);

  // 4. Zero Button Overlap on Narrow Duo Outer Portrait (382x580) & Duo Outer Landscape (594x368)
  for (const vp of [
    { name: 'Duo Outer Portrait (382×580)', w: 382, h: 580, land: false },
    { name: 'Duo Outer Landscape (594×368)', w: 594, h: 368, land: true },
  ]) {
    console.log(`\n▶ 4. Non-Overlap Check: ${vp.name}`);
    await setupShareRoom(page, vp.w, vp.h, true, vp.land);
    const rects = await page.evaluate(() => {
      document.getElementById('screenSharingUser').textContent = 'VeryLongSharerNameOverlapTest';
      const r = (sel) => {
        const b = document.querySelector(sel).getBoundingClientRect();
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
      };
      return {
        label: r('.screen-share-label'),
        stop: r('#screenStopViewBtn'),
        ori: r('#screenOrientationBtn'),
        min: r('#screenMinimizeBtn'),
        pip: r('#screenPipBtn'),
        full: r('#screenFullscreenBtn'),
      };
    });
    assert(
      !overlaps(rects.label, rects.stop) &&
      !overlaps(rects.stop, rects.ori) &&
      !overlaps(rects.ori, rects.min) &&
      !overlaps(rects.min, rects.pip) &&
      !overlaps(rects.pip, rects.full),
      `${vp.name}: label & all 5 overlay buttons (stop/ori/min/pip/full) have ZERO overlap (${JSON.stringify(rects)})`
    );
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`SCREEN PIP v3.8.1 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

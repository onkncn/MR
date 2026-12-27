import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { io } = require('socket.io-client');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
const SOCKET_URL = URL.replace(/\/$/, '');
const EXPECTED_VER = process.env.MR_EXPECTED_VERSION || 'v3.14.1';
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
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required'],
});

const pageErrors = [];

try {
  // 1. iPhone / Duo Landscape & Portrait: Clicking "查看共享内容" & "暂停本地预览" works with real touch taps
  console.log('\n▶ 1. Self-Preview Prompt ("查看共享内容") & Pause Button across iOS Portrait / Duo Landscapes');
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');

  const postures = [
    { name: 'Duo Outer Landscape 594×368', w: 594, h: 368, land: true },
    { name: 'Duo Inner Landscape 867×669', w: 867, h: 669, land: true },
    { name: 'iPhone Portrait 390×844', w: 390, h: 844, land: false },
  ];

  for (const vp of postures) {
    await page.setViewport({ width: vp.w, height: vp.h, isMobile: true, hasTouch: true, isLandscape: vp.land });
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

    const beforeTap = await page.evaluate(() => {
      document.getElementById('lobby').classList.add('hidden');
      const room = document.getElementById('room');
      room.classList.remove('hidden', 'no-channel');
      userName = 'DuoSharer';
      currentChannel = { id: 'ori-ch', name: '横屏测试', owner: 'DuoSharer', users: ['DuoSharer'] };
      channelList.splice(0, channelList.length, currentChannel);

      // Create synthetic MediaStream via canvas so remoteScreenVideo.srcObject can genuinely play
      const c = document.createElement('canvas');
      c.width = 669;
      c.height = 951;
      const g = c.getContext('2d');
      g.fillStyle = '#334155';
      g.fillRect(0, 0, c.width, c.height);
      const fakeStream = c.captureStream(15);

      screenSharing = true;
      screenStream = fakeStream;
      screenStreams.set(userName, fakeStream);
      showOwnScreenShareStatus();

      const prompt = document.getElementById('selfScreenPreviewPrompt');
      const actionSpan = prompt?.querySelector('.self-screen-preview-action');
      const r = (actionSpan || prompt).getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {
        ver: document.getElementById('appVersionTag')?.textContent?.trim(),
        cx, cy,
        promptPe: prompt ? getComputedStyle(prompt).pointerEvents : '',
        containerPe: getComputedStyle(document.getElementById('screenShareContainer')).pointerEvents,
        isDirectHit: Boolean(hit && prompt && (hit === prompt || prompt.contains(hit))),
        pausedClass: document.getElementById('screenShareContainer').classList.contains('self-preview-paused'),
      };
    });

    // Real touchscreen tap on "查看共享内容"
    await page.touchscreen.tap(beforeTap.cx, beforeTap.cy);
    await new Promise((r) => setTimeout(r, 120));

    const afterViewTap = await page.evaluate(() => {
      const sc = document.getElementById('screenShareContainer');
      const prompt = document.getElementById('selfScreenPreviewPrompt');
      const pauseBtn = document.getElementById('selfScreenPreviewPauseBtn');
      const rv = document.getElementById('remoteScreenVideo');
      const pr = pauseBtn ? pauseBtn.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const pHit = pr.width > 0 ? document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2) : null;
      return {
        promptHidden: prompt?.classList.contains('hidden'),
        pausedClassRemoved: !sc.classList.contains('self-preview-paused'),
        hasSrcObject: Boolean(rv && rv.srcObject),
        viewingSelf: viewingScreenOf === 'DuoSharer',
        pauseBtnVisible: Boolean(pauseBtn && !pauseBtn.classList.contains('hidden') && pr.width > 20),
        pauseBtnDirect: Boolean(pHit && pauseBtn && (pHit === pauseBtn || pauseBtn.contains(pHit))),
        pauseCx: pr.left + pr.width / 2,
        pauseCy: pr.top + pr.height / 2,
      };
    });

    // Real touchscreen tap on "暂停本地预览" to return to paused card
    await page.touchscreen.tap(afterViewTap.pauseCx, afterViewTap.pauseCy);
    await new Promise((r) => setTimeout(r, 120));

    const afterPauseTap = await page.evaluate(() => {
      const sc = document.getElementById('screenShareContainer');
      const prompt = document.getElementById('selfScreenPreviewPrompt');
      const pauseBtn = document.getElementById('selfScreenPreviewPauseBtn');
      return {
        pausedAgain: sc.classList.contains('self-preview-paused'),
        promptVisibleAgain: Boolean(prompt && !prompt.classList.contains('hidden')),
        pauseHiddenAgain: Boolean(pauseBtn && pauseBtn.classList.contains('hidden')),
      };
    });

    assert(
      beforeTap.ver === EXPECTED_VER && beforeTap.containerPe === 'auto' && beforeTap.promptPe === 'auto' && beforeTap.isDirectHit && beforeTap.pausedClass,
      `${vp.name}: #selfScreenPreviewPrompt ("查看共享内容") directly tappable (pointerEvents=auto) (${JSON.stringify(beforeTap)})`
    );
    assert(
      afterViewTap.promptHidden && afterViewTap.pausedClassRemoved && afterViewTap.hasSrcObject && afterViewTap.viewingSelf && afterViewTap.pauseBtnVisible && afterViewTap.pauseBtnDirect,
      `${vp.name}: Real tap on "查看共享内容" attaches video stream & shows tappable "暂停本地预览" (${JSON.stringify(afterViewTap)})`
    );
    assert(
      afterPauseTap.pausedAgain && afterPauseTap.promptVisibleAgain && afterPauseTap.pauseHiddenAgain,
      `${vp.name}: Real tap on "暂停本地预览" cleanly pauses self-preview again (${JSON.stringify(afterPauseTap)})`
    );
  }

  // 2. Desktop Viewer (1280×800): Auto-rotation of iPhone Duo Landscape (portrait buffer 669×951) + Manual 1-tap Rotate
  console.log('\n▶ 2. Desktop Viewer: Auto Landscape Correction for iPhone Duo Portrait Buffer + Manual 1-Tap Rotate');
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36');
  await page.setViewport({ width: 1280, height: 800, isMobile: false, hasTouch: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  const autoRotRes = await page.evaluate(async () => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'DesktopViewer';
    currentChannel = { id: 'ori-ch', name: '横屏观看', owner: 'DuoSharer', users: ['DesktopViewer', 'DuoSharer'] };
    channelList.splice(0, channelList.length, currentChannel);
    participants.clear();
    participants.set('DuoSharer', { ip: '10.0.0.2', screenSharing: true });

    // Simulate iPhone Duo ReplayKit landscape share emitting portrait buffer (669×951)
    const c = document.createElement('canvas');
    c.width = 669;
    c.height = 951;
    const g = c.getContext('2d');
    g.fillStyle = '#0f172a';
    g.fillRect(0, 0, c.width, c.height);
    const duoStream = c.captureStream(15);

    screenStreams.set('DuoSharer', duoStream);
    screenShareMetaByUser.set('DuoSharer', {
      orientation: 'landscape',
      angle: 90,
      isIOS: true,
      isMobile: true,
      vw: 951,
      vh: 669,
      trackW: 669,
      trackH: 951,
    });
    switchScreenView('DuoSharer');

    // Wait for video metadata to resolve
    await new Promise((resolve) => {
      const rv = document.getElementById('remoteScreenVideo');
      if (rv.videoWidth > 0) return resolve();
      rv.addEventListener('loadedmetadata', () => resolve(), { once: true });
      setTimeout(resolve, 600);
    });
    applyScreenVideoRotation();

    const rv = document.getElementById('remoteScreenVideo');
    const wrapper = document.getElementById('screenShareVideo');
    const wr = wrapper.getBoundingClientRect();
    const vr = rv.getBoundingClientRect();
    const deg90Auto = computeEffectiveScreenRotation('DuoSharer', rv);

    // Test angle=270 selects +90deg
    screenShareMetaByUser.set('DuoSharer', {
      orientation: 'landscape',
      angle: 270,
      isIOS: true,
      isMobile: true,
      vw: 951,
      vh: 669,
      trackW: 669,
      trackH: 951,
    });
    applyScreenVideoRotation();
    const deg270Auto = computeEffectiveScreenRotation('DuoSharer', rv);

    // Check top-right button overlap on Desktop (stop/rotate/pip/full)
    const btnIds = ['#screenStopViewBtn', '#screenRotateBtn', '#screenPipBtn', '#screenFullscreenBtn'];
    const rects = btnIds.map((s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { s, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width) };
    });
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) overlaps++;
      }
    }

    // Manual 1-tap rotate cycles: 90 -> 180 -> 270 -> 0 -> 90
    const rotBtn = document.getElementById('screenRotateBtn');
    const cycle = [];
    for (let i = 0; i < 4; i++) {
      rotBtn.click();
      cycle.push(computeEffectiveScreenRotation('DuoSharer', rv));
    }

    return {
      videoW: rv.videoWidth,
      videoH: rv.videoHeight,
      deg90Auto,
      deg270Auto,
      wrapperW: Math.round(wr.width),
      wrapperH: Math.round(wr.height),
      visualW: Math.round(vr.width),
      visualH: Math.round(vr.height),
      overlaps,
      allVisible: rects.every((r) => r.w > 30),
      cycle,
    };
  });

  assert(
    autoRotRes.deg90Auto === 270 && autoRotRes.deg270Auto === 90,
    `Auto-rotation detects iPhone Duo landscape-in-portrait buffer (angle 90→270°, angle 270→90°) (${JSON.stringify({ deg90Auto: autoRotRes.deg90Auto, deg270Auto: autoRotRes.deg270Auto })})`
  );
  assert(
    autoRotRes.visualW > autoRotRes.visualH && Math.abs(autoRotRes.visualW - autoRotRes.wrapperW) <= 4 && Math.abs(autoRotRes.visualH - autoRotRes.wrapperH) <= 4,
    `Rotated video fills full wrapper landscape bounding box (swapped width×height) (${JSON.stringify({ wrapperW: autoRotRes.wrapperW, wrapperH: autoRotRes.wrapperH, visualW: autoRotRes.visualW, visualH: autoRotRes.visualH })})`
  );
  assert(
    autoRotRes.allVisible && autoRotRes.overlaps === 0 && JSON.stringify(autoRotRes.cycle) === JSON.stringify([180, 270, 0, 90]),
    `Desktop 4 overlay buttons (stop/rotate/pip/full) zero overlap & manual rotate cycles 180→270→0→90 (${JSON.stringify({ allVisible: autoRotRes.allVisible, overlaps: autoRotRes.overlaps, cycle: autoRotRes.cycle })})`
  );

  // 3. Real Socket.IO Server Relay Test (screen-share-status + screen-share-orientation + late joiner room-users)
  console.log('\n▶ 3. Server Socket.IO Orientation Relay & Late Joiner Sync');
  const connectUser = (name) => new Promise((resolve, reject) => {
    const s = io(SOCKET_URL, { rejectUnauthorized: false, transports: ['websocket'], reconnection: false, timeout: 8000, auth: { skipMailProvision: true } });
    const t = setTimeout(() => reject(new Error(`login timeout for ${name}`)), 8000);
    s.once('channel-list', () => { clearTimeout(t); resolve(s); });
    s.once('connect', () => s.emit('login', name));
    s.once('connect_error', (e) => { clearTimeout(t); reject(e); });
  });

  const sSharer = await connectUser('OriSharer');
  const sPeer = await connectUser('OriPeer');
  const sLate = await connectUser('OriLate');
  const chName = 'OriTest-' + Date.now();
  try {
    const chId = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('create-channel timeout')), 5000);
      sSharer.once('channel-created', (c) => { clearTimeout(t); resolve(c.id); });
      sSharer.emit('create-channel', { name: chName });
    });

    const j1 = new Promise((r) => sSharer.once('room-users', r));
    const j2 = new Promise((r) => sPeer.once('room-users', r));
    sSharer.emit('join-channel', { channelId: chId });
    sPeer.emit('join-channel', { channelId: chId });
    await Promise.all([j1, j2]);

    const peerStatusP = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('screen-share-status timeout')), 4000);
      sPeer.once('screen-share-status', (d) => { clearTimeout(t); resolve(d); });
    });
    sSharer.emit('screen-share-status', {
      user: 'OriSharer',
      sharing: true,
      surface: 'monitor',
      orientationMeta: { orientation: 'landscape', angle: 90, isIOS: true, isMobile: true, vw: 951, vh: 669, trackW: 669, trackH: 951 },
    });
    const peerStatus = await peerStatusP;

    const peerUpdateP = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('screen-share-orientation timeout')), 4000);
      sPeer.once('screen-share-orientation', (d) => { clearTimeout(t); resolve(d); });
    });
    sSharer.emit('screen-share-orientation', {
      orientationMeta: { orientation: 'landscape', angle: 270, isIOS: true, isMobile: true, vw: 951, vh: 669, trackW: 669, trackH: 951 },
    });
    const peerUpdate = await peerUpdateP;

    const lateRoomUsersP = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('late room-users timeout')), 4000);
      sLate.once('room-users', (u) => { clearTimeout(t); resolve(u); });
    });
    sLate.emit('join-channel', { channelId: chId });
    const lateUsers = await lateRoomUsersP;
    const sharerEntry = lateUsers.find((u) => u.name === 'OriSharer');

    assert(
      peerStatus.sharing === true && peerStatus.orientationMeta?.orientation === 'landscape' && peerStatus.orientationMeta?.angle === 90 && peerStatus.orientationMeta?.isIOS === true,
      `Peer receives sanitized orientationMeta in screen-share-status (${JSON.stringify(peerStatus)})`
    );
    assert(
      peerUpdate.user === 'OriSharer' && peerUpdate.orientationMeta?.angle === 270,
      `Peer receives live screen-share-orientation update mid-share (${JSON.stringify(peerUpdate)})`
    );
    assert(
      Boolean(sharerEntry && sharerEntry.screenSharing === true && sharerEntry.screenOrientationMeta?.angle === 270),
      `Late joiner receives active sharer screenOrientationMeta in room-users (${JSON.stringify(sharerEntry)})`
    );

    // Cleanup channel
    sSharer.emit('leave-channel');
    sPeer.emit('leave-channel');
    sLate.emit('leave-channel');
    sSharer.emit('delete-channel', chId);
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    sSharer.disconnect();
    sPeer.disconnect();
    sLate.disconnect();
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`SCREEN ORIENTATION v3.12.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
const EXPECTED_VER = process.env.MR_EXPECTED_VERSION || 'v3.14.0';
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
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.setViewport({ width: 1280, height: 800, isMobile: false, hasTouch: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  console.log('\n▶ 1. Real WebRTC SDP Bitrate Boost (m=video only, m=audio untouched) + Codec Preference + Sender Params');
  const rtcRes = await page.evaluate(async () => {
    localStorage.removeItem('mr_screen_share_preset_v1');
    const c = document.createElement('canvas');
    c.width = 1920;
    c.height = 1080;
    const g = c.getContext('2d');
    g.fillStyle = '#1e293b';
    g.fillRect(0, 0, c.width, c.height);
    const stream = c.captureStream(60);
    const vt = stream.getVideoTracks()[0];

    const pc = new RTCPeerConnection();
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTrack(vt, stream);

    preferHardwareVideoCodecs(pc);
    const okUltra = await applyVideoSenderEncodingParams(pc, SCREEN_SHARE_PRESETS.ultra);
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    const pUltra = sender.getParameters();

    const rawOffer = await pc.createOffer();
    const boosted20M = boostVideoSdpBitrate(rawOffer.sdp, 20000);
    // Re-boosting to 8000 must replace cleanly without duplicating b=AS or x-google-*
    const reboosted8M = boostVideoSdpBitrate(boosted20M, 8000);

    let setLocalOk = false;
    try {
      await pc.setLocalDescription({ type: rawOffer.type, sdp: boosted20M });
      setLocalOk = true;
    } catch (e) {
      setLocalOk = false;
    }

    const splitSections = (sdp) => {
      const parts = sdp.split(/(?=m=)/);
      return {
        audio: parts.find((p) => p.startsWith('m=audio')) || '',
        video: parts.find((p) => p.startsWith('m=video')) || '',
      };
    };
    const sec20 = splitSections(boosted20M);
    const sec8 = splitSections(reboosted8M);

    // Check gaming preset switch
    await applyVideoSenderEncodingParams(pc, SCREEN_SHARE_PRESETS.gaming);
    const pGaming = sender.getParameters();

    pc.close();
    vt.stop();

    return {
      ver: document.getElementById('appVersionTag')?.textContent?.trim(),
      presetKeys: Object.keys(SCREEN_SHARE_PRESETS),
      okUltra,
      ultraMaxBitrate: pUltra.encodings?.[0]?.maxBitrate,
      ultraMaxFps: pUltra.encodings?.[0]?.maxFramerate,
      ultraScaleDown: pUltra.encodings?.[0]?.scaleResolutionDownBy,
      ultraDegrad: pUltra.degradationPreference,
      gamingMaxBitrate: pGaming.encodings?.[0]?.maxBitrate,
      gamingDegrad: pGaming.degradationPreference,
      setLocalOk,
      videoHasAS20: sec20.video.includes('b=AS:20000'),
      videoHasTIAS20: sec20.video.includes('b=TIAS:20000000'),
      videoHasStart17: sec20.video.includes('x-google-start-bitrate=17000'),
      videoHasMax20: sec20.video.includes('x-google-max-bitrate=20000'),
      audioClean: !sec20.audio.includes('x-google-start-bitrate') && !sec20.audio.includes('b=AS:20000'),
      reboostSingleAS: (sec8.video.match(/b=AS:/g) || []).length === 1 && sec8.video.includes('b=AS:8000'),
      reboostNoDupMax: !sec8.video.includes('x-google-max-bitrate=20000') && sec8.video.includes('x-google-max-bitrate=8000'),
    };
  });

  assert(rtcRes.ver === EXPECTED_VER, `Version tag is ${EXPECTED_VER} (got ${rtcRes.ver})`);
  assert(JSON.stringify(rtcRes.presetKeys) === JSON.stringify(['smooth', 'balanced', 'gaming', 'ultra']), `4 RemoteDesk-style quality presets registered (${JSON.stringify(rtcRes.presetKeys)})`);
  assert(
    rtcRes.okUltra && rtcRes.ultraMaxBitrate === 20000000 && rtcRes.ultraMaxFps === 60 && rtcRes.ultraScaleDown === 1 && rtcRes.ultraDegrad === 'maintain-resolution',
    `Ultra preset locks 20Mbps / 60fps / scaleResolutionDownBy=1 / maintain-resolution (${JSON.stringify(rtcRes)})`
  );
  assert(
    rtcRes.gamingMaxBitrate === 14000000 && rtcRes.gamingDegrad === 'maintain-framerate',
    `Gaming preset locks 14Mbps / maintain-framerate (${JSON.stringify({ gamingMaxBitrate: rtcRes.gamingMaxBitrate, gamingDegrad: rtcRes.gamingDegrad })})`
  );
  assert(
    rtcRes.setLocalOk && rtcRes.videoHasAS20 && rtcRes.videoHasTIAS20 && rtcRes.videoHasStart17 && rtcRes.videoHasMax20 && rtcRes.audioClean,
    `SDP bitrate boost injects b=AS/b=TIAS/x-google-*-bitrate strictly into m=video (m=audio untouched) & passes setLocalDescription (${JSON.stringify(rtcRes)})`
  );
  assert(
    rtcRes.reboostSingleAS && rtcRes.reboostNoDupMax,
    `Re-boosting SDP on preset switch replaces old bandwidth/fmtp cleanly without duplication`
  );

  console.log('\n▶ 2. Quality Popover Hot-Switch, Persistence, Live Stats HUD & Zero Button Overlap');
  const uiRes = await page.evaluate(async () => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'QualTester';
    currentChannel = { id: 'q1', name: '高画质测试', owner: 'QualTester', users: ['QualTester'] };
    channelList.splice(0, channelList.length, currentChannel);

    const c = document.createElement('canvas');
    c.width = 1920;
    c.height = 1080;
    const g = c.getContext('2d');
    g.fillStyle = '#0f172a';
    g.fillRect(0, 0, c.width, c.height);
    const s = c.captureStream(60);

    screenSharing = true;
    screenStream = s;
    screenStreams.set(userName, s);
    switchScreenView(userName);

    await new Promise((resolve) => {
      const rv = document.getElementById('remoteScreenVideo');
      if (rv.videoWidth > 0) return resolve();
      rv.addEventListener('loadedmetadata', () => resolve(), { once: true });
      setTimeout(resolve, 600);
    });
    await sampleScreenQualityStatsOnce();

    const qBtn = document.getElementById('screenQualityBtn');
    const statsEl = document.getElementById('screenQualityStats');
    const labelRect = document.querySelector('.screen-share-label').getBoundingClientRect();
    const stopRect = document.getElementById('screenStopViewBtn').getBoundingClientRect();

    const initialBtnText = qBtn.textContent.trim();
    const initialStats = statsEl.textContent.trim();
    const btnVisible = !qBtn.classList.contains('hidden');

    // Open popover and select "ultra"
    qBtn.click();
    await new Promise((r) => setTimeout(r, 80));
    const pop = document.getElementById('screenQualityPopover');
    const popVisible = Boolean(pop && !pop.classList.contains('hidden'));
    const optCount = pop ? pop.querySelectorAll('.screen-quality-opt').length : 0;

    pop.querySelector('.screen-quality-opt[data-preset="ultra"]').click();
    await new Promise((r) => setTimeout(r, 120));
    const afterBtnText = qBtn.textContent.trim();
    const savedPreset = localStorage.getItem('mr_screen_share_preset_v1');
    const trackHint = s.getVideoTracks()[0].contentHint;
    const toastText = document.getElementById('__chatToast')?.textContent || '';

    // Switch to gaming -> contentHint becomes motion
    qBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    pop.querySelector('.screen-quality-opt[data-preset="gaming"]').click();
    await new Promise((r) => setTimeout(r, 100));
    const gamingHint = s.getVideoTracks()[0].contentHint;

    await stopScreenShare();
    const hiddenAfterStop = qBtn.classList.contains('hidden');

    return {
      btnVisible,
      initialBtnText,
      initialStats,
      popVisible,
      optCount,
      afterBtnText,
      savedPreset,
      trackHint,
      gamingHint,
      toastText,
      hiddenAfterStop,
      noOverlapWithTopRight: labelRect.right < stopRect.left,
    };
  });

  assert(
    uiRes.btnVisible && uiRes.initialBtnText === '1080p60' && uiRes.popVisible && uiRes.optCount === 4,
    `Screen quality button visible (1080p60) and popover displays 4 presets (${JSON.stringify(uiRes)})`
  );
  assert(
    uiRes.afterBtnText === '原画4K60' && uiRes.savedPreset === 'ultra' && uiRes.trackHint === 'detail' && uiRes.gamingHint === 'motion' && uiRes.toastText.includes('原画超清'),
    `Live hot-switch updates preset label, localStorage, track contentHint & toast (${JSON.stringify(uiRes)})`
  );
  assert(
    uiRes.initialStats.includes('1920×1080') && uiRes.noOverlapWithTopRight && uiRes.hiddenAfterStop,
    `Live stats HUD shows 1920×1080, zero overlap with top-right buttons, and hides cleanly on stop (${JSON.stringify(uiRes)})`
  );

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`SCREEN QUALITY v3.14.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

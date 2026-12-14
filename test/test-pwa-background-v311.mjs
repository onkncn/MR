import { createRequire } from 'module';
import fs from 'fs';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
const EXPECTED_VER = process.env.MR_EXPECTED_VERSION || 'v3.11.1';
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
  // 0. Manifest & SW assets served cleanly
  const mResp = await fetch(URL + 'manifest.webmanifest');
  const manifest = await mResp.json();
  const swResp = await fetch(URL + 'sw.js');
  assert(mResp.status === 200 && manifest.display === 'standalone' && manifest.theme_color === '#1c1d20', `PWA manifest.webmanifest valid (${JSON.stringify({ display: manifest.display, theme: manifest.theme_color })})`);
  assert(swResp.status === 200, `PWA sw.js served cleanly (status=${swResp.status})`);

  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  console.log('\n▶ 1. Mobile PWA (390×844): Silent Keep-Alive, MediaSession, WakeLock, Background Native Audio/Mic Handoff & Screen Auto-Resume');
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, isLandscape: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  const res = await page.evaluate(async () => {
    const ver = document.getElementById('appVersionTag')?.textContent?.trim();
    const hasManifestLink = Boolean(document.querySelector('link[rel="manifest"]'));
    const hasAutoPipAttr = document.getElementById('remoteScreenVideo')?.hasAttribute('autopictureinpicture');

    // Mock WakeLock
    let wakeRequests = 0;
    let wakeReleases = 0;
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async () => {
          wakeRequests++;
          return {
            addEventListener: () => {},
            release: async () => { wakeReleases++; },
          };
        },
      },
    });

    // Setup active channel + remote audio stream + local RNNoise mic stream
    document.getElementById('lobby').classList.add('hidden');
    document.getElementById('room').classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'bg-ch', name: '后台保活频道', owner: 'MeUser', users: ['MeUser', 'Alice'] };
    localStream = new MediaStream();

    const pctx = ensureRemotePlaybackContext();
    if (pctx.state === 'suspended') await pctx.resume().catch(() => {});

    // Create remote audio peer
    const remDest = pctx.createMediaStreamDestination();
    const remOsc = pctx.createOscillator();
    remOsc.connect(remDest);
    remOsc.start();
    const remAudio = new Audio();
    remAudio.srcObject = remDest.stream;
    remoteAudioByUser.set('Alice', remAudio);
    remoteAudioElements.add(remAudio);
    attachRemoteUserAudioGraph('Alice', remDest.stream);

    // Create local mic + RNNoise chain
    const srcDest = pctx.createMediaStreamDestination();
    const micOsc = pctx.createOscillator();
    micOsc.connect(srcDest);
    micOsc.start();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [],
        getUserMedia: async () => srcDest.stream,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    denoiseMode = 'ai';
    await toggleAudio();
    await new Promise((r) => setTimeout(r, 150));

    // Mock screen video watching + play spy
    const v = document.getElementById('remoteScreenVideo');
    v.srcObject = new MediaStream();
    viewingScreenOf = 'Alice';
    let videoPlayCalls = 0;
    Object.defineProperty(v, 'paused', { configurable: true, get: () => true });
    v.play = async () => { videoPlayCalls++; };

    // Start background keepalive (same hook called on joinChannel)
    startBackgroundKeepAlive(currentChannel.name);
    syncAllRemoteAudioOutput();
    await new Promise((r) => setTimeout(r, 80));

    const fgState = {
      keepAliveExists: Boolean(document.getElementById('bgAudioKeepAlive')),
      keepAliveWav: document.getElementById('bgAudioKeepAlive')?.src?.startsWith('data:audio/wav;base64,'),
      keepAliveLoopUnmuted: Boolean(bgKeepAliveAudioEl && bgKeepAliveAudioEl.loop && !bgKeepAliveAudioEl.muted),
      mediaSessionTitle: navigator.mediaSession?.metadata?.title || '',
      mediaSessionState: navigator.mediaSession?.playbackState || '',
      wakeRequests,
      fgMasterGain: Number(masterSpeakerGainNode?.gain.value.toFixed(2)),
      fgRemAudioMuted: remAudio.muted,
    };

    // Simulate entering background (hidden)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 80));

    const bgState = {
      bgMasterGain: Number(masterSpeakerGainNode?.gain.value.toFixed(2)),
      bgRemAudioMuted: remAudio.muted,
      bgMicBypassedToNative,
      localTrackIsRaw: localStream.getAudioTracks()[0] === audioTrack,
    };

    // Simulate returning to foreground (visible)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 120));

    const fgRestored = {
      restoredMasterGain: Number(masterSpeakerGainNode?.gain.value.toFixed(2)),
      restoredRemAudioMuted: remAudio.muted,
      bgMicBypassedToNative,
      videoAutoResumed: videoPlayCalls > 0,
    };

    // Stop keepalive on leave
    stopBackgroundKeepAlive();
    const afterLeave = {
      keepAliveActive: bgKeepAliveActive,
      mediaSessionState: navigator.mediaSession?.playbackState || '',
      wakeReleases,
    };

    destroyMicProcessingNodes();
    return { ver, hasManifestLink, hasAutoPipAttr, fgState, bgState, fgRestored, afterLeave };
  });

  assert(res.ver === EXPECTED_VER && res.hasManifestLink && res.hasAutoPipAttr, `PWA manifest link, v3.11.0 tag & autopictureinpicture attribute present (${JSON.stringify({ ver: res.ver, hasManifestLink: res.hasManifestLink, hasAutoPipAttr: res.hasAutoPipAttr })})`);
  assert(res.fgState.keepAliveExists && res.fgState.keepAliveWav && res.fgState.keepAliveLoopUnmuted, `Silent WAV keep-alive audio element active & unmuted (${JSON.stringify(res.fgState)})`);
  assert(res.fgState.mediaSessionTitle === '后台保活频道' && res.fgState.mediaSessionState === 'playing' && res.fgState.wakeRequests >= 1, `MediaSession & WakeLock active on join (${JSON.stringify(res.fgState)})`);
  assert(res.fgState.fgMasterGain === 1 && res.fgState.fgRemAudioMuted === true, `Foreground uses Web Audio GainNode bus with muted backing <audio> (${JSON.stringify(res.fgState)})`);
  assert(res.bgState.bgMasterGain === 0 && res.bgState.bgRemAudioMuted === false && res.bgState.bgMicBypassedToNative === true && res.bgState.localTrackIsRaw === true, `Background hands off remote audio to unmuted native <audio> & mic to native WebRTC track (${JSON.stringify(res.bgState)})`);
  assert(res.fgRestored.restoredMasterGain === 1 && res.fgRestored.restoredRemAudioMuted === true && res.fgRestored.bgMicBypassedToNative === false && res.fgRestored.videoAutoResumed === true, `Return to foreground restores Web Audio mixer, RNNoise track & auto-resumes paused screen video (${JSON.stringify(res.fgRestored)})`);
  assert(!res.afterLeave.keepAliveActive && res.afterLeave.mediaSessionState === 'none' && res.afterLeave.wakeReleases >= 1, `Leave channel cleanly stops keepalive, clears MediaSession & releases WakeLock (${JSON.stringify(res.afterLeave)})`);

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`PWA BACKGROUND v3.11.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

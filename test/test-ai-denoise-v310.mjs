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
  // 0. Direct HTTP check on /vendor/rnnoise.wasm & /rnnoise-worklet.js + CSP
  const wasmResp = await fetch(URL + 'vendor/rnnoise.wasm');
  const wasmBuf = new Uint8Array(await wasmResp.arrayBuffer());
  const cspHeader = wasmResp.headers.get('content-security-policy') || '';
  assert(
    wasmResp.status === 200 && wasmBuf.length > 50000 && wasmBuf[0] === 0x00 && wasmBuf[1] === 0x61 && wasmBuf[2] === 0x73 && wasmBuf[3] === 0x6d,
    `Local rnnoise.wasm served cleanly (${wasmBuf.length} bytes, valid WASM magic)`
  );
  assert(cspHeader.includes('wasm-unsafe-eval') && cspHeader.includes('worker-src'), `CSP allows wasm-unsafe-eval & worker-src (${cspHeader})`);

  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Desktop (1280×900): Real RNNoise AudioWorklet + Real Noise Stream + 3-mode zero-drop switching + Telemetry
  console.log('\n▶ 1. Desktop (1280×900): Real RNNoise AudioWorklet Engine, Telemetry & Zero-Drop 3-Mode Switching');
  await page.setViewport({ width: 1280, height: 900, isMobile: false, hasTouch: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  const deskRes = await page.evaluate(async () => {
    localStorage.removeItem('mr_denoise_settings_v1');
    denoiseMode = 'ai';
    denoiseStrength = 'balanced';
    denoiseEnabled = true;
    updateDenoiseButton();

    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'ai-dn', name: 'DenoiseLab', owner: 'MeUser', users: ['MeUser'] };
    localStream = new MediaStream();
    updateParticipantsDisplay();

    // Synthesize a continuous broadband noise + tone mic stream inside a helper AudioContext
    const srcCtx = new AudioContext({ sampleRate: 48000 });
    await srcCtx.resume();
    const noiseBuf = srcCtx.createBuffer(1, 48000 * 2, 48000);
    const ch = noiseBuf.getChannelData(0);
    for (let i = 0; i < ch.length; i++) {
      ch[i] = (Math.random() * 2 - 1) * 0.08;
    }
    const noiseSrc = srcCtx.createBufferSource();
    noiseSrc.buffer = noiseBuf;
    noiseSrc.loop = true;
    const srcDest = srcCtx.createMediaStreamDestination();
    noiseSrc.connect(srcDest);
    noiseSrc.start();

    let gumCallCount = 0;
    const appliedConstraints = [];
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [],
        getUserMedia: async (constraints) => {
          gumCallCount++;
          const track = srcDest.stream.getAudioTracks()[0];
          track.applyConstraints = async (c) => { appliedConstraints.push(c); };
          return srcDest.stream;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    const ver = document.getElementById('appVersionTag')?.textContent?.trim();

    // Open mic -> initializes real RNNoise AudioWorkletNode with rnnoise.wasm!
    await toggleAudio();
    // Wait ~350ms so real AudioWorklet frames run and emit ready + telemetry
    await new Promise((r) => setTimeout(r, 380));

    const afterOpen = {
      gumCallCount,
      hasWorklet: Boolean(rnnoiseWorkletNode),
      engineReady: rnnoiseEngineReady,
      hpFreqAi: micHighpassNode ? Math.round(micHighpassNode.frequency.value) : 0,
      hasLimiter: Boolean(micLimiterNode),
      telemetry: { ...rnnoiseTelemetry },
      btnAiClass: document.getElementById('toggleDenoiseBtn').classList.contains('denoise-ai'),
      moreTextAi: document.getElementById('moreMenuDenoiseStatus')?.textContent,
    };

    // Open #denoisePopover via button click
    document.getElementById('toggleDenoiseBtn').click();
    await new Promise((r) => setTimeout(r, 80));
    const pop = document.getElementById('denoisePopover');
    const popRect = pop.getBoundingClientRect();
    const popInitial = {
      visible: !pop.classList.contains('hidden'),
      inViewport: popRect.left >= 0 && popRect.right <= 1280 && popRect.top >= 0 && popRect.bottom <= 900,
      badgeText: pop.querySelector('.denoise-engine-badge')?.textContent,
      meterVisible: !pop.querySelector('.denoise-meter-box')?.classList.contains('hidden'),
    };

    // Switch strength to 'strong' -> zero extra getUserMedia calls
    pop.querySelector('.denoise-strength-btn[data-strength="strong"]').click();
    await new Promise((r) => setTimeout(r, 60));
    const savedStrong = JSON.parse(localStorage.getItem('mr_denoise_settings_v1') || '{}');

    // Switch mode to 'standard' -> highpass stays 85Hz, browser NS enabled via applyConstraints, zero getUserMedia!
    pop.querySelector('.denoise-mode-card[data-mode="standard"]').click();
    await new Promise((r) => setTimeout(r, 60));
    const afterStandard = {
      mode: denoiseMode,
      hpFreq: Math.round(micHighpassNode.frequency.value),
      moreText: document.getElementById('moreMenuDenoiseStatus')?.textContent,
      lastConstraint: appliedConstraints[appliedConstraints.length - 1],
      strengthHidden: pop.querySelector('.denoise-strength-row')?.classList.contains('hidden'),
      gumCallCount,
    };

    // Switch mode to 'off' -> highpass relaxes to 20Hz, browser NS false, denoiseEnabled=false, zero getUserMedia!
    pop.querySelector('.denoise-mode-card[data-mode="off"]').click();
    await new Promise((r) => setTimeout(r, 60));
    const afterOff = {
      mode: denoiseMode,
      enabled: denoiseEnabled,
      hpFreq: Math.round(micHighpassNode.frequency.value),
      btnActive: document.getElementById('toggleDenoiseBtn').classList.contains('active'),
      moreText: document.getElementById('moreMenuDenoiseStatus')?.textContent,
      lastConstraint: appliedConstraints[appliedConstraints.length - 1],
      gumCallCount,
    };

    // Switch back to 'ai' -> highpass 85Hz, browser NS false, zero getUserMedia!
    pop.querySelector('.denoise-mode-card[data-mode="ai"]').click();
    await new Promise((r) => setTimeout(r, 60));
    const afterBackAi = {
      mode: denoiseMode,
      hpFreq: Math.round(micHighpassNode.frequency.value),
      lastConstraint: appliedConstraints[appliedConstraints.length - 1],
      gumCallCount,
    };

    // Mutual exclusion: opening audioDevicePopover closes denoisePopover
    await openAudioDevicePopover('mic');
    const closedByDevicePop = pop.classList.contains('hidden');
    closeAudioDevicePopover();

    // Cleanup frees RNNoise WASM node cleanly
    destroyMicProcessingNodes();
    const cleaned = !rnnoiseWorkletNode && !rnnoiseEngineReady && !micHighpassNode;
    try { noiseSrc.stop(); await srcCtx.close(); } catch (_) {}

    return { ver, afterOpen, popInitial, savedStrong, afterStandard, afterOff, afterBackAi, closedByDevicePop, cleaned };
  });

  assert(deskRes.ver === EXPECTED_VER, `Version tag is ${EXPECTED_VER} (got ${deskRes.ver})`);
  assert(deskRes.afterOpen.hasWorklet && deskRes.afterOpen.engineReady && deskRes.afterOpen.hpFreqAi === 85 && deskRes.afterOpen.hasLimiter, `Real RNNoise AudioWorklet + 85Hz highpass + limiter initialized (${JSON.stringify(deskRes.afterOpen)})`);
  assert(deskRes.afterOpen.btnAiClass && deskRes.afterOpen.moreTextAi === 'AI', `AI mode styles button & sets moreMenu status to 'AI' (${JSON.stringify(deskRes.afterOpen)})`);
  assert(deskRes.popInitial.visible && deskRes.popInitial.inViewport && deskRes.popInitial.badgeText === 'RNNoise 运行中' && deskRes.popInitial.meterVisible, `#denoisePopover renders live 'RNNoise 运行中' badge & VAD meter (${JSON.stringify(deskRes.popInitial)})`);
  assert(deskRes.savedStrong.mode === 'ai' && deskRes.savedStrong.strength === 'strong', `Strong AI profile persists to localStorage (${JSON.stringify(deskRes.savedStrong)})`);
  assert(deskRes.afterStandard.mode === 'standard' && deskRes.afterStandard.hpFreq === 85 && deskRes.afterStandard.moreText === '标准' && deskRes.afterStandard.lastConstraint?.noiseSuppression === true && deskRes.afterStandard.strengthHidden && deskRes.afterStandard.gumCallCount === 1, `Switching to Standard enables browser NS + 85Hz highpass with ZERO extra getUserMedia (${JSON.stringify(deskRes.afterStandard)})`);
  assert(deskRes.afterOff.mode === 'off' && !deskRes.afterOff.enabled && deskRes.afterOff.hpFreq === 20 && !deskRes.afterOff.btnActive && deskRes.afterOff.moreText === '关' && deskRes.afterOff.lastConstraint?.noiseSuppression === false && deskRes.afterOff.gumCallCount === 1, `Switching to Off bypasses highpass (20Hz) & disables NS with ZERO extra getUserMedia (${JSON.stringify(deskRes.afterOff)})`);
  assert(deskRes.afterBackAi.mode === 'ai' && deskRes.afterBackAi.hpFreq === 85 && deskRes.afterBackAi.lastConstraint?.noiseSuppression === false && deskRes.afterBackAi.gumCallCount === 1, `Switching back to AI re-engages 85Hz + RNNoise with ZERO extra getUserMedia (${JSON.stringify(deskRes.afterBackAi)})`);
  assert(deskRes.closedByDevicePop && deskRes.cleaned, `Mutual exclusion with device popover & WASM destroy cleanup OK (${JSON.stringify({ closedByDevicePop: deskRes.closedByDevicePop, cleaned: deskRes.cleaned })})`);

  // 2. iPhone Duo Portrait (669×867): More Menu -> AI降噪 opens #denoisePopover inside viewport
  console.log('\n▶ 2. iPhone Duo Portrait (669×867): More Menu -> AI 降噪 Popover');
  await page.setViewport({ width: 669, height: 867, isMobile: true, hasTouch: true, isLandscape: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await page.evaluate(() => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'duo-dn', name: 'DuoDenoise', owner: 'MeUser', users: ['MeUser'] };
    updateParticipantsDisplay();
  });
  await new Promise((r) => setTimeout(r, 150));
  await page.click('#moreMenuBtn');
  await new Promise((r) => setTimeout(r, 120));
  await page.click('#moreMenu .more-menu-item[data-target="toggleDenoiseBtn"]');
  await new Promise((r) => setTimeout(r, 150));

  const duoRes = await page.evaluate(() => {
    const pop = document.getElementById('denoisePopover');
    const r = pop.getBoundingClientRect();
    return {
      visible: Boolean(pop && !pop.classList.contains('hidden')),
      inViewport: r.left >= 0 && r.right <= 669 && r.top >= 0 && r.bottom <= 867,
      modeCards: pop.querySelectorAll('.denoise-mode-card').length,
    };
  });
  assert(duoRes.visible && duoRes.inViewport && duoRes.modeCards === 3, `Duo Portrait More Menu opens 3-mode #denoisePopover cleanly in viewport (${JSON.stringify(duoRes)})`);

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`AI DENOISE v3.10.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

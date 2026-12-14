import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
const EXPECTED_VER = process.env.MR_EXPECTED_VERSION || 'v3.10.2';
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

  // 1. Desktop (1280×900): Mic & Speaker selection, live hot-switch, setSinkId, persistence, hot-unplug fallback
  console.log('\n▶ 1. Desktop (1280×900): Mic & Speaker Device Selection, Live Switch, setSinkId & Hot-Unplug');
  await page.setViewport({ width: 1280, height: 900, isMobile: false, hasTouch: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  const deskRes = await page.evaluate(async () => {
    localStorage.removeItem('mr_audio_devices_v1');
    selectedMicDeviceId = '';
    selectedSpeakerDeviceId = '';
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'dev-ch', name: 'DeviceRoom', owner: 'MeUser', users: ['MeUser', 'Alice'] };
    localStream = new MediaStream();
    updateParticipantsDisplay();

    // Setup synthetic remote audio + remotePlaybackCtx + spy setSinkId
    const pctx = ensureRemotePlaybackContext();
    const sinkCalls = { ctx: [], audio: [], video: [] };
    pctx.setSinkId = async (id) => { sinkCalls.ctx.push(id); };
    const remAudio = new Audio();
    remAudio.setSinkId = async (id) => { sinkCalls.audio.push(id); };
    remoteAudioElements.add(remAudio);
    const remVideo = document.getElementById('remoteScreenVideo');
    remVideo.setSinkId = async (id) => { sinkCalls.video.push(id); };

    // Mock enumerateDevices + getUserMedia + devicechange
    let mockDevices = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default Mic' },
      { kind: 'audioinput', deviceId: 'usb-mic-1', label: 'Shure MV7 USB' },
      { kind: 'audioinput', deviceId: 'bt-mic-2', label: 'AirPods Pro Mic' },
      { kind: 'audiooutput', deviceId: 'default', label: 'Default Speaker' },
      { kind: 'audiooutput', deviceId: 'desk-spk-1', label: 'Studio Monitors' },
      { kind: 'audiooutput', deviceId: 'bt-spk-2', label: 'AirPods Pro Output' },
    ];
    const gumConstraintsLog = [];
    const deviceChangeListeners = [];
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => mockDevices.slice(),
        getUserMedia: async (constraints) => {
          gumConstraintsLog.push(constraints);
          const d = pctx.createMediaStreamDestination();
          const osc = pctx.createOscillator();
          osc.connect(d);
          osc.start();
          return d.stream;
        },
        addEventListener: (ev, fn) => { if (ev === 'devicechange') deviceChangeListeners.push(fn); },
        removeEventListener: () => {},
      },
    });
    // Also attach our devicechange handler for the freshly mocked mediaDevices
    navigator.mediaDevices.addEventListener('devicechange', async () => {
      const { inputs, outputs } = await enumerateAudioDevices();
      if (selectedMicDeviceId && !inputs.some((d) => d.deviceId === selectedMicDeviceId)) {
        await switchMicDevice('', { silent: true });
      }
      if (selectedSpeakerDeviceId && !outputs.some((d) => d.deviceId === selectedSpeakerDeviceId)) {
        await applySpeakerDevice('', { silent: true });
      }
    });

    const ver = document.getElementById('appVersionTag')?.textContent?.trim();

    const micBtnEl = document.getElementById('micDeviceTriggerBtn');
    const spkBtnEl = document.getElementById('speakerDeviceTriggerBtn');
    const iconOnlyButtonsOk = Boolean(
      micBtnEl && spkBtnEl &&
      micBtnEl.textContent.trim() === '' && spkBtnEl.textContent.trim() === '' &&
      micBtnEl.querySelector('svg') && spkBtnEl.querySelector('svg')
    );

    // Open mic device popover
    await openAudioDevicePopover('mic', document.getElementById('micControlWrapper'));
    const pop = document.getElementById('audioDevicePopover');
    const popRect = pop.getBoundingClientRect();
    const micItems = Array.from(pop.querySelectorAll('.audio-device-item')).map((el) => ({
      id: el.dataset.deviceId,
      name: el.querySelector('.audio-device-item-name')?.textContent,
    }));

    // 1) Pre-select usb-mic-1 before opening mic
    pop.querySelector('.audio-device-item[data-device-id="usb-mic-1"]').click();
    await new Promise((r) => setTimeout(r, 80));
    const preSaved = JSON.parse(localStorage.getItem('mr_audio_devices_v1') || '{}');
    const micTriggerCustom = document.getElementById('micDeviceTriggerBtn').classList.contains('has-custom');

    // 2) Open mic -> verify getUserMedia uses usb-mic-1
    await toggleAudio();
    const firstTrack = audioTrack;
    const firstGumDeviceId = gumConstraintsLog[0]?.audio?.deviceId?.ideal;

    // 3) Live hot-switch mic to bt-mic-2 while active
    pop.querySelector('.audio-device-item[data-device-id="bt-mic-2"]').click();
    await new Promise((r) => setTimeout(r, 120));
    const secondGumDeviceId = gumConstraintsLog[1]?.audio?.deviceId?.ideal;
    const oldTrackStopped = firstTrack && firstTrack.readyState === 'ended';
    const newTrackLive = audioTrack && audioTrack !== firstTrack && audioTrack.readyState === 'live';

    // 4) Switch popover to Speaker tab & select desk-spk-1
    pop.querySelector('.audio-device-tab[data-tab="speaker"]').click();
    await new Promise((r) => setTimeout(r, 80));
    const spkItems = Array.from(pop.querySelectorAll('.audio-device-item')).map((el) => ({
      id: el.dataset.deviceId,
      name: el.querySelector('.audio-device-item-name')?.textContent,
    }));
    pop.querySelector('.audio-device-item[data-device-id="desk-spk-1"]').click();
    await new Promise((r) => setTimeout(r, 100));
    const spkSaved = JSON.parse(localStorage.getItem('mr_audio_devices_v1') || '{}');
    const spkTriggerCustom = document.getElementById('speakerDeviceTriggerBtn').classList.contains('has-custom');

    // 5) Hot-unplug both bt-mic-2 and desk-spk-1 -> auto-fallback to system default ''
    mockDevices = [
      { kind: 'audioinput', deviceId: 'usb-mic-1', label: 'Shure MV7 USB' },
      { kind: 'audiooutput', deviceId: 'bt-spk-2', label: 'AirPods Pro Output' },
    ];
    for (const fn of deviceChangeListeners) await fn();
    await new Promise((r) => setTimeout(r, 100));
    const afterUnplug = {
      micId: selectedMicDeviceId,
      spkId: selectedSpeakerDeviceId,
      lastCtxSink: sinkCalls.ctx[sinkCalls.ctx.length - 1],
    };

    // 6) Simulate iOS Safari (no setSinkId) -> speaker tab displays friendly system routing note
    const origCtxSink = AudioContext.prototype.setSinkId;
    const origElSink = HTMLMediaElement.prototype.setSinkId;
    delete AudioContext.prototype.setSinkId;
    delete HTMLMediaElement.prototype.setSinkId;
    renderAudioDevicePopoverContent();
    const iosNoteText = pop.querySelector('.audio-device-note')?.textContent || '';
    if (origCtxSink) AudioContext.prototype.setSinkId = origCtxSink;
    if (origElSink) HTMLMediaElement.prototype.setSinkId = origElSink;
    closeAudioDevicePopover();

    return {
      ver,
      iconOnlyButtonsOk,
      popVisible: !pop.classList.contains('hidden'),
      popInViewport: popRect.left >= 0 && popRect.right <= 1280 && popRect.top >= 0 && popRect.bottom <= 900,
      micItems,
      preSaved,
      micTriggerCustom,
      firstGumDeviceId,
      secondGumDeviceId,
      oldTrackStopped,
      newTrackLive,
      spkItems,
      spkSaved,
      spkTriggerCustom,
      sinkCalls,
      afterUnplug,
      iosNoteText,
    };
  });

  assert(deskRes.ver === EXPECTED_VER, `Version tag is ${EXPECTED_VER} (got ${deskRes.ver})`);
  assert(deskRes.iconOnlyButtonsOk, `Mic & speaker device trigger buttons are pure icon-only (zero text overflow)`);
  assert(deskRes.popInViewport && deskRes.micItems.length === 3 && deskRes.micItems[0].id === '', `Mic picker opens inside viewport with 系统默认 + 2 real mics (${JSON.stringify(deskRes.micItems)})`);
  assert(deskRes.preSaved.micId === 'usb-mic-1' && deskRes.micTriggerCustom, `Pre-selecting mic persists usb-mic-1 & marks trigger custom`);
  assert(deskRes.firstGumDeviceId === 'usb-mic-1', `Opening mic passes selected deviceId ideal=usb-mic-1 (${deskRes.firstGumDeviceId})`);
  assert(deskRes.secondGumDeviceId === 'bt-mic-2' && deskRes.oldTrackStopped && deskRes.newTrackLive, `Live mic hot-switch stops old track & activates bt-mic-2 cleanly (${JSON.stringify({ secondGumDeviceId: deskRes.secondGumDeviceId, oldTrackStopped: deskRes.oldTrackStopped, newTrackLive: deskRes.newTrackLive })})`);
  assert(deskRes.spkItems.length === 3 && deskRes.spkSaved.speakerId === 'desk-spk-1' && deskRes.spkTriggerCustom, `Speaker tab lists 3 items, selects & persists desk-spk-1 (${JSON.stringify(deskRes.spkItems)})`);
  assert(deskRes.sinkCalls.ctx.includes('desk-spk-1') && deskRes.sinkCalls.audio.includes('desk-spk-1') && deskRes.sinkCalls.video.includes('desk-spk-1'), `Speaker selection applies setSinkId to AudioContext, remote <audio>, and screen <video> (${JSON.stringify(deskRes.sinkCalls)})`);
  assert(deskRes.afterUnplug.micId === '' && deskRes.afterUnplug.spkId === '' && deskRes.afterUnplug.lastCtxSink === '', `Hot-unplug auto-falls back both mic and speaker to system default (${JSON.stringify(deskRes.afterUnplug)})`);
  assert(deskRes.iosNoteText.includes('控制中心'), `Browsers without setSinkId show clear iOS/system routing hint (${deskRes.iosNoteText})`);

  // 2. iPhone Duo Portrait (669×867): More Menu -> 「音频设备」 opens picker cleanly in viewport
  console.log('\n▶ 2. iPhone Duo Portrait (669×867): More Menu -> 音频设备 Picker');
  await page.setViewport({ width: 669, height: 867, isMobile: true, hasTouch: true, isLandscape: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await page.evaluate(() => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'm-dev', name: 'DuoAudio', owner: 'MeUser', users: ['MeUser'] };
    updateParticipantsDisplay();
  });
  await new Promise((r) => setTimeout(r, 150));
  await page.click('#moreMenuBtn');
  await new Promise((r) => setTimeout(r, 120));
  await page.click('#moreMenu .more-menu-item[data-target="micDeviceTriggerBtn"]');
  await new Promise((r) => setTimeout(r, 200));

  const duoRes = await page.evaluate(() => {
    const pop = document.getElementById('audioDevicePopover');
    const r = pop.getBoundingClientRect();
    return {
      visible: Boolean(pop && !pop.classList.contains('hidden')),
      inViewport: r.left >= 0 && r.right <= 669 && r.top >= 0 && r.bottom <= 867,
      hasTwoTabs: pop.querySelectorAll('.audio-device-tab').length === 2,
    };
  });
  assert(duoRes.visible && duoRes.inViewport && duoRes.hasTwoTabs, `Duo Portrait More Menu opens 2-tab #audioDevicePopover cleanly in viewport (${JSON.stringify(duoRes)})`);

  // Click outside closes popover
  await page.mouse.click(50, 120);
  await new Promise((r) => setTimeout(r, 100));
  const closedOutside = await page.evaluate(() => document.getElementById('audioDevicePopover')?.classList.contains('hidden'));
  assert(closedOutside === true, `Clicking outside closes #audioDevicePopover`);

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`AUDIO DEVICES v3.9.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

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
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required'],
});

const pageErrors = [];

async function setupAudioChannel(page, w, h, isMobile = false) {
  await page.setViewport({ width: w, height: h, isMobile, hasTouch: isMobile, isLandscape: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await page.evaluate(() => {
    localStorage.removeItem('mr_user_volumes_v1');
    localStorage.removeItem('speakerVolumePct');
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'aud-test', name: 'AudioRoom', owner: 'MeUser', users: ['MeUser', 'Alice', 'Bob'] };
    channelList.splice(0, channelList.length, currentChannel);
    participants.clear();
    participants.set('Alice', { ip: '10.0.0.2' });
    participants.set('Bob', { ip: '10.0.0.3' });

    // Create real synthetic audio MediaStreams via Web Audio Oscillator -> MediaStreamDestination
    const ctx = ensureRemotePlaybackContext();
    const mkPeerAudio = (name) => {
      const dest = ctx.createMediaStreamDestination();
      const osc = ctx.createOscillator();
      osc.frequency.value = name === 'Alice' ? 440 : 660;
      osc.connect(dest);
      osc.start();
      const a = new Audio(); // Off-DOM, matching pc.ontrack!
      a.id = 'remote-audio-' + name;
      a.srcObject = dest.stream;
      remoteAudioByUser.set(name, a);
      remoteAudioElements.add(a);
      attachRemoteUserAudioGraph(name, dest.stream);
    };
    mkPeerAudio('Alice');
    mkPeerAudio('Bob');
    syncAllRemoteAudioOutput();
    updateChannelList();
    updateParticipantsDisplay();
    updateOnlineUserList();
  });
  await new Promise((r) => setTimeout(r, 200));
}

try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // =========================================================================
  // 1. Desktop (1280×900): Master Speaker Gain (0-200%) + Left-Sidebar Avatar Volume Popover
  // =========================================================================
  console.log('\n▶ 1. Desktop (1280×900): Master Speaker Bus & Left-Sidebar Avatar Popover (0%–300%)');
  await setupAudioChannel(page, 1280, 900, false);

  const deskInit = await page.evaluate(async () => {
    if (remotePlaybackCtx && remotePlaybackCtx.state === 'suspended') {
      await remotePlaybackCtx.resume().catch(() => {});
    }
    syncAllRemoteAudioOutput();
    const ver = document.getElementById('appVersionTag')?.textContent?.trim();
    const spkMax = document.getElementById('speakerVolume')?.max;
    const rightControls = document.querySelectorAll('#onlineUsersList .user-vol-control').length;
    const moreMembersEntry = document.querySelector('#moreMenu .more-menu-item[data-target="mobileMembersBtn"]');
    const clickableAvatars = Array.from(document.querySelectorAll('.channel-participant-item .channel-participant-avatar.vol-clickable'))
      .map((el) => el.closest('.channel-participant-item')?.dataset.user);
    return {
      ver,
      spkMax,
      ctxState: remotePlaybackCtx?.state,
      masterGain: Number(masterSpeakerGainNode?.gain.value.toFixed(2)),
      aliceGain: Number(remoteAudioNodesByUser.get('Alice')?.gainNode.gain.value.toFixed(2)),
      bobGain: Number(remoteAudioNodesByUser.get('Bob')?.gainNode.gain.value.toFixed(2)),
      aliceRawMuted: remoteAudioByUser.get('Alice')?.muted,
      rightControls,
      hasMoreMembersEntry: Boolean(moreMembersEntry),
      clickableAvatars,
    };
  });
  assert(deskInit.ver === (process.env.MR_EXPECTED_VERSION || 'v3.12.1'), `Version badge is v3.8.1 (got ${deskInit.ver})`);
  assert(deskInit.spkMax === '200', `Master speaker slider max upgraded to 200% (got ${deskInit.spkMax})`);
  assert(deskInit.ctxState === 'running' && deskInit.masterGain === 1 && deskInit.aliceGain === 1 && deskInit.bobGain === 1, `Web Audio mixer running with 1.0 gains (${JSON.stringify(deskInit)})`);
  assert(deskInit.aliceRawMuted === true, `Off-DOM <audio> stays muted when Web Audio ctx is running (zero double-voice echo)`);
  assert(deskInit.rightControls === 0 && !deskInit.hasMoreMembersEntry, `Right panel & more menu have ZERO per-user volume controls (${JSON.stringify(deskInit)})`);
  assert(deskInit.clickableAvatars.includes('Alice') && deskInit.clickableAvatars.includes('Bob') && !deskInit.clickableAvatars.includes('MeUser'), `Left sidebar clickable avatars rendered ONLY for remote peers (${JSON.stringify(deskInit.clickableAvatars)})`);

  // Test master speaker slider -> 160% -> 40% -> toggle mute -> toggle unmute
  const masterRes = await page.evaluate(() => {
    const spk = document.getElementById('speakerVolume');
    spk.value = '160';
    spk.dispatchEvent(new Event('input', { bubbles: true }));
    const g160 = Number(masterSpeakerGainNode.gain.value.toFixed(2));

    spk.value = '40';
    spk.dispatchEvent(new Event('input', { bubbles: true }));
    const g40 = Number(masterSpeakerGainNode.gain.value.toFixed(2));

    document.getElementById('toggleVideoBtn').click();
    const gMuted = Number(masterSpeakerGainNode.gain.value.toFixed(2));

    document.getElementById('toggleVideoBtn').click();
    const gRestored = Number(masterSpeakerGainNode.gain.value.toFixed(2));
    return { g160, g40, gMuted, gRestored };
  });
  assert(masterRes.g160 === 1.6 && masterRes.g40 === 0.4 && masterRes.gMuted === 0 && masterRes.gRestored === 0.4, `Master speaker slider & mute control Web Audio master gain accurately (${JSON.stringify(masterRes)})`);

  // v3.12.1 regression: Hovering Mic / Speaker button while #voiceStage is active and moving mouse up onto slider must NOT dismiss slider
  for (const wid of ['micControlWrapper', 'speakerControlWrapper']) {
    const btnPos = await page.evaluate((id) => {
      const r = document.querySelector(`#${id} .control-btn`).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, wid);
    await page.mouse.move(btnPos.x, btnPos.y);
    await new Promise((r) => setTimeout(r, 180));
    const sliderInfo = await page.evaluate((id) => {
      const w = document.getElementById(id);
      const pop = w.querySelector('.volume-control');
      const tr = pop.querySelector('.volume-slider-wrapper').getBoundingClientRect();
      const cx = tr.left + tr.width / 2;
      const cy = tr.top + tr.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return { active: w.classList.contains('active'), cx, cy, hitInside: Boolean(hit && pop.contains(hit)) };
    }, wid);
    await page.mouse.move(sliderInfo.cx + 4, sliderInfo.cy, { steps: 10 });
    await new Promise((r) => setTimeout(r, 420));
    const stayedOpen = await page.evaluate((id) => document.getElementById(id).classList.contains('active'), wid);
    assert(sliderInfo.active && sliderInfo.hitInside && stayedOpen, `Desktop ${wid}: hover-to-slider stays above #voiceStage and remains open when moving mouse onto slider (${JSON.stringify({ ...sliderInfo, stayedOpen })})`);
    await page.mouse.move(10, 10);
    await new Promise((r) => setTimeout(r, 380));
  }

  // Clicking self avatar must NOT open popover
  await page.click('.channel-participant-item[data-user="MeUser"] .channel-participant-avatar');
  await new Promise((r) => setTimeout(r, 80));
  const selfPopOpen = await page.evaluate(() => {
    const pop = document.getElementById('userVolumePopover');
    return Boolean(pop && !pop.classList.contains('hidden'));
  });
  assert(!selfPopOpen, `Clicking own avatar does NOT open volume popover`);

  // Click Alice's left-sidebar avatar -> opens popover -> boost 240% -> mute -> unmute -> preset 1.5x -> reset 1.0x -> dismiss outside
  await page.click('.channel-participant-item[data-user="Alice"] .channel-participant-avatar');
  await new Promise((r) => setTimeout(r, 120));

  const perUserRes = await page.evaluate(() => {
    const pop = document.getElementById('userVolumePopover');
    const popRect = pop.getBoundingClientRect();
    const sidebarRect = document.querySelector('.sidebar-left').getBoundingClientRect();
    const aliceRow = document.querySelector('.channel-participant-item[data-user="Alice"]');
    const openInfo = {
      visible: !pop.classList.contains('hidden'),
      target: pop.dataset.user,
      rowHighlighted: aliceRow.classList.contains('vol-popover-open'),
      leftOfViewportOk: popRect.left >= sidebarRect.right - 2 && popRect.right <= 1280,
      topBottomOk: popRect.top >= 0 && popRect.bottom <= 900,
    };

    const slider = pop.querySelector('.user-vol-slider');
    const badge = pop.querySelector('.user-vol-badge');
    const muteBtn = pop.querySelector('.user-vol-mute-btn');

    slider.value = '240';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const pill240 = aliceRow.querySelector('.channel-participant-vol-pill');
    const boosted = {
      aliceGain: Number(remoteAudioNodesByUser.get('Alice').gainNode.gain.value.toFixed(2)),
      bobGain: Number(remoteAudioNodesByUser.get('Bob').gainNode.gain.value.toFixed(2)),
      badgeText: badge.textContent,
      badgeBoosted: badge.classList.contains('is-boosted'),
      pillText: pill240?.textContent,
      pillBoosted: pill240?.classList.contains('is-boosted'),
      persisted: JSON.parse(localStorage.getItem('mr_user_volumes_v1') || '{}'),
    };

    // Click mute -> 0; click again -> restores 240% (2.4x)
    muteBtn.click();
    const pillMuted = aliceRow.querySelector('.channel-participant-vol-pill');
    const afterMute = {
      aliceGain: Number(remoteAudioNodesByUser.get('Alice').gainNode.gain.value.toFixed(2)),
      badgeText: badge.textContent,
      pillText: pillMuted?.textContent,
      pillMuted: pillMuted?.classList.contains('is-muted'),
      btnMuted: muteBtn.classList.contains('muted'),
    };
    muteBtn.click();
    const afterUnmute = {
      aliceGain: Number(remoteAudioNodesByUser.get('Alice').gainNode.gain.value.toFixed(2)),
      badgeText: badge.textContent,
    };

    // Click preset 1.5x (150%)
    const preset150 = pop.querySelector('.user-vol-preset-btn[data-pct="150"]');
    preset150.click();
    const afterPreset = {
      aliceGain: Number(remoteAudioNodesByUser.get('Alice').gainNode.gain.value.toFixed(2)),
      presetActive: preset150.classList.contains('active'),
      pillText: aliceRow.querySelector('.channel-participant-vol-pill')?.textContent,
    };

    // Click badge -> resets to 1.0x (100%) and removes sidebar pill
    badge.click();
    const afterReset = {
      aliceGain: Number(remoteAudioNodesByUser.get('Alice').gainNode.gain.value.toFixed(2)),
      badgeText: badge.textContent,
      pillExists: Boolean(aliceRow.querySelector('.channel-participant-vol-pill')),
    };

    return { openInfo, boosted, afterMute, afterUnmute, afterPreset, afterReset };
  });

  assert(perUserRes.openInfo.visible && perUserRes.openInfo.target === 'Alice' && perUserRes.openInfo.rowHighlighted && perUserRes.openInfo.leftOfViewportOk && perUserRes.openInfo.topBottomOk, `Clicking Alice avatar opens left-sidebar volume popover cleanly (${JSON.stringify(perUserRes.openInfo)})`);
  assert(perUserRes.boosted.aliceGain === 2.4 && perUserRes.boosted.bobGain === 1 && perUserRes.boosted.badgeText === '2.4x' && perUserRes.boosted.pillText === '2.4x' && perUserRes.boosted.pillBoosted && perUserRes.boosted.persisted.Alice === 240, `Alice boosted to 2.4x independently with sidebar pill & persistence (${JSON.stringify(perUserRes.boosted)})`);
  assert(perUserRes.afterMute.aliceGain === 0 && perUserRes.afterMute.badgeText === '静音' && perUserRes.afterMute.pillText === '静音' && perUserRes.afterMute.pillMuted && perUserRes.afterMute.btnMuted, `Alice per-user mute sets gain=0 and shows red muted pill (${JSON.stringify(perUserRes.afterMute)})`);
  assert(perUserRes.afterUnmute.aliceGain === 2.4 && perUserRes.afterUnmute.badgeText === '2.4x', `Alice per-user unmute restores previous 2.4x (${JSON.stringify(perUserRes.afterUnmute)})`);
  assert(perUserRes.afterPreset.aliceGain === 1.5 && perUserRes.afterPreset.presetActive && perUserRes.afterPreset.pillText === '1.5x', `Preset 1.5x updates GainNode=1.5, highlights chip & updates pill (${JSON.stringify(perUserRes.afterPreset)})`);
  assert(perUserRes.afterReset.aliceGain === 1 && perUserRes.afterReset.badgeText === '1.0x' && !perUserRes.afterReset.pillExists, `Clicking badge resets Alice to 1.0x and removes pill (${JSON.stringify(perUserRes.afterReset)})`);

  // Click outside popover -> closes cleanly
  await page.mouse.click(900, 120);
  await new Promise((r) => setTimeout(r, 100));
  const closedAfterOutside = await page.evaluate(() => document.getElementById('userVolumePopover')?.classList.contains('hidden'));
  assert(closedAfterOutside === true, `Clicking outside closes #userVolumePopover`);

  // =========================================================================
  // 2. iPhone Duo Portrait (669×867): Slide-out Left Sidebar -> Click Bob's Avatar -> Popover!
  // =========================================================================
  console.log('\n▶ 2. iPhone Duo Portrait (669×867): Left-Sidebar Slide-Out Avatar Volume Popover');
  await setupAudioChannel(page, 669, 867, true);
  await page.click('#sidebarToggle');
  await new Promise((r) => setTimeout(r, 320));
  await page.click('.channel-participant-item[data-user="Bob"] .channel-participant-avatar');
  await new Promise((r) => setTimeout(r, 180));

  const duoMobRes = await page.evaluate(() => {
    const sb = document.querySelector('.sidebar-left');
    const pop = document.getElementById('userVolumePopover');
    const popRect = pop.getBoundingClientRect();
    const preset200 = pop.querySelector('.user-vol-preset-btn[data-pct="200"]');
    preset200.click();
    const bobPill = document.querySelector('.channel-participant-item[data-user="Bob"] .channel-participant-vol-pill');
    const res = {
      sidebarStillOpen: sb.classList.contains('open'),
      popVisible: !pop.classList.contains('hidden'),
      popTarget: pop.dataset.user,
      inViewport: popRect.left >= 0 && popRect.right <= 669 && popRect.top >= 0 && popRect.bottom <= 867,
      bobGain: Number(remoteAudioNodesByUser.get('Bob')?.gainNode.gain.value.toFixed(2)),
      bobPillText: bobPill?.textContent,
    };
    closeSidebar();
    res.popClosedWithSidebar = pop.classList.contains('hidden');
    return res;
  });
  assert(duoMobRes.sidebarStillOpen && duoMobRes.popVisible && duoMobRes.popTarget === 'Bob' && duoMobRes.inViewport, `Mobile/Duo sidebar stays open & avatar popover renders inside viewport (${JSON.stringify(duoMobRes)})`);
  assert(duoMobRes.bobGain === 2 && duoMobRes.bobPillText === '2.0x' && duoMobRes.popClosedWithSidebar, `Duo popover preset 2.0x sets Bob GainNode=2.0, updates pill, and closes with sidebar (${JSON.stringify(duoMobRes)})`);

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`SPEAKER & USER VOLUME v3.8.1 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

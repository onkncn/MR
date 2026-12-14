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

  // 1. Desktop (1280×900): P0.2 + P1.3 + P1.4 + P1.5 + P2.7 + P2.8 + P2.10
  console.log('\n▶ 1. Desktop (1280×900): Voice Stage, Compact Right Panel, Overlay Buttons, Sidebar Footer, Toast & Confirm Modal');
  await page.setViewport({ width: 1280, height: 900, isMobile: false, hasTouch: false });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  const desk = await page.evaluate(async () => {
    localStorage.removeItem('mr_user_volumes_v1');
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    userName = 'MeUser';
    currentChannel = { id: 'v38-ch', name: '语音会议室', owner: 'MeUser', users: ['MeUser', 'Alice', 'Bob'] };
    channelList.splice(0, channelList.length, currentChannel);
    participants.clear();
    participants.set('Alice', { ip: '10.0.0.2' });
    participants.set('Bob', { ip: '10.0.0.3' });
    globalOnlineUsers.clear();
    globalOnlineUsers.set('MeUser', { ip: '10.0.0.1' });
    globalOnlineUsers.set('Alice', { ip: '10.0.0.2' });
    globalOnlineUsers.set('Bob', { ip: '10.0.0.3' });
    globalOnlineUsers.set('Charlie', { ip: '10.0.0.4' });
    updateParticipantsDisplay();

    // Verify Voice Stage visible with 3 cards and speaking highlight
    speakingUsers.add('Alice');
    updateSpeakingIndicators();
    const vs = document.getElementById('voiceStage');
    const vsVisible = !vs.classList.contains('hidden') && getComputedStyle(vs).display !== 'none';
    const cards = Array.from(document.querySelectorAll('.voice-stage-card')).map((c) => ({
      user: c.dataset.user,
      speaking: c.classList.contains('speaking'),
    }));

    // Click Alice card in center Voice Stage -> must NOT open #userVolumePopover (volume control strictly in left sidebar!)
    document.querySelector('.voice-stage-card[data-user="Alice"]').click();
    const popOpenFromStage = Boolean(document.getElementById('userVolumePopover') && !document.getElementById('userVolumePopover').classList.contains('hidden'));
    // Click Alice's left-sidebar volume icon button -> opens #userVolumePopover -> set 2.0x -> left sidebar pill shows 2.0x (and center card has NO vol pill)
    document.querySelector('.channel-participant-item[data-user="Alice"] .channel-participant-vol-btn').click();
    const popOpenFromLeftSidebar = !document.getElementById('userVolumePopover')?.classList.contains('hidden');
    document.querySelector('#userVolumePopover .user-vol-preset-btn[data-pct="200"]')?.click();
    const leftPill = document.querySelector('.channel-participant-item[data-user="Alice"] .channel-participant-vol-pill')?.textContent;
    const stagePillExists = Boolean(document.querySelector('.voice-stage-card[data-user="Alice"] .voice-stage-vol-pill'));
    closeUserVolumePopover();

    // Verify Desktop right panel collapsed by default in channel & shows only non-channel Charlie
    const onlineSec = document.getElementById('onlineUsersSection');
    const collapsedBefore = onlineSec.classList.contains('collapsed') && onlineSec.getBoundingClientRect().height < 48;
    document.getElementById('onlineUsersHeader').click();
    const expandedAfter = !onlineSec.classList.contains('collapsed');
    const rightUsers = Array.from(document.querySelectorAll('#onlineUsersList .online-user-item')).map((el) => el.dataset.user);

    // Show screen share -> Voice Stage hides, Desktop hides orientation & minimize buttons
    showScreenShare('Alice');
    const voiceHiddenOnShare = getComputedStyle(vs).display === 'none';
    const oriW = document.getElementById('screenOrientationBtn').getBoundingClientRect().width;
    const minW = document.getElementById('screenMinimizeBtn').getBoundingClientRect().width;
    const stopR = document.getElementById('screenStopViewBtn').getBoundingClientRect();
    const pipR = document.getElementById('screenPipBtn').getBoundingClientRect();
    const fullR = document.getElementById('screenFullscreenBtn').getBoundingClientRect();

    // Check duplicate leave button hidden on Desktop & moreMenu cleaned
    const leaveHeaderW = document.getElementById('leaveChannelBtn').getBoundingClientRect().width;
    const leaveCtrlW = document.getElementById('leaveChannelCtrlBtn').getBoundingClientRect().width;
    const moreTargets = Array.from(document.querySelectorAll('#moreMenu .more-menu-item')).map((el) => el.dataset.target);

    // Check sidebar footer version & conn status + dead #headerDragHandle gone
    const verEl = document.getElementById('appVersionTag');
    const verInSidebar = Boolean(verEl && verEl.closest('.sidebar-left .sidebar-footer'));
    const connEl = document.getElementById('connStatusIndicator');
    const dragHandleGone = !document.getElementById('headerDragHandle');

    // Test showAlert uses frosted toast (not native alert) and showConfirmDialog resolves true
    let nativeAlertCalled = false;
    window.alert = () => { nativeAlertCalled = true; };
    showAlert('测试毛玻璃提示');
    const toastText = document.getElementById('__chatToast')?.textContent;
    const confirmPromise = showConfirmDialog({ title: '测试确认', message: '确认删除？', danger: true });
    const confirmVisible = !document.getElementById('confirmModal').classList.contains('hidden');
    document.getElementById('confirmModalOkBtn').click();
    const confirmResult = await confirmPromise;

    return {
      ver: verEl?.textContent?.trim(),
      verInSidebar,
      hasConnStatus: Boolean(connEl),
      dragHandleGone,
      vsVisible,
      cards,
      popOpenFromStage,
      popOpenFromLeftSidebar,
      leftPill,
      stagePillExists,
      collapsedBefore,
      expandedAfter,
      rightUsers,
      voiceHiddenOnShare,
      oriW,
      minW,
      deskBtnsNoOverlap: stopR.right < pipR.left && pipR.right < fullR.left,
      leaveHeaderW,
      leaveCtrlW,
      moreTargets,
      nativeAlertCalled,
      toastText,
      confirmVisible,
      confirmResult,
    };
  });

  assert(desk.ver === (process.env.MR_EXPECTED_VERSION || 'v3.12.0') && desk.verInSidebar && desk.hasConnStatus && desk.dragHandleGone, `Sidebar footer holds v3.11.1 + connStatus, dead drag handle removed (${JSON.stringify({ ver: desk.ver, verInSidebar: desk.verInSidebar, hasConnStatus: desk.hasConnStatus, dragHandleGone: desk.dragHandleGone })})`);
  assert(desk.vsVisible && desk.cards.length === 3 && desk.cards.some((c) => c.user === 'Alice' && c.speaking), `Voice Stage renders 3 member cards with live speaking highlight (${JSON.stringify(desk.cards)})`);
  assert(!desk.popOpenFromStage && !desk.stagePillExists && desk.popOpenFromLeftSidebar && desk.leftPill === '2.0x', `Per-user volume strictly in left channel sidebar (NOT center Voice Stage) (${JSON.stringify({ popOpenFromStage: desk.popOpenFromStage, stagePillExists: desk.stagePillExists, popOpenFromLeftSidebar: desk.popOpenFromLeftSidebar, leftPill: desk.leftPill })})`);
  assert(desk.voiceHiddenOnShare, `Voice Stage auto-hides when shared screen becomes active`);
  assert(desk.collapsedBefore && desk.expandedAfter && desk.rightUsers.length === 1 && desk.rightUsers[0] === 'Charlie', `Desktop right panel defaults collapsed in-channel & lists only pullable non-channel friend Charlie (${JSON.stringify({ collapsedBefore: desk.collapsedBefore, expandedAfter: desk.expandedAfter, rightUsers: desk.rightUsers })})`);
  assert(desk.oriW === 0 && desk.minW === 0 && desk.deskBtnsNoOverlap, `Desktop hides orientation & legacy minimize buttons, 3 remaining screen buttons cleanly spaced (${JSON.stringify({ oriW: desk.oriW, minW: desk.minW, deskBtnsNoOverlap: desk.deskBtnsNoOverlap })})`);
  assert(desk.leaveHeaderW === 0 && desk.leaveCtrlW > 0 && !desk.moreTargets.includes('pullUserBtn') && !desk.moreTargets.includes('leaveChannelBtn'), `Duplicate leave/pull buttons converged cleanly (${JSON.stringify({ leaveHeaderW: desk.leaveHeaderW, leaveCtrlW: desk.leaveCtrlW, moreTargets: desk.moreTargets })})`);
  assert(!desk.nativeAlertCalled && desk.toastText === '测试毛玻璃提示' && desk.confirmVisible && desk.confirmResult === true, `Frosted toast & confirm modal replace native alert/confirm cleanly (${JSON.stringify({ nativeAlertCalled: desk.nativeAlertCalled, toastText: desk.toastText, confirmVisible: desk.confirmVisible, confirmResult: desk.confirmResult })})`);

  // 2. Mobile / Duo Postures: Zero Screen Overlay Button Overlap + iPhone Portrait Single-Row Header + v3.11.1 Voice Stage Tap Tests
  console.log('\n▶ 2. Mobile & iPhone Duo: Voice Stage Tapability, Screen Button Overlap & Single-Row Portrait Top Bar');
  const mobileVps = [
    { name: 'iPhone Portrait 390×844', w: 390, h: 844, land: false, checkSingleTop: true },
    { name: 'Duo Inner Portrait 669×867', w: 669, h: 867, land: false, checkSingleTop: true },
    { name: 'Duo Outer Landscape 594×368', w: 594, h: 368, land: true, checkSingleTop: false },
    { name: 'Duo Inner Landscape 867×669', w: 867, h: 669, land: true, checkSingleTop: false },
  ];

  for (const vp of mobileVps) {
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
    await page.setViewport({ width: vp.w, height: vp.h, isMobile: true, hasTouch: true, isLandscape: vp.land });
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });
    const stageProbe = await page.evaluate(() => {
      document.getElementById('lobby').classList.add('hidden');
      const room = document.getElementById('room');
      room.classList.remove('hidden', 'no-channel');
      userName = 'MeUser';
      currentChannel = { id: 'm1', name: '测试长频道名', owner: 'MeUser', users: ['MeUser', 'Alice'] };
      channelList.splice(0, channelList.length, currentChannel);
      participants.clear();
      participants.set('Alice', { ip: '10.0.0.2', screenSharing: false });
      globalOnlineUsers.clear();
      globalOnlineUsers.set('MeUser', { ip: '10.0.0.1' });
      globalOnlineUsers.set('Alice', { ip: '10.0.0.2' });
      globalOnlineUsers.set('Charlie', { ip: '10.0.0.3' });
      updateParticipantsDisplay();

      const ctrlR = document.querySelector('.main-controls').getBoundingClientRect();
      function probeBtn(id) {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          cx, cy,
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          w: Math.round(r.width),
          h: Math.round(r.height),
          pe: getComputedStyle(el).pointerEvents,
          isDirect: Boolean(hit && (hit === el || el.contains(hit))),
          clearOfControls: r.bottom <= ctrlR.top + 1,
        };
      }
      return {
        share: probeBtn('voiceStageShareBtn'),
        pull: probeBtn('voiceStagePullBtn'),
      };
    });

    // Real touch tap on #voiceStagePullBtn -> opens #pullUserModal
    await page.touchscreen.tap(stageProbe.pull.cx, stageProbe.pull.cy);
    await new Promise((r) => setTimeout(r, 80));
    const pullOpened = await page.evaluate(() => {
      const m = document.getElementById('pullUserModal');
      const opened = Boolean(m && !m.classList.contains('hidden'));
      if (m) m.classList.add('hidden');
      return opened;
    });

    // Real touch tap on #voiceStageShareBtn with iOS missing getDisplayMedia -> triggers visible toast
    await page.evaluate(() => {
      try {
        Object.defineProperty(navigator, 'mediaDevices', {
          value: { getUserMedia: navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices) },
          configurable: true,
        });
      } catch (e) {}
      const oldToast = document.getElementById('__chatToast');
      if (oldToast) oldToast.remove();
    });
    await page.touchscreen.tap(stageProbe.share.cx, stageProbe.share.cy);
    await new Promise((r) => setTimeout(r, 80));
    const shareToast = await page.evaluate(() => document.getElementById('__chatToast')?.textContent || '');

    assert(
      stageProbe.share.isDirect && stageProbe.pull.isDirect &&
      stageProbe.share.pe === 'auto' && stageProbe.pull.pe === 'auto' &&
      stageProbe.share.clearOfControls && stageProbe.pull.clearOfControls &&
      pullOpened && /不支持.*屏幕共享/.test(shareToast),
      `${vp.name}: Voice Stage #voiceStagePullBtn & #voiceStageShareBtn directly clickable & responsive on real iOS tap (${JSON.stringify({ share: stageProbe.share, pull: stageProbe.pull, pullOpened, shareToast })})`
    );

    const res = await page.evaluate(() => {
      participants.set('Alice', { ip: '10.0.0.2', screenSharing: true });
      updateParticipantsDisplay();

      const headerR = document.getElementById('channelHeader').getBoundingClientRect();
      const mobHeaderR = document.querySelector('.mobile-header').getBoundingClientRect();
      const toggleR = document.getElementById('sidebarToggle').getBoundingClientRect();
      const chIconR = document.querySelector('#channelHeader .channel-icon').getBoundingClientRect();
      const sbCs = getComputedStyle(document.querySelector('.sidebar-left'));
      const partWrapCs = getComputedStyle(document.querySelector('.channel-participants'));
      const partCs = getComputedStyle(document.querySelector('.channel-participant-item'));

      showScreenShare('Alice');
      const ids = ['#screenStopViewBtn', '#screenOrientationBtn', '#screenRotateBtn', '#screenMinimizeBtn', '#screenPipBtn', '#screenFullscreenBtn'];
      const visBtns = ids.map((s) => {
        const el = document.querySelector(s);
        const r = el.getBoundingClientRect();
        return { s, left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), w: Math.round(r.width) };
      }).filter((b) => b.w > 0);

      const overlaps = [];
      for (let i = 0; i < visBtns.length; i++) {
        for (let j = i + 1; j < visBtns.length; j++) {
          const a = visBtns[i], b = visBtns[j];
          if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
            overlaps.push(`${a.s}<->${b.s}`);
          }
        }
      }
      return {
        visBtns,
        overlaps,
        minHidden: !visBtns.some((b) => b.s === '#screenMinimizeBtn'),
        headerTop: Math.round(headerR.top),
        mobHeaderH: Math.round(mobHeaderR.height),
        toggleRight: Math.round(toggleR.right),
        chIconLeft: Math.round(chIconR.left),
        sbBg: sbCs.backgroundColor,
        sbBorderTopW: sbCs.borderTopWidth,
        partWrapBgImg: partWrapCs.backgroundImage,
        partWrapDir: partWrapCs.flexDirection,
        partBg: partCs.backgroundColor,
      };
    });
    assert(res.minHidden && res.overlaps.length === 0 && res.visBtns.length === 4, `${vp.name}: iOS 4 screen buttons (stop/rotate/pip/full, ori hidden on iOS) have ZERO overlap & legacy minimize hidden (${JSON.stringify({ overlaps: res.overlaps, btns: res.visBtns.map((b) => b.s) })})`);
    assert(res.sbBg === 'rgba(34, 35, 38, 0.86)' && res.sbBorderTopW === '0px' && res.partWrapBgImg === 'none' && res.partWrapDir === 'column' && res.partBg === 'rgba(0, 0, 0, 0)', `${vp.name}: Left sidebar & channel participants match Neutral Graphite frosted vertical style (${JSON.stringify({ sbBg: res.sbBg, sbBorderTopW: res.sbBorderTopW, partWrapBgImg: res.partWrapBgImg, partWrapDir: res.partWrapDir, partBg: res.partBg })})`);
    if (vp.checkSingleTop) {
      assert(res.mobHeaderH <= 14 && res.headerTop <= 16 && res.chIconLeft >= res.toggleRight, `${vp.name}: Single-row top bar collapsed cleanly without overlapping #sidebarToggle (${JSON.stringify({ mobHeaderH: res.mobHeaderH, headerTop: res.headerTop, toggleRight: res.toggleRight, chIconLeft: res.chIconLeft })})`);
    }
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`UI POLISH v3.8.1 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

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
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});

const pageErrors = [];
let secretChId = null;

try {
  const ctxA = await browser.createBrowserContext();
  const ctxB = await browser.createBrowserContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  pageA.on('pageerror', (e) => pageErrors.push('A: ' + e.message));
  pageB.on('pageerror', (e) => pageErrors.push('B: ' + e.message));

  await pageA.setViewport({ width: 669, height: 867, isMobile: true, hasTouch: true, isLandscape: false });
  await pageB.setViewport({ width: 1280, height: 900, isMobile: false, hasTouch: false });

  await Promise.all([
    pageA.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 }),
    pageB.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 }),
  ]);

  console.log('▶ 1. Login A (Duo Portrait) & B (Desktop); A creates a password-protected channel');
  await pageA.evaluate(() => {
    document.getElementById('userName').value = 'PullHostA';
    document.getElementById('loginBtn').click();
  });
  await pageB.evaluate(() => {
    document.getElementById('userName').value = 'PullGuestB';
    document.getElementById('loginBtn').click();
  });
  await Promise.all([
    pageA.waitForFunction(() => !document.getElementById('room').classList.contains('hidden'), { timeout: 8000 }),
    pageB.waitForFunction(() => !document.getElementById('room').classList.contains('hidden'), { timeout: 8000 }),
  ]);
  await new Promise((r) => setTimeout(r, 400));

  // Verify version tag
  const ver = await pageA.$eval('#appVersionTag', (e) => e.textContent.trim());
  assert(ver === (process.env.MR_EXPECTED_VERSION || 'v3.10.0'), `Version badge is v3.8.1 (got ${ver})`);

  // A creates a password-protected channel and joins it
  await pageA.click('#placeholderCreateBtn');
  await new Promise((r) => setTimeout(r, 150));
  await pageA.evaluate(() => {
    document.getElementById('newChannelName').value = 'SecretPullRoom';
    document.getElementById('newChannelPassword').value = '9527';
    document.getElementById('confirmCreateBtn').click();
  });
  // Enter password modal for A's own auto-join
  await pageA.waitForFunction(() => !document.getElementById('joinPasswordModal').classList.contains('hidden'), { timeout: 5000 });
  await pageA.evaluate(() => {
    document.getElementById('joinPasswordInput').value = '9527';
    document.getElementById('confirmJoinPasswordBtn').click();
  });
  await pageA.waitForFunction(() => typeof currentChannel !== 'undefined' && currentChannel?.name === 'SecretPullRoom', { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 400));

  secretChId = await pageA.evaluate(() => currentChannel.id);

  // Verify A sees #pullUserBtn & #leaveChannelBtn in header (and NOT #leaveChannelCtrlBtn on mobile capsule)
  const btnsA = await pageA.evaluate(() => ({
    pullVisible: getComputedStyle(document.getElementById('pullUserBtn')).display !== 'none',
    leaveHeaderVisible: getComputedStyle(document.getElementById('leaveChannelBtn')).display !== 'none',
    leaveCtrlHiddenOnMobile: getComputedStyle(document.getElementById('leaveChannelCtrlBtn')).display === 'none',
  }));
  assert(btnsA.pullVisible && btnsA.leaveHeaderVisible && btnsA.leaveCtrlHiddenOnMobile, `Duo Portrait shows header pull & leave buttons cleanly (${JSON.stringify(btnsA)})`);

  // 2. A opens #pullUserModal, sees B as idle, and pulls B into password-protected SecretPullRoom!
  console.log('▶ 2. A pulls B into password-protected SecretPullRoom (passwordless join + auto mic)');
  await pageA.click('#pullUserBtn');
  await new Promise((r) => setTimeout(r, 200));
  const pullModalCheck = await pageA.evaluate(() => ({
    open: !document.getElementById('pullUserModal').classList.contains('hidden'),
    hasB: !!document.querySelector('#pullUserList [data-pull-target="PullGuestB"]'),
    statusText: document.querySelector('#pullUserList [data-pull-user="PullGuestB"] .pull-user-status')?.textContent,
  }));
  assert(pullModalCheck.open && pullModalCheck.hasB && pullModalCheck.statusText === '空闲在线', `Pull modal shows PullGuestB idle (${JSON.stringify(pullModalCheck)})`);

  await pageA.click('#pullUserList [data-pull-target="PullGuestB"]');
  await pageB.waitForFunction(() => !document.getElementById('directCallModal').classList.contains('hidden'), { timeout: 5000 });

  const incomingB = await pageB.evaluate(() => ({
    title: document.getElementById('directCallTitle').textContent,
    sub: document.getElementById('directCallSub').textContent,
    acceptText: document.querySelector('#directCallAcceptBtn span')?.textContent,
  }));
  assert(incomingB.title.includes('PullHostA') && incomingB.sub.includes('SecretPullRoom') && incomingB.acceptText === '加入频道', `B receives channel-pull invite modal (${JSON.stringify(incomingB)})`);

  // B clicks Accept -> joins SecretPullRoom WITHOUT password modal & WITH mic enabled!
  await pageB.click('#directCallAcceptBtn');
  await pageB.waitForFunction(() => typeof currentChannel !== 'undefined' && currentChannel?.name === 'SecretPullRoom', { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 600));

  const joinedB = await pageB.evaluate(() => ({
    chId: currentChannel?.id,
    pwdModalHidden: document.getElementById('joinPasswordModal').classList.contains('hidden'),
    micActive: document.getElementById('toggleAudioBtn').classList.contains('mic-active'),
    leaveCtrlVisibleDesktop: getComputedStyle(document.getElementById('leaveChannelCtrlBtn')).display !== 'none',
    seesA: participants.has('PullHostA') || (currentChannel?.users || []).includes('PullHostA'),
  }));
  const stillInA = await pageA.evaluate(() => ({
    chId: currentChannel?.id,
    modalHidden: document.getElementById('directCallModal').classList.contains('hidden'),
    seesB: participants.has('PullGuestB') || (currentChannel?.users || []).includes('PullGuestB'),
  }));
  assert(joinedB.chId === secretChId && joinedB.pwdModalHidden, `B joined password-protected channel seamlessly without password prompt (${JSON.stringify(joinedB)})`);
  assert(joinedB.micActive && joinedB.leaveCtrlVisibleDesktop && joinedB.seesA, `B has mic ON, desktop leave button visible, and sees A (${JSON.stringify(joinedB)})`);
  assert(stillInA.chId === secretChId && stillInA.modalHidden && stillInA.seesB, `A remained in channel, call modal closed, and sees B (${JSON.stringify(stillInA)})`);

  // 3. Test Leave Channel on Desktop (#leaveChannelCtrlBtn) AND Duo Portrait (#leaveChannelBtn)!
  console.log('▶ 3. Leave channel on both Desktop (#leaveChannelCtrlBtn) and Duo Portrait (#leaveChannelBtn)');
  await pageB.click('#leaveChannelCtrlBtn');
  await new Promise((r) => setTimeout(r, 350));
  const afterLeaveB = await pageB.evaluate(() => ({
    chNull: currentChannel === null,
    loggedIn: document.getElementById('lobby').classList.contains('hidden'),
    noChannelClass: document.getElementById('room').classList.contains('no-channel'),
    micOff: !document.getElementById('toggleAudioBtn').classList.contains('mic-active'),
    placeholderVisible: !document.getElementById('channelPlaceholder').classList.contains('hidden'),
  }));
  assert(afterLeaveB.chNull && afterLeaveB.loggedIn && afterLeaveB.noChannelClass && afterLeaveB.micOff && afterLeaveB.placeholderVisible, `Desktop B left channel cleanly while staying logged in (${JSON.stringify(afterLeaveB)})`);

  await pageA.click('#leaveChannelBtn');
  await new Promise((r) => setTimeout(r, 450));
  const afterLeaveA = await pageA.evaluate(() => ({
    chNull: currentChannel === null,
    loggedIn: document.getElementById('lobby').classList.contains('hidden'),
    noChannelClass: document.getElementById('room').classList.contains('no-channel'),
    idleSectionVisible: !document.getElementById('idleOnlineSection').classList.contains('hidden'),
    seesIdleB: !!document.querySelector('#idleOnlineList [data-call-target="PullGuestB"]'),
  }));
  assert(afterLeaveA.chNull && afterLeaveA.loggedIn && afterLeaveA.noChannelClass, `Duo A left channel cleanly while staying logged in (${JSON.stringify(afterLeaveA)})`);
  assert(afterLeaveA.idleSectionVisible && afterLeaveA.seesIdleB, `After both leave channel, A sees B in #idleOnlineSection again (${JSON.stringify(afterLeaveA)})`);

  // Cleanup temporary test channel
  if (secretChId) {
    await pageA.evaluate((id) => socket.emit('delete-channel', id), secretChId);
    await new Promise((r) => setTimeout(r, 350));
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);
  console.log(`\n══════════════════════════════════════════`);
  console.log(`LEAVE & PULL v3.3.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

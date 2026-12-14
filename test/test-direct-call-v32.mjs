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
let createdChannelId = null;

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

  // Login both users without joining any channel
  console.log('▶ 1. Two users login idle (not in any channel)');
  await pageA.evaluate(() => {
    document.getElementById('userName').value = 'CallPeerA';
    document.getElementById('loginBtn').click();
  });
  await pageB.evaluate(() => {
    document.getElementById('userName').value = 'CallPeerB';
    document.getElementById('loginBtn').click();
  });
  await Promise.all([
    pageA.waitForFunction(() => !document.getElementById('room').classList.contains('hidden'), { timeout: 8000 }),
    pageB.waitForFunction(() => !document.getElementById('room').classList.contains('hidden'), { timeout: 8000 }),
  ]);
  await new Promise((r) => setTimeout(r, 500));

  const idleA = await pageA.evaluate(() => ({
    ver: document.getElementById('appVersionTag')?.textContent?.trim(),
    visible: !document.getElementById('idleOnlineSection').classList.contains('hidden'),
    hasB: !!document.querySelector('#idleOnlineList [data-call-target="CallPeerB"]'),
  }));
  const idleB = await pageB.evaluate(() => ({
    visible: !document.getElementById('idleOnlineSection').classList.contains('hidden'),
    hasA: !!document.querySelector('#idleOnlineList [data-call-target="CallPeerA"]'),
    sidebarCallBtn: !!document.querySelector('#onlineUsersList .online-user-call-btn'),
  }));
  assert(idleA.ver === (process.env.MR_EXPECTED_VERSION || 'v3.12.0'), `Version badge is v3.8.1 (got ${idleA.ver})`);
  assert(idleA.visible && idleA.hasB, `User A (Duo Portrait) sees idle User B call button (${JSON.stringify(idleA)})`);
  assert(idleB.visible && idleB.hasA && idleB.sidebarCallBtn, `User B (Desktop) sees idle User A in both card & sidebar (${JSON.stringify(idleB)})`);

  // 2. Cancel flow: A calls B -> A cancels
  console.log('▶ 2. Caller cancel flow');
  await pageA.click('#idleOnlineList [data-call-target="CallPeerB"]');
  await pageB.waitForFunction(() => !document.getElementById('directCallModal').classList.contains('hidden'), { timeout: 5000 });
  const ringCheck = await Promise.all([
    pageA.evaluate(() => ({
      open: !document.getElementById('directCallModal').classList.contains('hidden'),
      cancelVisible: !document.getElementById('directCallCancelBtn').classList.contains('hidden'),
      title: document.getElementById('directCallTitle').textContent,
    })),
    pageB.evaluate(() => ({
      open: !document.getElementById('directCallModal').classList.contains('hidden'),
      acceptVisible: !document.getElementById('directCallAcceptBtn').classList.contains('hidden'),
      rejectVisible: !document.getElementById('directCallRejectBtn').classList.contains('hidden'),
      title: document.getElementById('directCallTitle').textContent,
    })),
  ]);
  assert(ringCheck[0].open && ringCheck[0].cancelVisible && ringCheck[0].title.includes('CallPeerB'), `A sees outgoing call modal (${JSON.stringify(ringCheck[0])})`);
  assert(ringCheck[1].open && ringCheck[1].acceptVisible && ringCheck[1].rejectVisible && ringCheck[1].title.includes('CallPeerA'), `B sees incoming call modal (${JSON.stringify(ringCheck[1])})`);

  await pageA.click('#directCallCancelBtn');
  await new Promise((r) => setTimeout(r, 300));
  const afterCancel = await Promise.all([
    pageA.$eval('#directCallModal', (e) => e.classList.contains('hidden')),
    pageB.$eval('#directCallModal', (e) => e.classList.contains('hidden')),
  ]);
  assert(afterCancel[0] && afterCancel[1], 'Cancel closes modal on both sides');

  // 3. Reject flow: B calls A -> A rejects
  console.log('▶ 3. Callee reject flow');
  await pageB.click('#onlineUsersList .online-user-call-btn[title*="CallPeerA"]');
  await pageA.waitForFunction(() => !document.getElementById('directCallModal').classList.contains('hidden'), { timeout: 5000 });
  await pageA.click('#directCallRejectBtn');
  await new Promise((r) => setTimeout(r, 300));
  const afterReject = await Promise.all([
    pageA.$eval('#directCallModal', (e) => e.classList.contains('hidden')),
    pageB.$eval('#directCallModal', (e) => e.classList.contains('hidden')),
  ]);
  assert(afterReject[0] && afterReject[1], 'Reject closes modal on both sides');

  // 4. Accept flow: A calls B -> B accepts -> auto-create channel & both enter with mic on!
  console.log('▶ 4. Accept -> auto-create channel -> both join with mic active');
  await pageA.click('#idleOnlineList [data-call-target="CallPeerB"]');
  await pageB.waitForFunction(() => !document.getElementById('directCallModal').classList.contains('hidden'), { timeout: 5000 });
  await pageB.click('#directCallAcceptBtn');

  await Promise.all([
    pageA.waitForFunction(() => typeof currentChannel !== 'undefined' && !!currentChannel, { timeout: 8000 }),
    pageB.waitForFunction(() => typeof currentChannel !== 'undefined' && !!currentChannel, { timeout: 8000 }),
  ]);
  await new Promise((r) => setTimeout(r, 700));

  const joinedA = await pageA.evaluate(() => ({
    chId: currentChannel?.id,
    chName: currentChannel?.name,
    owner: currentChannel?.owner,
    micActive: document.getElementById('toggleAudioBtn').classList.contains('mic-active'),
    idleHidden: document.getElementById('idleOnlineSection').classList.contains('hidden'),
    hasPeerB: participants.has('CallPeerB') || (currentChannel?.users || []).includes('CallPeerB'),
  }));
  const joinedB = await pageB.evaluate(() => ({
    chId: currentChannel?.id,
    chName: currentChannel?.name,
    owner: currentChannel?.owner,
    micActive: document.getElementById('toggleAudioBtn').classList.contains('mic-active'),
    idleHidden: document.getElementById('idleOnlineSection').classList.contains('hidden'),
    hasPeerA: participants.has('CallPeerA') || (currentChannel?.users || []).includes('CallPeerA'),
  }));

  createdChannelId = joinedA.chId;
  assert(joinedA.chId && joinedA.chId === joinedB.chId, `Both users auto-joined the SAME auto-created channel (${joinedA.chId} vs ${joinedB.chId})`);
  assert(joinedA.chName === 'CallPeerA & CallPeerB 的语音', `Auto-created channel name matches (${joinedA.chName})`);
  assert(joinedA.micActive && joinedB.micActive, `Both users auto-enabled microphone (A=${joinedA.micActive}, B=${joinedB.micActive})`);
  assert(joinedA.idleHidden && joinedB.idleHidden, 'Idle call list hides once inside channel');
  assert(joinedA.hasPeerB && joinedB.hasPeerA, `Both users see each other in channel (A sees B=${joinedA.hasPeerB}, B sees A=${joinedB.hasPeerA})`);

  // Clean up temporary auto-created channel so production channel list stays clean!
  if (createdChannelId) {
    await pageA.evaluate((id) => {
      socket.emit('delete-channel', id);
    }, createdChannelId);
    await new Promise((r) => setTimeout(r, 400));
  }

  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);

  console.log(`\n══════════════════════════════════════════`);
  console.log(`DIRECT CALL v3.2.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}

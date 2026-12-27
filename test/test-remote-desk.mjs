/**
 * Meeting Room 频道内远程控制（严格频道隔离）端到端测试
 * 要求：meeting-room2 开发服务器运行在 https://localhost:6800
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const require = createRequire(import.meta.url);
const { io } = require('socket.io-client');

const URL = 'https://localhost:6800';
const AGENT_PY = '/home/onkn/RemoteDesk/agent/.venv/bin/python';
const AGENT_SCRIPT = '/home/onkn/meeting-room2/remote-agent/run.py';

function connectUser(name) {
  return new Promise((resolve, reject) => {
    const s = io(URL, {
      rejectUnauthorized: false,
      transports: ['websocket'],
      timeout: 5000,
    });
    s.on('connect', () => {
      s.emit('login', name, { skipMailProvision: true });
      s.once('online-users', () => resolve(s));
    });
    s.on('connect_error', reject);
  });
}

function waitEvent(socket, event, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEv);
      reject(new Error(`Timeout waiting for ${event}`));
    }, timeoutMs);
    function onEv(data) {
      clearTimeout(timer);
      resolve(data);
    }
    socket.once(event, onEv);
  });
}

function createChannel(socket, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('channel-created', onCh);
      reject(new Error('Timeout creating channel ' + name));
    }, 5000);
    function onCh(ch) {
      if (ch && ch.name === name) {
        clearTimeout(timer);
        socket.off('channel-created', onCh);
        resolve(ch);
      }
    }
    socket.on('channel-created', onCh);
    socket.emit('create-channel', { name });
  });
}

function joinChannel(socket, channelId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout joining channel')), 5000);
    socket.once('room-users', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.emit('join-channel', { channelId });
  });
}

async function run() {
  console.log('\n🖥️ Meeting Room 频道内远程控制（频道隔离）自动化测试');
  console.log('======================================================');

  const alice = await connectUser('RdAlice');
  const bob = await connectUser('RdBob');

  // Reset Alice pref
  alice.emit('rd:set-pref', { enabled: true, mode: 'ask', clearPassword: true });
  await waitEvent(alice, 'rd:my-pref');

  // Start Python agent for RdAlice
  const agent = spawn(
    AGENT_PY,
    [
      AGENT_SCRIPT,
      '--server',
      'wss://localhost:6800/rd-ws',
      '--user',
      'RdAlice',
      '--name',
      'Alice-PC',
      '--demo',
      '--insecure',
      '--ephemeral',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let chA = null;
  let chB = null;

  try {
    // Wait for agent to attach to RdAlice (alice receives rd:my-pref with host != null)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Agent did not register in time')), 10000);
      function check(data) {
        if (data?.host?.agentOnline) {
          clearTimeout(timer);
          alice.off('rd:my-pref', check);
          resolve();
        }
      }
      alice.on('rd:my-pref', check);
    });
    console.log('  ✅ 1. 被控端助手绑定用户 RdAlice 上线');

    // 2. Neither user is in any channel -> Bob sees 0 hosts and cannot request control
    const stBob0P = waitEvent(bob, 'rd:state');
    bob.emit('rd:get-state');
    const stBob0 = await stBob0P;
    assert.equal(stBob0.channelId, null);
    assert.equal(stBob0.hosts.length, 0);

    const errNoChP = waitEvent(bob, 'rd:session-error');
    bob.emit('rd:request', { targetUser: 'RdAlice' });
    const errNoCh = await errNoChP;
    assert.ok(errNoCh.message.includes('先加入频道'));
    console.log('  ✅ 2. 未进频道时：设备列表为空，发起远控被服务端拦截');

    // 3. Alice joins Channel A, Bob joins Channel B -> strict cross-channel isolation
    chA = await createChannel(alice, '远控测试频道A');
    chB = await createChannel(bob, '远控测试频道B');
    await joinChannel(alice, chA.id);
    await joinChannel(bob, chB.id);

    const stBobBP = waitEvent(bob, 'rd:state');
    bob.emit('rd:get-state');
    const stBobB = await stBobBP;
    assert.equal(stBobB.channelId, chB.id);
    assert.equal(stBobB.hosts.length, 0, 'Channel B must NOT see RdAlice in Channel A');

    const errCrossP = waitEvent(bob, 'rd:session-error');
    bob.emit('rd:request', { targetUser: 'RdAlice' });
    const errCross = await errCrossP;
    assert.ok(errCross.message.includes('当前频道'));
    console.log('  ✅ 3. 跨频道严格隔离：频道B的 Bob 看不到也无法控制频道A的 Alice');

    // 4. Bob switches into Channel A -> immediately sees RdAlice
    const hostsAP = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout waiting for chA hosts')), 5000);
      function onH(data) {
        if (data && data.channelId === chA.id) {
          clearTimeout(timer);
          bob.off('rd:hosts', onH);
          resolve(data);
        }
      }
      bob.on('rd:hosts', onH);
    });
    await joinChannel(bob, chA.id);
    const hostsA = await hostsAP;
    assert.equal(hostsA.channelId, chA.id);
    assert.equal(hostsA.hosts.length, 1);
    assert.equal(hostsA.hosts[0].username, 'RdAlice');
    console.log('  ✅ 4. Bob 加入频道A后，仅获取到频道A内可控设备 (RdAlice)');

    // 5. Same-channel approval -> WebRTC offer flows -> Bob leaves channel -> session auto-terminates!
    const apprP = waitEvent(alice, 'rd:approval-request');
    bob.emit('rd:request', { targetUser: 'RdAlice', options: { fps: 20, maxWidth: 960 } });
    const appr = await apprP;
    assert.equal(appr.fromUser, 'RdBob');

    const sessP = waitEvent(bob, 'rd:session-created');
    const offerP = waitEvent(bob, 'rd:rtc-offer', 10000);
    alice.emit('rd:approval-response', { requestId: appr.requestId, approved: true });
    const [sess, offer] = await Promise.all([sessP, offerP]);
    assert.equal(sess.channelId, chA.id);
    assert.ok(offer.sdp?.sdp?.includes('m=video'));
    console.log('  ✅ 5. 同频道内审批通过，成功建立 WebRTC 会话并收到 Offer');

    // Bob leaves Channel A -> active remote control must terminate immediately and hosts clear!
    const endP = waitEvent(bob, 'rd:session-end');
    const clearedHostsP = waitEvent(bob, 'rd:hosts');
    bob.emit('leave-channel');
    const [endMsg, clearedHosts] = await Promise.all([endP, clearedHostsP]);
    assert.ok(endMsg.reason.includes('离开频道'));
    assert.equal(clearedHosts.hosts.length, 0);
    console.log('  ✅ 6. 离开频道时：进行中的远程控制自动断开且设备列表清空');

    // 7. Self-control inside channel works cleanly
    const selfSessP = waitEvent(alice, 'rd:session-created');
    alice.emit('rd:request', { targetUser: 'RdAlice' });
    const selfSess = await selfSessP;
    alice.emit('rd:session-end', { sessionId: selfSess.sessionId });
    console.log('  ✅ 7. 频道内自控本机免确认秒连通过');

    // Clean up prefs & test channels
    alice.emit('rd:set-pref', { enabled: false, mode: 'ask', clearPassword: true });
    await waitEvent(alice, 'rd:my-pref');
    alice.emit('delete-channel', chA.id);
    bob.emit('delete-channel', chB.id);

    console.log('\n======================================================');
    console.log('📊 频道内远程控制集成测试: 7 通过, 0 失败');
    console.log('======================================================\n');
  } finally {
    agent.kill('SIGTERM');
    alice.disconnect();
    bob.disconnect();
  }
}

run().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});

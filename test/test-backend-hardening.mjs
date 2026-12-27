import { createRequire } from 'module';
import fs from 'fs';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const require = createRequire(import.meta.url);
const { io } = require('socket.io-client');

const BASE = (process.env.MR_URL || 'https://127.0.0.1:6800').replace(/\/+$/, '');
const pidPath = new URL('../server.pid', import.meta.url);
const pidBefore = fs.existsSync(pidPath) ? fs.readFileSync(pidPath, 'utf-8').trim() : null;

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) {
    passed++;
    console.log('  ✓', msg);
  } else {
    failed++;
    console.error('  ✗ FAIL:', msg);
  }
}

function connectUser(name) {
  return new Promise((resolve, reject) => {
    const s = io(BASE, { transports: ['websocket'], rejectUnauthorized: false, reconnection: false, auth: { skipMailProvision: true } });
    const t = setTimeout(() => reject(new Error(`connect timeout for ${name}`)), 8000);
    s.once('channel-list', (list) => {
      clearTimeout(t);
      resolve({ socket: s, initialChannels: list });
    });
    s.once('connect', () => s.emit('login', name));
    s.once('connect_error', (e) => { clearTimeout(t); reject(e); });
  });
}

function waitEvent(socket, event, pred = null, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    function handler(data) {
      if (!pred || pred(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    }
    socket.on(event, handler);
  });
}

const createdChannelIds = [];
const sockets = [];

try {
  console.log('\n▶ 1. /api/health & Push API validation');
  const health = await (await fetch(`${BASE}/api/health`)).json();
  assert(health.ok === true && /^3\.\d+\.\d+$/.test(String(health.version || '')) && typeof health.memoryMB === 'number', `/api/health returns valid v3.8.2 metrics (${JSON.stringify(health)})`);

  const badHttpPush = await fetch(`${BASE}/api/push/subscribe`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'http://insecure.example/ep', keys: { p256dh: 'a', auth: 'b' }, user: 'x' }),
  });
  assert(badHttpPush.status === 400, `Push subscribe rejects non-HTTPS endpoint (status=${badHttpPush.status})`);

  const badUnsub = await fetch(`${BASE}/api/push/unsubscribe`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert(badUnsub.status === 400, `Push unsubscribe rejects missing endpoint (status=${badUnsub.status})`);

  const badNuke = await fetch(`${BASE}/api/nuke`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: 'mr-nuke-default' }),
  });
  assert(badNuke.status === 403, `/api/nuke rejects legacy default secret (status=${badNuke.status})`);

  console.log('\n▶ 2. Malformed / null payload fuzzing (server must NOT crash)');
  const uFuzz = await connectUser('HardenFuzz');
  const u1 = await connectUser('HardenA');
  const u2 = await connectUser('HardenB');
  sockets.push(uFuzz.socket, u1.socket, u2.socket);
  const userA = 'HardenA';
  const userB = 'HardenB';

  // Fuzz every socket event with null, undefined, numbers, arrays, invalid objects
  const fuzzEvents = [
    'create-channel', 'join-channel', 'direct-call-request', 'channel-pull-request',
    'direct-call-cancel', 'direct-call-reject', 'direct-call-accept',
    'create-invite', 'join-by-invite', 'kick-user', 'mute-user', 'unmute-user',
    'speaking-status', 'offer', 'answer', 'ice-candidate', 'audio-status',
    'screen-share-status', 'remote-control-request', 'remote-control-cancel-request',
    'remote-control-response', 'remote-control-stop', 'remote-control-event',
    'chat-message', 'schedule-message', 'delete-message', 'typing-status',
    'add-reaction', 'rename-channel', 'delete-channel', 'cancel-channel-delete',
  ];
  for (const ev of fuzzEvents) {
    uFuzz.socket.emit(ev, null);
    uFuzz.socket.emit(ev, undefined);
    uFuzz.socket.emit(ev, 12345);
    uFuzz.socket.emit(ev, { message: ['not-a-string'], type: 'image', emoji: '__proto__' });
  }
  await new Promise((r) => setTimeout(r, 250));
  const healthAfterFuzz = await (await fetch(`${BASE}/api/health`)).json();
  const pidAfterFuzz = fs.existsSync(pidPath) ? fs.readFileSync(pidPath, 'utf-8').trim() : null;
  assert(healthAfterFuzz.ok === true && pidAfterFuzz === pidBefore, `Server survived 124 malformed fuzz payloads without crashing (pid=${pidAfterFuzz})`);
  // Clean up any leftover HardenedSecretCh from previous interrupted run
  for (const oldCh of u1.initialChannels.filter((c) => c.name === 'HardenedSecretCh' || c.name === 'HardenedOpenCh')) {
    u1.socket.emit('delete-channel', oldCh.id);
  }

  console.log('\n▶ 3. Async scrypt password create & join + Ghost-user switch + deleteAt persistence');
  const ch1P = waitEvent(u1.socket, 'channel-created', (c) => c.name === 'HardenedSecretCh');
  u1.socket.emit('create-channel', { name: 'HardenedSecretCh', password: 'pw-xyz-123' });
  const ch1 = await ch1P;
  createdChannelIds.push(ch1.id);
  assert(ch1.hasPassword === true && ch1.owner === userA, `Created encrypted channel via async scrypt (${ch1.id})`);

  const ch2P = waitEvent(u1.socket, 'channel-created', (c) => c.name === 'HardenedOpenCh');
  u1.socket.emit('create-channel', { name: 'HardenedOpenCh' });
  const ch2 = await ch2P;
  createdChannelIds.push(ch2.id);

  // Wrong password rejected
  const wrongPwP = waitEvent(u2.socket, 'join-error');
  u2.socket.emit('join-channel', { channelId: ch1.id, password: 'wrong' });
  const wrongErr = await wrongPwP;
  assert(wrongErr === '密码错误', `Wrong password rejected via async scrypt (${wrongErr})`);

  // UserA joins ch1 with right password
  const joinCh1P = waitEvent(u1.socket, 'room-users');
  u1.socket.emit('join-channel', { channelId: ch1.id, password: 'pw-xyz-123' });
  await joinCh1P;

  // UserA directly switches to ch2 WITHOUT leave-channel -> ch1 must drop UserA & schedule deleteAt!
  const ch1EmptyUpdateP = waitEvent(u1.socket, 'channel-updated', (c) => c && c.id === ch1.id && c.users.length === 0);
  const joinCh2P = waitEvent(u1.socket, 'room-users');
  u1.socket.emit('join-channel', { channelId: ch2.id });
  const [ch1AfterSwitch] = await Promise.all([ch1EmptyUpdateP, joinCh2P]);
  assert(
    ch1AfterSwitch.users.length === 0 && ch1AfterSwitch.pendingDelete === true && typeof ch1AfterSwitch.deleteAt === 'number' && ch1AfterSwitch.deleteAt > Date.now(),
    `Direct channel switch auto-leaves old channel (zero ghost user) and sets deleteAt (${JSON.stringify({ users: ch1AfterSwitch.users, pendingDelete: ch1AfterSwitch.pendingDelete, deleteAt: ch1AfterSwitch.deleteAt })})`
  );

  // Brand-new login must also receive deleteAt in channel-list!
  const u3 = await connectUser('HardenObserver');
  sockets.push(u3.socket);
  const ch1InList = u3.initialChannels.find((c) => c.id === ch1.id);
  assert(Boolean(ch1InList && ch1InList.pendingDelete && typeof ch1InList.deleteAt === 'number' && ch1InList.deleteAt > Date.now()), `New login receives channel-list with preserved deleteAt (${JSON.stringify(ch1InList)})`);

  console.log('\n▶ 4. Cross-channel WebRTC signaling isolation');
  // UserB joins ch1, UserA is in ch2 -> UserA emits offer { to: UserB } -> UserB MUST NOT receive it
  const bJoinCh1P = waitEvent(u2.socket, 'room-users');
  u2.socket.emit('join-channel', { channelId: ch1.id, password: 'pw-xyz-123' });
  await bJoinCh1P;

  let leakedOffer = false;
  u2.socket.on('offer', () => { leakedOffer = true; });
  u1.socket.emit('offer', { to: userB, sdp: 'fake-sdp' });
  await new Promise((r) => setTimeout(r, 200));
  assert(!leakedOffer, `WebRTC offer from ch2 to ch1 user is strictly blocked (cross-channel isolation)`);

  console.log('\n▶ 5. Chat message field whitelist & add-reaction prototype pollution defense');
  const msgP = waitEvent(u1.socket, 'chat-message', (m) => m.message === 'clean-msg');
  u1.socket.emit('chat-message', { message: 'clean-msg', type: 'text', user: 'SpoofedAdmin', injectedEvil: 'xss', tts: true });
  const receivedMsg = await msgP;
  assert(
    receivedMsg.user === userA && receivedMsg.injectedEvil === undefined && receivedMsg.tts === true && typeof receivedMsg.id === 'string',
    `Chat message strips unauthorized fields & enforces server username (${JSON.stringify(receivedMsg)})`
  );

  // Prototype pollution attempts on add-reaction
  let badReactBroadcast = false;
  const reactListener = (r) => {
    if (r.msgId === receivedMsg.id && (Object.prototype.hasOwnProperty.call(r.reactions, '__proto__') || Object.prototype.hasOwnProperty.call(r.reactions, 'constructor'))) {
      badReactBroadcast = true;
    }
  };
  u1.socket.on('reaction-updated', reactListener);
  u1.socket.emit('add-reaction', { msgId: receivedMsg.id, emoji: '__proto__' });
  u1.socket.emit('add-reaction', { msgId: receivedMsg.id, emoji: 'constructor' });
  const goodReactP = waitEvent(u1.socket, 'reaction-updated', (r) => r.msgId === receivedMsg.id && Array.isArray(r.reactions['👍']));
  u1.socket.emit('add-reaction', { msgId: receivedMsg.id, emoji: '👍' });
  const goodReact = await goodReactP;
  assert(!badReactBroadcast && goodReact.reactions['👍'].includes(userA), `add-reaction blocks __proto__/constructor while allowing valid emoji 👍`);

  console.log('\n▶ 6. kick-user complete cleanup (owner receives user-disconnected + screenShare cleared)');
  // Move UserB into ch2 (owned by UserA), UserB starts screen share, UserA kicks UserB
  const bJoinCh2P = waitEvent(u2.socket, 'room-users');
  u2.socket.emit('join-channel', { channelId: ch2.id });
  await bJoinCh2P;
  u2.socket.emit('screen-share-status', { sharing: true, surface: 'browser' });
  await new Promise((r) => setTimeout(r, 120));

  const ownerGotDisconnectP = waitEvent(u1.socket, 'user-disconnected', (who) => who === userB);
  const bGotKickedP = waitEvent(u2.socket, 'kicked');
  u1.socket.emit('kick-user', { channelId: ch2.id, targetUser: userB });
  await Promise.all([ownerGotDisconnectP, bGotKickedP]);
  assert(true, `kick-user notifies both kicked user and channel owner (user-disconnected)`);

  // Verify UserB's stale screenShare status was cleared when UserB re-joins ch2
  const bRejoinP = waitEvent(u2.socket, 'room-users');
  u2.socket.emit('join-channel', { channelId: ch2.id });
  await bRejoinP;
  const obsJoinCh2P = waitEvent(u3.socket, 'room-users');
  u3.socket.emit('join-channel', { channelId: ch2.id });
  const obsRoomUsers = await obsJoinCh2P;
  const bState = obsRoomUsers.find((u) => u.name === userB);
  assert(bState && bState.screenSharing === false, `kick-user cleared stale screenSharing state (${JSON.stringify(bState)})`);

  console.log('\n▶ 7. rename-channel: owner & in-channel member succeed, outsider & >30 chars return rename-channel-error');
  // UserB is currently in ch2 (owned by UserA) -> allowed to rename
  const bRenameP = waitEvent(u1.socket, 'channel-updated', (c) => c && c.id === ch2.id && c.name === 'RenamedByMember');
  const bRenameOkP = waitEvent(u2.socket, 'rename-channel-ok', (d) => d && d.name === 'RenamedByMember');
  u2.socket.emit('rename-channel', ch2.id, 'RenamedByMember');
  await Promise.all([bRenameP, bRenameOkP]);
  assert(true, `In-channel non-owner member can rename channel and receives rename-channel-ok`);

  // UserC leaves ch2 -> outsider trying to rename ch2 must receive rename-channel-error
  u3.socket.emit('leave-channel');
  await new Promise((r) => setTimeout(r, 120));
  const outErrP = waitEvent(u3.socket, 'rename-channel-error');
  u3.socket.emit('rename-channel', ch2.id, 'OutsiderHijack');
  const outErr = await outErrP;
  assert(typeof outErr === 'string' && outErr.includes('仅频道房主或频道内成员'), `Outsider rename rejected with explicit rename-channel-error (${outErr})`);

  // Over-long name (>30 chars) rejected with explicit error
  const longErrP = waitEvent(u1.socket, 'rename-channel-error');
  u1.socket.emit('rename-channel', ch2.id, 'A'.repeat(35));
  const longErr = await longErrP;
  assert(typeof longErr === 'string' && longErr.includes('30'), `Over-30-char rename rejected with explicit error (${longErr})`);

  // Cleanup test channels
  for (const cid of createdChannelIds) {
    u1.socket.emit('delete-channel', cid);
  }
  await new Promise((r) => setTimeout(r, 200));

  console.log(`\n══════════════════════════════════════════`);
  console.log(`BACKEND HARDENING 6800 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  for (const s of sockets) {
    try { s.disconnect(); } catch (_) {}
  }
}

/**
 * Meeting Room 自动化测试套件
 * 
 * 运行方式: npm test
 * 要求: 服务器必须在 localhost:6800 运行
 */

const { io } = require('socket.io-client');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const URL = 'https://localhost:6800';
let passed = 0, failed = 0, total = 0;
const failures = [];

// ─── 工具函数 ───

function connect(name) {
  return new Promise((resolve, reject) => {
    const s = io(URL, {
      rejectUnauthorized: false,
      transports: ['websocket', 'polling'],
      timeout: 5000
    });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
    setTimeout(() => reject(new Error('连接超时')), 5000);
  });
}

function waitFor(s, event, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待 ${event} 超时`)), timeout);
    s.once(event, (data) => { clearTimeout(timer); resolve(data); });
  });
}

// noEvent：在 timeout 内确认"没有收到匹配的事件"。
// predicate 可选：只对匹配的事件判负。用例之间可能残留同事件名的其他数据
// （例如 mute-user 是频道广播，Bob 的事件 Alice 也会收到），不加谓词会误判。
function noEvent(s, event, predicate, timeout = 1500) {
  return new Promise((resolve) => {
    const handler = (data) => {
      if (predicate && !predicate(data)) return; // 不匹配的事件忽略，继续等
      clearTimeout(timer);
      s.off(event, handler);
      resolve(false);
    };
    const timer = setTimeout(() => { s.off(event, handler); resolve(true); }, timeout);
    s.on(event, handler);
  });
}

function ok(name) { total++; passed++; console.log(`  ✅ ${name}`); }
function fail(name, reason) { total++; failed++; failures.push({ name, reason }); console.log(`  ❌ ${name}: ${reason}`); }
function section(title) { console.log(`\n${title}`); }

// ─── 测试用例 ───

async function runTests() {
  console.log('\n🧪 Meeting Room 自动化测试\n' + '='.repeat(50));

  // ─────────────────────────────────────
  // 1. 服务器连接
  // ─────────────────────────────────────
  section('📡 1. 服务器连接');

  let alice, bob, charlie;
  try {
    alice = await connect('Alice');
    ok('用户 Alice 连接成功');
  } catch (e) {
    fail('用户 Alice 连接', e.message);
    printResults();
    process.exit(1);
  }

  try {
    bob = await connect('Bob');
    ok('用户 Bob 连接成功');
  } catch (e) {
    fail('用户 Bob 连接', e.message);
    alice.disconnect();
    printResults();
    process.exit(1);
  }

  try {
    charlie = await connect('Charlie');
    ok('用户 Charlie 连接成功');
  } catch (e) {
    fail('用户 Charlie 连接', e.message);
    alice.disconnect(); bob.disconnect();
    printResults();
    process.exit(1);
  }

  // ─────────────────────────────────────
  // 2. 用户登录
  // ─────────────────────────────────────
  section('👤 2. 用户登录');

  try {
    const ch = waitFor(alice, 'channel-list');
    alice.emit('login', 'Alice');
    const list = await ch;
    ok(`Alice 登录成功，收到 ${list.length} 个频道`);
  } catch (e) { fail('Alice 登录', e.message); }

  try {
    const ch = waitFor(bob, 'channel-list');
    bob.emit('login', 'Bob');
    await ch;
    ok('Bob 登录成功');
  } catch (e) { fail('Bob 登录', e.message); }

  try {
    const ch = waitFor(charlie, 'channel-list');
    charlie.emit('login', 'Charlie');
    await ch;
    ok('Charlie 登录成功');
  } catch (e) { fail('Charlie 登录', e.message); }

  // ─────────────────────────────────────
  // 3. 创建频道
  // ─────────────────────────────────────
  section('📺 3. 创建频道');

  let publicChannelId, privateChannelId, legalChannelId;
  const createdChannelIds = []; // 记录所有创建的频道ID用于清理

  try {
    const created = waitFor(alice, 'channel-created');
    alice.emit('create-channel', { name: '公共测试频道', password: null });
    const ch = await created;
    publicChannelId = ch.id;
    createdChannelIds.push(ch.id);
    if (ch.name === '公共测试频道' && !ch.hasPassword) {
      ok(`创建公共频道 "${ch.name}" (id: ${ch.id})`);
    } else {
      fail('创建公共频道', `名称或密码标记异常: name=${ch.name}, hasPassword=${ch.hasPassword}`);
    }
  } catch (e) { fail('创建公共频道', e.message); }

  try {
    const created = waitFor(alice, 'channel-created');
    alice.emit('create-channel', { name: '私密测试频道', password: 'pass123' });
    const ch = await created;
    privateChannelId = ch.id;
    createdChannelIds.push(ch.id);
    if (ch.name === '私密测试频道' && ch.hasPassword) {
      ok(`创建私密频道 "${ch.name}" (hasPassword: ${ch.hasPassword})`);
    } else {
      fail('创建私密频道', `名称或密码标记异常`);
    }
  } catch (e) { fail('创建私密频道', e.message); }

  // ─────────────────────────────────────
  // 4. 频道名验证
  // ─────────────────────────────────────
  section('✏️ 4. 频道名验证');

  // 空名称
  try {
    alice.emit('create-channel', { name: '   ', password: null });
    const rejected = await noEvent(alice, 'channel-created');
    if (rejected) ok('空名称被正确拒绝');
    else fail('空名称验证', '空名称频道被创建了');
  } catch (e) { fail('空名称验证', e.message); }

  // 超长名称
  try {
    alice.emit('create-channel', { name: 'a'.repeat(31), password: null });
    const rejected = await noEvent(alice, 'channel-created');
    if (rejected) ok('超长名称(>30字符)被正确拒绝');
    else fail('超长名称验证', '超长名称频道被创建了');
  } catch (e) { fail('超长名称验证', e.message); }

  // 合法名称
  try {
    const created = waitFor(alice, 'channel-created');
    alice.emit('create-channel', { name: '合法频道', password: null });
    const ch = await created;
    legalChannelId = ch.id;
    createdChannelIds.push(ch.id);
    if (ch.name === '合法频道') ok('合法名称(30字符内)创建成功');
    else fail('合法名称创建', '名称不匹配');
  } catch (e) { fail('合法名称创建', e.message); }

  // ─────────────────────────────────────
  // 5. 加入公共频道
  // ─────────────────────────────────────
  section('🚪 5. 加入公共频道');

  try {
    const users = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: publicChannelId });
    const u = await users;
    ok(`Bob 加入公共频道，房间内 ${u.length} 人`);
  } catch (e) { fail('Bob 加入公共频道', e.message); }

  // ─────────────────────────────────────
  // 6. 密码频道验证
  // ─────────────────────────────────────
  section('🔐 6. 密码频道验证');

  // 错误密码
  try {
    const err = waitFor(bob, 'join-error');
    bob.emit('leave-channel');
    await new Promise(r => setTimeout(r, 300));
    bob.emit('join-channel', { channelId: privateChannelId, password: 'wrong' });
    const msg = await err;
    if (msg.includes('密码')) ok(`错误密码被拒绝: "${msg}"`);
    else fail('错误密码拒绝', `返回消息: ${msg}`);
  } catch (e) { fail('错误密码拒绝', e.message); }

  // 正确密码
  try {
    // 重新登录获取最新频道列表
    const chList = waitFor(bob, 'channel-list');
    bob.emit('login', 'Bob');
    await chList;
    await new Promise(r => setTimeout(r, 300));

    const users = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    const u = await users;
    ok(`Bob 用正确密码加入私密频道，房间内 ${u.length} 人`);
  } catch (e) { fail('正确密码加入', e.message); }

  // ─────────────────────────────────────
  // 7. 聊天消息
  // ─────────────────────────────────────
  section('💬 7. 聊天消息');

  // Alice 也加入私密频道
  try {
    alice.emit('leave-channel');
    await new Promise(r => setTimeout(r, 300));
    const users = waitFor(alice, 'room-users');
    alice.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    await users;
    await new Promise(r => setTimeout(r, 300));
    ok('Alice 加入私密频道准备聊天测试');
  } catch (e) { fail('Alice 加入私密频道', e.message); }

  // 发送消息
  try {
    const aliceMsg = waitFor(alice, 'chat-message');
    bob.emit('chat-message', { message: '你好 Alice！', user: 'Bob' });
    const msg = await aliceMsg;
    if (msg.message === '你好 Alice！' && msg.user === 'Bob') {
      ok(`消息收发正常: "${msg.message}" (from: ${msg.user})`);
    } else {
      fail('消息收发', `内容不匹配: ${JSON.stringify(msg)}`);
    }
  } catch (e) { fail('消息收发', e.message); }

  // ─────────────────────────────────────
  // 8. 安全: 消息伪造防护
  // ─────────────────────────────────────
  section('🛡️ 8. 安全: 消息伪造防护');

  try {
    const msg = waitFor(alice, 'chat-message');
    bob.emit('chat-message', { message: '伪造消息', user: 'Alice' }); // Bob 冒充 Alice
    const received = await msg;
    if (received.user === 'Bob') {
      ok(`消息伪造被拦截: Bob 冒充 Alice → user 仍为 "${received.user}"`);
    } else {
      fail('消息伪造防护', `user 被覆盖为 ${received.user}`);
    }
  } catch (e) { fail('消息伪造防护', e.message); }

  // ─────────────────────────────────────
  // 9. 安全: WebRTC 信令 from 伪造防护
  // ─────────────────────────────────────
  section('📡 9. 安全: WebRTC 信令 from 伪造防护');

  try {
    const offer = waitFor(bob, 'offer');
    alice.emit('offer', { from: 'Eve', sdp: 'fake-sdp' });
    const data = await offer;
    if (data.from === 'Alice') {
      ok(`offer from 伪造被拦截: 实际 from="${data.from}"`);
    } else {
      fail('offer from 伪造防护', `from 为 "${data.from}"`);
    }
  } catch (e) { fail('offer from 伪造防护', e.message); }

  try {
    const answer = waitFor(alice, 'answer');
    bob.emit('answer', { from: 'Eve', sdp: 'fake-sdp' });
    const data = await answer;
    if (data.from === 'Bob') {
      ok(`answer from 伪造被拦截: 实际 from="${data.from}"`);
    } else {
      fail('answer from 伪造防护', `from 为 "${data.from}"`);
    }
  } catch (e) { fail('answer from 伪造防护', e.message); }

  // ─────────────────────────────────────
  // 10. 频道列表同步
  // ─────────────────────────────────────
  section('📋 10. 频道列表同步');

  try {
    const ch = waitFor(charlie, 'channel-list');
    charlie.emit('login', 'Charlie');
    const list = await ch;
    const hasPublic = list.some(c => c.name === '公共测试频道');
    const hasPrivate = list.some(c => c.name === '私密测试频道');
    const hasPwd = list.find(c => c.name === '私密测试频道');
    if (hasPublic && hasPrivate) {
      ok(`频道列表同步正常: ${list.length} 个频道，密码标记: ${hasPwd?.hasPassword}`);
    } else {
      fail('频道列表同步', `公共=${hasPublic}, 私密=${hasPrivate}`);
    }
  } catch (e) { fail('频道列表同步', e.message); }

  // ─────────────────────────────────────
  // 11. 离开频道通知
  // ─────────────────────────────────────
  section('👋 11. 离开频道通知');

  try {
    const disconnect = waitFor(alice, 'user-disconnected');
    bob.emit('leave-channel');
    const who = await disconnect;
    if (who === 'Bob') ok(`离开通知正常: Alice 收到 "${who}" 离开`);
    else fail('离开通知', `收到 ${who} 而非 Bob`);
  } catch (e) { fail('离开通知', e.message); }

  // ─────────────────────────────────────
  // 12. 用户加入通知
  // ─────────────────────────────────────
  section('🔔 12. 用户加入通知');

  try {
    const connected = waitFor(alice, 'user-connected');
    const bobUsers = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    const who = await connected;
    await bobUsers;
    // v2.1+ user-connected 发送 { name, ip } 对象，向前兼容字符串
    const whoName = typeof who === 'string' ? who : (who && who.name);
    if (whoName === 'Bob') ok(`加入通知正常: Alice 收到 "${whoName}" 加入`);
    else fail('加入通知', `收到 ${JSON.stringify(who)} 而非 Bob`);
  } catch (e) { fail('加入通知', e.message); }

  // ─────────────────────────────────────
  // 13. 多用户同频道
  // ─────────────────────────────────────
  section('👥 13. 多用户同频道');

  try {
    const users = waitFor(charlie, 'room-users');
    charlie.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    const u = await users;
    // room-users 返回已在房间的其他用户（不含自己），3人频道中新加入者收到2人
    if (u.length >= 2) ok(`三人同频道: Charlie 收到 ${u.length} 个其他用户`);
    else fail('三人同频道', `只有 ${u.length} 个其他用户`);
  } catch (e) { fail('三人同频道', e.message); }

  // ─────────────────────────────────────
  // 14. 麦克风 & 扬声器状态
  // ─────────────────────────────────────
  section('🎤 14. 麦克风 & 扬声器状态');

  // 麦克风开启通知
  try {
    const status = waitFor(bob, 'audio-status');
    alice.emit('audio-status', { enabled: true });
    const data = await status;
    if (data.user === 'Alice' && data.enabled === true) {
      ok(`麦克风开启通知: Alice → enabled=${data.enabled}`);
    } else {
      fail('麦克风开启通知', `user=${data.user}, enabled=${data.enabled}`);
    }
  } catch (e) { fail('麦克风开启通知', e.message); }

  // 麦克风关闭通知
  try {
    const status = waitFor(bob, 'audio-status');
    alice.emit('audio-status', { enabled: false });
    const data = await status;
    if (data.user === 'Alice' && data.enabled === false) {
      ok(`麦克风关闭通知: Alice → enabled=${data.enabled}`);
    } else {
      fail('麦克风关闭通知', `user=${data.user}, enabled=${data.enabled}`);
    }
  } catch (e) { fail('麦克风关闭通知', e.message); }

  // 麦克风状态伪造防护
  try {
    const status = waitFor(alice, 'audio-status');
    bob.emit('audio-status', { user: 'Alice', enabled: true }); // Bob 冒充 Alice
    const data = await status;
    if (data.user === 'Bob') {
      ok(`麦克风状态伪造被拦截: Bob 冒充 Alice → user 仍为 "${data.user}"`);
    } else {
      fail('麦克风状态伪造防护', `user 被覆盖为 ${data.user}`);
    }
  } catch (e) { fail('麦克风状态伪造防护', e.message); }

  // 说话状态通知
  try {
    const speaking = waitFor(bob, 'speaking-status');
    alice.emit('speaking-status', { speaking: true });
    const data = await speaking;
    if (data.user === 'Alice' && data.speaking === true) {
      ok(`说话状态通知: Alice → speaking=${data.speaking}`);
    } else {
      fail('说话状态通知', `user=${data.user}, speaking=${data.speaking}`);
    }
  } catch (e) { fail('说话状态通知', e.message); }

  // 停止说话通知
  try {
    const speaking = waitFor(bob, 'speaking-status');
    alice.emit('speaking-status', { speaking: false });
    const data = await speaking;
    if (data.user === 'Alice' && data.speaking === false) {
      ok(`停止说话通知: Alice → speaking=${data.speaking}`);
    } else {
      fail('停止说话通知', `user=${data.user}, speaking=${data.speaking}`);
    }
  } catch (e) { fail('停止说话通知', e.message); }

  // ─────────────────────────────────────
  // 15. 屏幕共享状态
  // ─────────────────────────────────────
  section('🖥️ 15. 屏幕共享状态');

  // 开始屏幕共享
  try {
    const status = waitFor(bob, 'screen-share-status');
    alice.emit('screen-share-status', { user: 'Alice', sharing: true });
    const data = await status;
    if (data.user === 'Alice' && data.sharing === true) {
      ok(`屏幕共享开启: Alice → sharing=${data.sharing}`);
    } else {
      fail('屏幕共享开启', `user=${data.user}, sharing=${data.sharing}`);
    }
  } catch (e) { fail('屏幕共享开启', e.message); }

  // 停止屏幕共享
  try {
    const status = waitFor(bob, 'screen-share-status');
    alice.emit('screen-share-status', { user: 'Alice', sharing: false });
    const data = await status;
    if (data.user === 'Alice' && data.sharing === false) {
      ok(`屏幕共享停止: Alice → sharing=${data.sharing}`);
    } else {
      fail('屏幕共享停止', `user=${data.user}, sharing=${data.sharing}`);
    }
  } catch (e) { fail('屏幕共享停止', e.message); }

  // 屏幕共享用户伪造防护
  try {
    const status = waitFor(alice, 'screen-share-status');
    bob.emit('screen-share-status', { user: 'Alice', sharing: true }); // Bob 冒充 Alice
    const data = await status;
    if (data.user === 'Bob') {
      ok(`屏幕共享伪造被拦截: Bob 冒充 Alice → user 仍为 "${data.user}"`);
    } else {
      fail('屏幕共享伪造防护', `user 被覆盖为 ${data.user}`);
    }
  } catch (e) { fail('屏幕共享伪造防护', e.message); }

  // ─────────────────────────────────────
  // 16. 频道管理员静音功能
  // ─────────────────────────────────────
  section('🔇 16. 频道管理员静音');

  // Alice 是频道创建者，尝试静音 Bob
  try {
    const muted = waitFor(bob, 'user-muted');
    alice.emit('mute-user', { channelId: privateChannelId, targetUser: 'Bob' });
    const data = await muted;
    if (data.user === 'Bob' && data.muted === true) {
      ok(`管理员静音: Alice 静音 Bob → muted=${data.muted}`);
    } else {
      fail('管理员静音', `user=${data.user}, muted=${data.muted}`);
    }
  } catch (e) { fail('管理员静音', e.message); }

  // 取消静音
  try {
    const unmuted = waitFor(bob, 'user-muted');
    alice.emit('unmute-user', { channelId: privateChannelId, targetUser: 'Bob' });
    const data = await unmuted;
    if (data.user === 'Bob' && data.muted === false) {
      ok(`取消静音: Alice 取消静音 Bob → muted=${data.muted}`);
    } else {
      fail('取消静音', `user=${data.user}, muted=${data.muted}`);
    }
  } catch (e) { fail('取消静音', e.message); }

  // 非管理员不能静音
  // BUGFIX: 无谓词过滤时此用例与前面用例有时序依赖 — mute-user 是频道广播
  // （Bob 的事件 Alice 也会收到），若前面"取消静音"的 user-muted{Bob,false}
  // 事件晚到，noEvent 会误判 Alice 被静音 → 测试失败。
  // 修复：谓词只匹配 Alice 被静音（user==='Alice' && muted===true），跨用例事件完全忽略。
  try {
    bob.emit('mute-user', { channelId: privateChannelId, targetUser: 'Alice' }); // Bob 尝试静音 Alice
    const rejected = await noEvent(alice, 'user-muted',
      (d) => d && d.user === 'Alice' && d.muted === true);
    if (rejected) ok('非管理员静音被拒绝');
    else fail('非管理员静音', '非管理员成功静音了别人');
  } catch (e) { fail('非管理员静音', e.message); }

  // ─────────────────────────────────────
  // 17. 踢人权限
  // ─────────────────────────────────────
  section('🚪 17. 踢人权限');

  // 非房主踢人应被拒绝
  try {
    charlie.emit('kick-user', { channelId: privateChannelId, targetUser: 'Alice' });
    const rejected = await noEvent(alice, 'kicked');
    if (rejected) ok('非房主踢人被拒绝: Charlie 尝试踢 Alice 无 kicked');
    else fail('非房主踢人', '非房主成功踢出了房主');
  } catch (e) { fail('非房主踢人', e.message); }

  // 房主踢人：Bob 被 Alice 踢出，频道内广播 user-disconnected
  try {
    const kicked = waitFor(bob, 'kicked');
    const gone = waitFor(charlie, 'user-disconnected');
    alice.emit('kick-user', { channelId: privateChannelId, targetUser: 'Bob' });
    const k = await kicked;
    const g = await gone;
    if (k.channel === '私密测试频道' && g === 'Bob') {
      ok('房主踢人: Alice 踢出 Bob → Bob 收 kicked, 频道内广播 user-disconnected');
    } else {
      fail('房主踢人', `kicked=${JSON.stringify(k)}, user-disconnected=${g}`);
    }
  } catch (e) { fail('房主踢人', e.message); }

  // Bob 重新加入，恢复状态供后续测试
  try {
    const users = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    await users;
    await new Promise(r => setTimeout(r, 300));
    ok('Bob 重新加入私密频道');
  } catch (e) { fail('Bob 重新加入', e.message); }

  // ─────────────────────────────────────
  // 18. 频道重命名权限
  // ─────────────────────────────────────
  section('✏️ 18. 频道重命名权限');

  // 非房主重命名被拒绝
  try {
    charlie.emit('rename-channel', privateChannelId, '非法改名');
    const rejected = await noEvent(alice, 'channel-updated');
    if (rejected) ok('非房主重命名被拒绝');
    else fail('非房主重命名', '非房主成功重命名了频道');
  } catch (e) { fail('非房主重命名', e.message); }

  // 房主重命名成功，所有用户收到 channel-updated
  try {
    const updated = waitFor(charlie, 'channel-updated');
    alice.emit('rename-channel', privateChannelId, '私密改名频道');
    const ch = await updated;
    if (ch.id === privateChannelId && ch.name === '私密改名频道') {
      ok('房主重命名: 频道改名为 "私密改名频道" 并广播 channel-updated');
    } else {
      fail('房主重命名', `id=${ch.id}, name=${ch.name}`);
    }
  } catch (e) { fail('房主重命名', e.message); }

  // 改回原名（保持后续测试一致性）
  try {
    const updated = waitFor(charlie, 'channel-updated');
    alice.emit('rename-channel', privateChannelId, '私密测试频道');
    await updated;
    ok('频道名恢复为 "私密测试频道"');
  } catch (e) { fail('频道名恢复', e.message); }

  // ─────────────────────────────────────
  // 19. 频道删除权限
  // ─────────────────────────────────────
  section('🗑️ 19. 频道删除权限');

  // 非房主删除被拒绝
  try {
    charlie.emit('delete-channel', privateChannelId);
    const rejected = await noEvent(alice, 'channel-removed');
    if (rejected) ok('非房主删除频道被拒绝');
    else fail('非房主删除频道', '非房主成功删除了频道');
  } catch (e) { fail('非房主删除频道', e.message); }

  // ─────────────────────────────────────
  // 19.5 频道取消自动删除（M40 v2.36）
  // ─────────────────────────────────────
  section('⏱️ 19.5 频道取消自动删除');

  // 频道空闲 → 触发自动删除计时（pendingDelete: true）
  try {
    // 用 legalChannelId（Alice 是房主），先让 Alice 加入再离开
    const joined = waitFor(alice, 'room-users');
    alice.emit('join-channel', { channelId: legalChannelId, password: '' });
    await joined;
    await new Promise(r => setTimeout(r, 200)); // 等 join 广播消化
    const pending = waitFor(alice, 'channel-updated');
    alice.emit('leave-channel');
    const upd = await pending;
    if (upd.pendingDelete === true) ok('频道空闲: channel-updated pendingDelete=true');
    else fail('自动删除触发', `pendingDelete=${upd.pendingDelete}`);
  } catch (e) { fail('自动删除触发', e.message); }

  // 房主主动取消 → pendingDelete: false
  try {
    const cancelled = waitFor(alice, 'channel-delete-cancelled');
    const updated = waitFor(alice, 'channel-updated');
    alice.emit('cancel-channel-delete', legalChannelId);
    const c = await cancelled;
    const u = await updated;
    if (c === legalChannelId && u.pendingDelete === false) ok('房主取消自动删除: channel-delete-cancelled + pendingDelete=false');
    else fail('取消自动删除', `cancelled=${c}, pendingDelete=${u.pendingDelete}`);
  } catch (e) { fail('取消自动删除', e.message); }

  // 非房主取消被拒绝
  try {
    // 重新触发删除计时器（Alice 离开）
    const joined = waitFor(alice, 'room-users');
    alice.emit('join-channel', { channelId: legalChannelId, password: '' });
    await joined;
    await new Promise(r => setTimeout(r, 200));
    const pending = waitFor(alice, 'channel-updated');
    alice.emit('leave-channel');
    await pending;
    // Bob 尝试取消（非房主）→ 不应有广播
    bob.emit('cancel-channel-delete', legalChannelId);
    const rejected = await noEvent(bob, 'channel-delete-cancelled', 1200);
    if (rejected) ok('非房主取消被拒绝: Bob 无法取消自动删除');
    else fail('非房主取消', '非房主成功取消了自动删除');
    // 恢复 Alice 回私密频道（后续测试依赖她在私密频道）
    const backP = waitFor(alice, 'room-users');
    alice.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    await backP;
    await new Promise(r => setTimeout(r, 200));
  } catch (e) { fail('非房主取消', e.message); }

  // ─────────────────────────────────────
  // 20. 消息撤回权限
  // ─────────────────────────────────────
  section('↩️ 20. 消息撤回权限');

  let recallMsgId;
  // Bob 发一条待撤回消息
  try {
    const echoed = waitFor(bob, 'chat-message');
    bob.emit('chat-message', { message: '待撤回消息' });
    const msg = await echoed;
    recallMsgId = msg.id;
    if (recallMsgId) ok(`Bob 发送消息成功 (id: ${recallMsgId})`);
    else fail('发送消息', '回显消息缺少 id');
  } catch (e) { fail('发送消息', e.message); }

  // 第三者撤回被拒绝
  try {
    charlie.emit('delete-message', recallMsgId);
    const rejected = await noEvent(alice, 'message-deleted');
    if (rejected) ok('第三者撤回被拒绝: Charlie 无法撤回 Bob 的消息');
    else fail('第三者撤回', 'Charlie 成功撤回了 Bob 的消息');
  } catch (e) { fail('第三者撤回', e.message); }

  // 作者自己撤回成功
  try {
    const deleted = waitFor(charlie, 'message-deleted');
    bob.emit('delete-message', recallMsgId);
    const msgId = await deleted;
    if (msgId === recallMsgId) ok('作者撤回成功: Bob 撤回自己的消息 → message-deleted 广播');
    else fail('作者撤回', `收到 id=${msgId}`);
  } catch (e) { fail('作者撤回', e.message); }

  // ─────────────────────────────────────
  // 21. 全局在线列表 (v2.1)
  // ─────────────────────────────────────
  section('🌐 21. 全局在线列表');

  try {
    const dave = await connect('Dave');
    const online = waitFor(dave, 'online-users');
    const announced = waitFor(alice, 'user-online');
    dave.emit('login', 'Dave');
    const users = await online;
    const a = await announced;
    const names = users.map(u => u.name);
    if (a.name === 'Dave' && names.includes('Alice') && names.includes('Dave')) {
      ok(`Dave 登录: online-users 含 ${names.length} 人, Alice 收到 user-online`);
    } else {
      fail('全局在线列表', `online=${JSON.stringify(names)}, user-online=${JSON.stringify(a)}`);
    }
    // Dave 断开 → 其他人收到 user-offline
    const gone = waitFor(alice, 'user-offline');
    dave.disconnect();
    const off = await gone;
    if (off.name === 'Dave') ok('Dave 断开: Alice 收到 user-offline');
    else fail('user-offline', `收到 ${JSON.stringify(off)}`);
  } catch (e) { fail('全局在线列表', e.message); }

  // ─────────────────────────────────────
  // 22. 表情反应
  // ─────────────────────────────────────
  section('😀 22. 表情反应');

  let reactionMsgId;
  try {
    const echoed = waitFor(bob, 'chat-message');
    bob.emit('chat-message', { message: '这条要有表情' });
    const msg = await echoed;
    reactionMsgId = msg.id;
    ok('Bob 发送待反应消息');
  } catch (e) { fail('发送待反应消息', e.message); }

  // 添加反应
  try {
    const reacted = waitFor(alice, 'reaction-updated');
    bob.emit('add-reaction', { msgId: reactionMsgId, emoji: '👍' });
    const data = await reacted;
    const users = (data.reactions['👍'] || []);
    if (data.msgId === reactionMsgId && users.includes('Bob')) {
      ok('添加反应: 👍 → [Bob]');
    } else {
      fail('添加反应', `reactions=${JSON.stringify(data.reactions)}`);
    }
  } catch (e) { fail('添加反应', e.message); }

  // 再次点击取消反应（toggle）
  try {
    const reacted = waitFor(alice, 'reaction-updated');
    bob.emit('add-reaction', { msgId: reactionMsgId, emoji: '👍' });
    const data = await reacted;
    if (!data.reactions['👍']) {
      ok('取消反应: 再次点击 👍 已移除');
    } else {
      fail('取消反应', `reactions=${JSON.stringify(data.reactions)}`);
    }
  } catch (e) { fail('取消反应', e.message); }

  // ─────────────────────────────────────
  // 23. 输入状态
  // ─────────────────────────────────────
  section('⌨️ 23. 输入状态');

  // 输入中广播
  try {
    const typing = waitFor(alice, 'typing-users');
    bob.emit('typing-status', { typing: true });
    const list = await typing;
    if (Array.isArray(list) && list.includes('Bob')) {
      ok('输入状态: Bob 输入中 → typing-users [Bob]');
    } else {
      fail('输入状态', `typing-users=${JSON.stringify(list)}`);
    }
  } catch (e) { fail('输入状态', e.message); }

  // 停止输入
  try {
    const typing = waitFor(alice, 'typing-users');
    bob.emit('typing-status', { typing: false });
    const list = await typing;
    if (Array.isArray(list) && !list.includes('Bob')) {
      ok('停止输入: typing-users 移除 Bob');
    } else {
      fail('停止输入', `typing-users=${JSON.stringify(list)}`);
    }
  } catch (e) { fail('停止输入', e.message); }

  // 3 秒自动清除（不手动停止）
  try {
    bob.emit('typing-status', { typing: true });
    await new Promise(r => setTimeout(r, 100));
    const typing = waitFor(alice, 'typing-users', 5000);
    const list = await typing;
    if (Array.isArray(list) && !list.includes('Bob')) {
      ok('3秒自动清除: 未手动停止, typing-users 自动移除 Bob');
    } else {
      fail('3秒自动清除', `typing-users=${JSON.stringify(list)}`);
    }
  } catch (e) { fail('3秒自动清除', e.message); }

  // ─────────────────────────────────────
  // 24. 邀请链接
  // ─────────────────────────────────────
  section('🔗 24. 邀请链接');

  let inviteToken;
  // 房主生成邀请（限 1 次使用）
  try {
    const created = waitFor(alice, 'invite-created');
    alice.emit('create-invite', { channelId: privateChannelId, maxUses: 1 });
    const inv = await created;
    inviteToken = inv.token;
    if (inviteToken && inv.channelId === privateChannelId) ok(`邀请链接生成成功 (token: ${inviteToken.slice(0, 8)}...)`);
    else fail('邀请链接生成', JSON.stringify(inv));
  } catch (e) { fail('邀请链接生成', e.message); }

  // 用邀请加入成功 + 超限被拒
  try {
    const dave = await connect('Dave');
    const valid = waitFor(dave, 'invite-valid');
    dave.emit('join-by-invite', inviteToken);
    const info = await valid;
    if (info.channelId === privateChannelId && info.channelName === '私密测试频道') {
      ok('邀请加入: Dave 收到 invite-valid');
    } else {
      fail('邀请加入', JSON.stringify(info));
    }
    const over = waitFor(dave, 'join-error');
    dave.emit('join-by-invite', inviteToken);
    const err = await over;
    if (String(err).includes('上限')) ok('邀请超限被拒: 第二次使用 → join-error');
    else fail('邀请超限', String(err));
    dave.disconnect();
  } catch (e) { fail('邀请链接', e.message); }

  // 无效 token
  try {
    const dave = await connect('Dave');
    const err = waitFor(dave, 'join-error');
    dave.emit('join-by-invite', 'invalidtoken123');
    const e = await err;
    if (String(e).includes('无效') || String(e).includes('过期')) ok('无效 token 被拒: join-error');
    else fail('无效 token', String(e));
    dave.disconnect();
  } catch (e) { fail('无效 token', e.message); }

  // ─────────────────────────────────────
  // 24.5 定时发送（M43 v2.38）
  // ─────────────────────────────────────
  section('⏰ 24.5 定时发送');

  // 确保 Bob 在私密频道（前面测试可能改变过频道状态）
  try {
    const users = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: privateChannelId, password: 'pass123' });
    await users;
    await new Promise(r => setTimeout(r, 300));
  } catch (e) { fail('24.5 准备', e.message); }

  // Bob 在当前频道（私密频道）定时发消息 → 收到 schedule-confirmed
  try {
    const confirmed = waitFor(bob, 'schedule-confirmed');
    bob.emit('schedule-message', { message: '定时消息测试', type: 'text', delayMs: 1500 });
    const c = await confirmed;
    if (c.channelId === privateChannelId && c.at > Date.now()) ok('定时发送登记: schedule-confirmed');
    else fail('定时发送登记', JSON.stringify(c));
  } catch (e) { fail('定时发送登记', e.message); }

  // 到点后收到 chat-message（服务端投递，不依赖发送者存活）
  try {
    const msg = waitFor(alice, 'chat-message', 4000);
    const m = await msg;
    if (m.message === '定时消息测试') ok('定时消息到点投递: Alice 收到 chat-message');
    else fail('定时消息投递', `message=${m.message}`);
  } catch (e) { fail('定时消息投递', e.message); }

  // 无效延迟被拒（delayMs 太小/太大）
  try {
    bob.emit('schedule-message', { message: 'x', type: 'text', delayMs: 100 });
    const rejected = await noEvent(bob, 'schedule-confirmed', 1200);
    if (rejected) ok('非法延迟被拒: delayMs=100 < 1000');
    else fail('非法延迟', 'delayed event fired');
  } catch (e) { fail('非法延迟', e.message); }

  // ─────────────────────────────────────
  // 25. 加入不存在的频道
  // ─────────────────────────────────────
  section('🚫 25. join-error');

  try {
    const err = waitFor(bob, 'join-error');
    bob.emit('join-channel', { channelId: 'NONEXIST123' });
    const e = await err;
    if (String(e).includes('不存在')) ok('加入不存在频道: join-error "频道不存在"');
    else fail('join-error', String(e));
  } catch (e) { fail('join-error', e.message); }

  // ─────────────────────────────────────
  // 26. 速率限制
  // ─────────────────────────────────────
  section('⏱️ 26. 速率限制');

  try {
    const rateUser = await connect('RateUser');
    rateUser.emit('login', 'RateUser');
    await new Promise(r => setTimeout(r, 300));
    // 连续 11 次 join-channel：前 10 次应收到 join-error（频道不存在），第 11 次被限流无响应
    let gotErrors = 0;
    for (let i = 1; i <= 10; i++) {
      const err = waitFor(rateUser, 'join-error', 2000);
      rateUser.emit('join-channel', { channelId: 'RATELIMIT' + i });
      try { await err; gotErrors++; } catch (e) { break; }
    }
    const silent = noEvent(rateUser, 'join-error', 1200);
    rateUser.emit('join-channel', { channelId: 'RATELIMIT11' });
    const rejected = await silent;
    if (gotErrors === 10 && rejected) {
      ok(`速率限制: 前 10 次响应, 第 11 次被限流 (gotErrors=${gotErrors})`);
    } else {
      fail('速率限制', `gotErrors=${gotErrors}, 第11次静默=${rejected}`);
    }
    rateUser.disconnect();
  } catch (e) { fail('速率限制', e.message); }

  // ─────────────────────────────────────
  // 27. 聊天历史
  // ─────────────────────────────────────
  section('📜 27. 聊天历史');

  let histChannelId;
  try {
    // v2.4 跨频道隔离准备：Alice 在私密频道发一条消息，
    // 后续验证它不会出现在历史频道的聊天记录里
    const aliceMsg = waitFor(alice, 'chat-message');
    alice.emit('chat-message', { message: '私密频道专属消息' });
    await aliceMsg;
    ok('隔离准备: Alice 在私密频道发送 "私密频道专属消息"');

    // Bob 创建并加入历史频道
    const created = waitFor(bob, 'channel-created');
    bob.emit('create-channel', { name: '历史频道', password: null });
    const ch = await created;
    histChannelId = ch.id;
    createdChannelIds.push(ch.id);
    const users = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: histChannelId });
    const bobRoomUsers = await users;
    // v2.4 频道隔离 — Bob 加入历史频道时 room-users 应为空：
    // Alice 在私密频道，不属于历史频道，不应出现在 Bob 的频道成员列表
    if (Array.isArray(bobRoomUsers) && bobRoomUsers.length === 0) {
      ok('频道隔离: Bob 加入历史频道, room-users 为空（Alice 在私密频道不在本频道）');
    } else {
      fail('频道隔离 room-users', `应为空, 实际=${JSON.stringify(bobRoomUsers)}`);
    }
    // Bob 发 2 条消息
    const m1 = waitFor(bob, 'chat-message');
    bob.emit('chat-message', { message: '历史消息1' });
    await m1;
    const m2 = waitFor(bob, 'chat-message');
    bob.emit('chat-message', { message: '历史消息2' });
    await m2;
    ok('历史频道: Bob 创建并发送 2 条消息');
  } catch (e) { fail('历史频道准备', e.message); }

  // 后加入者收到历史消息 + 频道隔离验证
  try {
    const hist = waitFor(charlie, 'chat-history');
    const roomUsersP = waitFor(charlie, 'room-users');
    charlie.emit('join-channel', { channelId: histChannelId });
    const history = await hist;
    const roomUsers = await roomUsersP;
    const texts = history.map(m => m.message);
    if (Array.isArray(history) && texts.includes('历史消息1') && texts.includes('历史消息2')) {
      ok(`后加入者收到聊天历史 (${history.length} 条, 含 Bob 的 2 条)`);
    } else {
      fail('聊天历史', JSON.stringify(texts));
    }
    // v2.4 聊天记录跨频道隔离 — Charlie 的 chat-history 是本频道（历史频道）的消息，
    // 不应包含 Alice 在私密频道发的 "私密频道专属消息"
    if (Array.isArray(history) && !texts.includes('私密频道专属消息')) {
      ok('聊天记录隔离: 历史频道的 chat-history 不含私密频道的消息');
    } else {
      fail('聊天记录隔离', `chat-history 混入了其他频道消息: ${JSON.stringify(texts)}`);
    }
    // v2.4 频道隔离 — Charlie 的 room-users 只含本频道成员 Bob，不含私密频道的 Alice
    const memberNames = roomUsers.map(u => (typeof u === 'string' ? u : u.name));
    if (memberNames.length === 1 && memberNames[0] === 'Bob') {
      ok('频道隔离: Charlie 加入历史频道, room-users 只含 Bob（不含私密频道的 Alice）');
    } else {
      fail('频道隔离 room-users', `实际=${JSON.stringify(memberNames)}`);
    }
    // v2.4 频道隔离 — Bob 离开历史频道：只有历史频道成员收到 user-disconnected，
    // 私密频道的 Alice 不应收到（事件按频道隔离广播）
    const gone = waitFor(charlie, 'user-disconnected');
    const aliceGone = noEvent(alice, 'user-disconnected', 1200);
    bob.emit('leave-channel');
    const g = await gone;
    const isolated = await aliceGone;
    if (g === 'Bob' && isolated) {
      ok('频道隔离: Bob 离开历史频道 → Charlie 收 user-disconnected, 私密频道的 Alice 不收到');
    } else {
      fail('频道隔离 user-disconnected', `charlie=${g}, alice静默=${isolated}`);
    }
    // 清理：Bob（房主）删除历史频道
    const removed = waitFor(charlie, 'channel-removed');
    bob.emit('delete-channel', histChannelId);
    await removed;
    ok('历史频道已清理');
  } catch (e) { fail('聊天历史', e.message); }

  // ─────────────────────────────────────
  // 27.5 远程控制 (RC, v2.67)
  // ─────────────────────────────────────
  section('🎮 27.5 远程控制');

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  let rcChannelId;
  try {
    // 注意：Alice 前面用例已创建 5 个频道触发 5次/分钟 限流，改用 Bob 创建
    const created = waitFor(bob, 'channel-created');
    bob.emit('create-channel', { name: '远程控制测试', password: null });
    const ch = await created;
    rcChannelId = ch.id;
    const ub = waitFor(bob, 'room-users');
    bob.emit('join-channel', { channelId: rcChannelId });
    await ub;
    const ua = waitFor(alice, 'room-users');
    alice.emit('join-channel', { channelId: rcChannelId });
    await ua;
    const uc = waitFor(charlie, 'room-users');
    charlie.emit('join-channel', { channelId: rcChannelId });
    await uc;
    ok('RC 测试频道创建（Bob 房主），Alice/Bob/Charlie 全部加入');
  } catch (e) { fail('RC 频道准备', e.message); }

  try {
    alice.emit('screen-share-status', { user: 'Alice', sharing: true, surface: 'browser' });
    await sleep(200);
    ok('Alice 标记共享中 (surface=browser)');
  } catch (e) { fail('Alice 共享标记', e.message); }

  // Bob 请求控制 → Alice 收到请求
  try {
    const reqP = waitFor(alice, 'remote-control-request');
    bob.emit('remote-control-request', { to: 'Alice' });
    const req = await reqP;
    if (req && req.from === 'Bob') ok('Bob 的控制请求送达 Alice');
    else fail('控制请求送达', `payload=${JSON.stringify(req)}`);
  } catch (e) { fail('控制请求送达', e.message); }

  // Alice 拒绝 → Bob 收到 denied
  try {
    const deniedP = waitFor(bob, 'remote-control-denied');
    alice.emit('remote-control-response', { to: 'Bob', accepted: false });
    const denied = await deniedP;
    if (denied && denied.reason === 'declined') ok('Alice 拒绝 → Bob 收到 denied(declined)');
    else fail('拒绝响应', `payload=${JSON.stringify(denied)}`);
  } catch (e) { fail('拒绝响应', e.message); }

  // 再次请求并同意 → Bob 收到 started
  try {
    const reqP = waitFor(alice, 'remote-control-request');
    bob.emit('remote-control-request', { to: 'Alice' });
    await reqP;
    const startP = waitFor(bob, 'remote-control-started');
    alice.emit('remote-control-response', { to: 'Bob', accepted: true });
    const st = await startP;
    if (st && st.sharer === 'Alice' && st.controller === 'Bob') ok('Alice 同意 → Bob 收到 started');
    else fail('同意响应', `payload=${JSON.stringify(st)}`);
  } catch (e) { fail('同意响应', e.message); }

  // Bob 发控制事件 → Alice 收到（服务端中继）
  try {
    const evP = waitFor(alice, 'remote-control-event');
    bob.emit('remote-control-event', { to: 'Alice', ev: { type: 'down', x: 0.5, y: 0.4, button: 0 } });
    const ev = await evP;
    if (ev && ev.type === 'down' && Math.abs(ev.x - 0.5) < 1e-9 && Math.abs(ev.y - 0.4) < 1e-9 && ev.controller === 'Bob' && ev.sharer === 'Alice') {
      ok('控制事件经服务端中继到 Alice (down 0.5/0.4)');
    } else {
      fail('控制事件中继', `payload=${JSON.stringify(ev)}`);
    }
  } catch (e) { fail('控制事件中继', e.message); }

  // 会话进行中 Charlie 再请求 → busy 拒绝且不打扰 Alice
  try {
    const deniedP = waitFor(charlie, 'remote-control-denied');
    const noReq = noEvent(alice, 'remote-control-request');
    charlie.emit('remote-control-request', { to: 'Alice' });
    const denied = await deniedP;
    const silent = await noReq;
    if (denied && denied.reason === 'busy' && silent) ok('会话中 Charlie 请求 → busy 拒绝，Alice 无打扰');
    else fail('busy 拒绝', `payload=${JSON.stringify(denied)}, alice静默=${silent}`);
  } catch (e) { fail('busy 拒绝', e.message); }

  // 非会话成员伪造事件 → Alice 收不到
  try {
    const noEv = noEvent(alice, 'remote-control-event', (d) => d && d.type === 'down', 800);
    charlie.emit('remote-control-event', { to: 'Alice', ev: { type: 'down', x: 0.2, y: 0.2 } });
    const silent = await noEv;
    if (silent) ok('非控制者发事件被服务端拦截');
    else fail('非控制者事件拦截', 'Charlie 的事件被转发给了 Alice');
  } catch (e) { fail('非控制者事件拦截', e.message); }

  // Bob 释放控制 → 双方收到 ended
  try {
    const endB = waitFor(bob, 'remote-control-ended');
    const endA = waitFor(alice, 'remote-control-ended');
    bob.emit('remote-control-stop', { to: 'Alice' });
    const b = await endB;
    const a = await endA;
    if (b && a && b.sharer === 'Alice' && a.sharer === 'Alice') ok('Bob 停止控制 → 双方收到 ended');
    else fail('停止控制', `bob=${JSON.stringify(b)}, alice=${JSON.stringify(a)}`);
  } catch (e) { fail('停止控制', e.message); }

  // 共享整个屏幕/窗口 → 拒绝 (surface)
  try {
    alice.emit('screen-share-status', { user: 'Alice', sharing: true, surface: 'monitor' });
    await sleep(250);
    const deniedP = waitFor(bob, 'remote-control-denied');
    const noReq = noEvent(alice, 'remote-control-request', 800);
    bob.emit('remote-control-request', { to: 'Alice' });
    const denied = await deniedP;
    const silent = await noReq;
    if (denied && denied.reason === 'surface' && silent) ok('整屏/窗口共享 → surface 拒绝且不打扰 Alice');
    else fail('surface 拒绝', `payload=${JSON.stringify(denied)}, alice静默=${silent}`);
  } catch (e) { fail('surface 拒绝', e.message); }

  // 共享者停止共享后请求 → not-sharing
  try {
    alice.emit('screen-share-status', { user: 'Alice', sharing: false });
    await sleep(250);
    const deniedP = waitFor(bob, 'remote-control-denied');
    bob.emit('remote-control-request', { to: 'Alice' });
    const denied = await deniedP;
    if (denied && denied.reason === 'not-sharing') ok('停止共享后请求 → not-sharing 拒绝');
    else fail('not-sharing 拒绝', `payload=${JSON.stringify(denied)}`);
  } catch (e) { fail('not-sharing 拒绝', e.message); }

  // 清理 RC 频道（Bob 房主删除）
  try {
    const removed = waitFor(bob, 'channel-removed');
    bob.emit('delete-channel', rcChannelId);
    await removed;
    ok('RC 测试频道已清理');
  } catch (e) { fail('RC 频道清理', e.message); }

  // ─────────────────────────────────────
  // 28. 清理测试数据 & 断开
  // ─────────────────────────────────────
  section('🧹 28. 清理 & 断开');

  // 通过 socket 删除测试创建的频道
  try {
    let cleaned = 0;
    for (const channelId of createdChannelIds) {
      try {
        const deleted = waitFor(alice, 'channel-removed', 2000);
        alice.emit('delete-channel', channelId);
        await deleted;
        cleaned++;
      } catch (e) {
        // 频道可能已经被删除或不存在，忽略错误
      }
    }
    if (cleaned > 0) ok(`通过 socket 清理 ${cleaned} 个测试频道`);
    else ok('无测试频道需要清理');
  } catch (e) { fail('清理测试频道', e.message); }

  alice.disconnect();
  bob.disconnect();
  charlie.disconnect();
  ok('所有连接已断开');

  // ─────────────────────────────────────
  // 29. 前端静态文件检查
  // ─────────────────────────────────────
  section('📄 29. 前端静态文件检查');

  const fs = require('fs');
  const path = require('path');
  const publicDir = path.join(__dirname, '..', 'public');

  // 检查 app.js 是否包含关键函数
  try {
    const appJs = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf-8');
    
    // M9: visibilitychange 事件处理
    if (appJs.includes("document.addEventListener('visibilitychange'")) {
      ok('M9: visibilitychange 事件处理存在');
    } else {
      fail('M9: visibilitychange 事件处理', '未找到');
    }
    
    // 面板滑动缩放函数
    if (appJs.includes('function initPanelSwipeResize')) {
      ok('面板滑动缩放函数 initPanelSwipeResize 存在');
    } else {
      fail('面板滑动缩放函数', '未找到 initPanelSwipeResize');
    }
    
    // 边缘滑动检测
    if (appJs.includes('EDGE_SWIPE_ZONE')) {
      ok('边缘滑动检测常量 EDGE_SWIPE_ZONE 存在');
    } else {
      fail('边缘滑动检测', '未找到 EDGE_SWIPE_ZONE');
    }
    
    // 隐藏阈值常量
    if (appJs.includes('HIDE_THRESHOLD')) {
      ok('隐藏阈值常量 HIDE_THRESHOLD 存在');
    } else {
      fail('隐藏阈值常量', '未找到 HIDE_THRESHOLD');
    }
    
    // 方向锁定机制
    if (appJs.includes('directionLocked')) {
      ok('方向锁定机制 directionLocked 存在');
    } else {
      fail('方向锁定机制', '未找到 directionLocked');
    }
    
    // 频道名隐藏功能
    if (appJs.includes('header-hidden')) {
      ok('频道名隐藏功能 header-hidden 存在');
    } else {
      fail('频道名隐藏功能', '未找到 header-hidden');
    }
    
    // 横屏上滑手势功能
    if (appJs.includes('initHeaderSwipeToggle')) {
      ok('横屏上滑手势函数 initHeaderSwipeToggle 存在');
    } else {
      fail('横屏上滑手势函数', '未找到 initHeaderSwipeToggle');
    }
    
    // 上滑阈值常量
    if (appJs.includes('SWIPE_THRESHOLD')) {
      ok('上滑阈值常量 SWIPE_THRESHOLD 存在');
    } else {
      fail('上滑阈值常量', '未找到 SWIPE_THRESHOLD');
    }
    
    // 上滑隐藏逻辑
    if (appJs.includes("channelHeader.classList.add('header-hidden')") &&
        appJs.includes("channelHeader.classList.remove('header-hidden')")) {
      ok('上滑隐藏/下滑恢复逻辑存在');
    } else {
      fail('上滑隐藏/下滑恢复逻辑', '未找到 add/remove header-hidden');
    }
    
    // M14: 无声必须换用户名才能恢复的问题修复守护
    if (appJs.includes('function scheduleRebuild')) {
      ok('M14: scheduleRebuild 自动重建函数存在');
    } else {
      fail('M14: scheduleRebuild', '未找到函数');
    }
    
    if (appJs.includes('scheduleRebuild(remoteUserName')) {
      ok('M14: failed 分支调用 scheduleRebuild 自动重建');
    } else {
      fail('M14: failed 自动重建', 'failed 分支未调用 scheduleRebuild');
    }
    
    if (appJs.includes('M14 不再删除 participants')) {
      ok('M14: failed 不再删除 participants（对方可能仍在线）');
    } else {
      fail('M14: participants 保留', '未找到标记');
    }
    
    if (appJs.includes('room-users 兜底建连')) {
      ok('M14: room-users 兜底建连（不依赖 user-connected 事件）');
    } else {
      fail('M14: room-users 兜底', '未找到标记');
    }
    
    if (appJs.includes('currentChannel._password') && appJs.includes('password: currentChannel._password')) {
      ok('M14: R2 断线重连带密码（缓存 _password 并在重连 emit 时使用）');
    } else {
      fail('M14: R2 带密码', '未找到 _password 缓存/使用');
    }
    
    // v2.1 全局在线列表事件
    if (appJs.includes("socket.on('online-users'") &&
        appJs.includes("socket.on('user-online'") &&
        appJs.includes("socket.on('user-offline'")) {
      ok('v2.1: 全局在线列表事件监听存在 (online-users/user-online/user-offline)');
    } else {
      fail('v2.1: 在线列表事件', '未找到监听');
    }
    
    // index.html 缓存破坏版本号
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf-8');
    if (html.includes('app.js?v=57') && html.includes('style.css?v=47')) {
      ok('缓存破坏: index.html app.js?v=57 + style.css?v=47');
    } else {
      fail('缓存破坏', 'app.js?v=57 / style.css?v=47 未找到');
    }
    
    // M16/M22 移动端控制栏自动隐藏：断点与 CSS 横屏 1024px 对齐
    // (v2.13: 932→1024 覆盖 iPhone Pro Max 横屏 956px)
    if (appJs.includes('window.innerWidth > 1024')) {
      ok('M16/M22: 控制栏自动隐藏断点与 CSS 横屏 1024px 对齐');
    } else {
      fail('M16/M22: 自动隐藏断点', '未找到 1024px 断点');
    }
    
    // M16 横屏移动端跳过第二套全屏隐藏（避免双重控制冲突）
    if (appJs.includes('window.innerWidth <= 1024 && matchMedia') &&
        appJs.includes('initControlsAutoHide 单独管理')) {
      ok('M16: 横屏移动端由单套逻辑管理（无双重隐藏冲突）');
    } else {
      fail('M16: 双重隐藏冲突', '未找到横屏移动端跳过逻辑');
    }
    
    // v2.4 聊天记录按频道隔离
    if (appJs.includes('function clearChatMessages') &&
        appJs.includes('clearChatMessages()') &&
        appJs.includes("chatMessages.innerHTML = ''")) {
      ok('v2.4: 聊天记录按频道隔离 (clearChatMessages 存在并被调用)');
    } else {
      fail('v2.4: 聊天记录隔离', '未找到 clearChatMessages 清理逻辑');
    }
    
    // 在线用户列表模式切换：未进频道显示全局，进频道显示频道成员
    if (appJs.includes("titleEl.textContent = currentChannel ? '频道成员' : '在线用户'") &&
        appJs.includes('participants.has(userName)')) {
      ok('在线列表: 未进频道显示全局 / 进频道显示频道成员');
    } else {
      fail('在线列表模式切换', '未找到频道成员切换逻辑');
    }
    
    // v2.4 频道成员数据源：频道内用 participants 渲染 + 自动补自己
    if (appJs.includes('participants.forEach((data, name)') &&
        appJs.includes("!participants.has(userName)")) {
      ok('在线列表: 频道内用 participants 数据源 + 自动补自己');
    } else {
      fail('在线列表数据源', '未找到频道内 participants 渲染');
    }
    
    // v2.4 标题元素存在
    if (html.includes('id="onlineUsersTitle"')) {
      ok('在线列表: 标题元素 onlineUsersTitle 存在');
    } else {
      fail('在线列表标题', '未找到 onlineUsersTitle');
    }
    
  } catch (e) { fail('读取 app.js', e.message); }

  // 检查 style.css 是否包含关键样式
  try {
    const styleCss = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf-8');
    
    // 频道名隐藏样式
    if (styleCss.includes('.channel-header.header-hidden')) {
      ok('频道名隐藏样式 .header-hidden 存在');
    } else {
      fail('频道名隐藏样式', '未找到 .header-hidden');
    }
    
    // M17/M24 横屏控制栏布局：v2.20 悬浮胶囊（fixed + 居中 + 隐藏可唤出）
    if (styleCss.includes('BUGFIX: M17/M23/M24/M27 控制栏隐藏机制') &&
        styleCss.includes('.main-controls.auto-hidden') &&
        styleCss.includes('pointer-events: auto') &&
        styleCss.includes('border-radius: 30px')) {
      ok('M17/M24: 横屏控制栏悬浮胶囊 + 隐藏机制（M27 隐藏但可点）');
    } else {
      fail('M17/M24: 横屏控制栏布局', '未找到悬浮胶囊 / 隐藏机制 / M27');
    }
    
    // 频道 header 过渡动画
    if (styleCss.includes('.channel-header') && styleCss.includes('transition') && 
        styleCss.includes('transform')) {
      ok('频道 header 过渡动画样式存在');
    } else {
      fail('频道 header 过渡动画', '未找到 transition/transform');
    }
    
    // header-hidden 高度归零
    if (styleCss.includes('.channel-header.header-hidden') && 
        styleCss.includes('height: 0')) {
      ok('header-hidden 高度归零样式存在');
    } else {
      fail('header-hidden 高度归零', '未找到 height: 0');
    }
    
    // 屏幕共享自适应样式
    if (styleCss.includes('.screen-share-wrapper') && styleCss.includes('flex: 1')) {
      ok('屏幕共享自适应样式存在');
    } else {
      fail('屏幕共享自适应样式', '未找到 flex: 1');
    }
    
    // 横屏布局样式
    if (styleCss.includes('orientation: landscape')) {
      ok('横屏布局媒体查询存在');
    } else {
      fail('横屏布局媒体查询', '未找到 orientation: landscape');
    }
    
    // 移动端成员列表样式
    if (styleCss.includes('.channel-participants') && styleCss.includes('flex-wrap: wrap')) {
      ok('移动端成员列表横向布局存在');
    } else {
      fail('移动端成员列表样式', '未找到 flex-wrap: wrap');
    }
    
    // resize handle 宽度
    if (styleCss.includes('.resize-handle-v') && styleCss.includes('width: 12px')) {
      ok('横屏 resize handle 宽度设置存在');
    } else {
      fail('横屏 resize handle 宽度', '未找到 width: 12px');
    }
    
  } catch (e) { fail('读取 style.css', e.message); }

  // 检查 index.html 是否包含关键元素
  try {
    const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf-8');
    
    // viewport-fit=cover
    if (indexHtml.includes('viewport-fit=cover')) {
      ok('viewport-fit=cover 设置存在');
    } else {
      fail('viewport-fit=cover', '未找到');
    }
    
    // channel-header 结构
    if (indexHtml.includes('class="channel-header"')) {
      ok('channel-header 元素存在');
    } else {
      fail('channel-header 元素', '未找到');
    }
    
    // screenShareContainer
    if (indexHtml.includes('id="screenShareContainer"')) {
      ok('screenShareContainer 元素存在');
    } else {
      fail('screenShareContainer 元素', '未找到');
    }
    
    // participantsContainer
    if (indexHtml.includes('id="participantsContainer"')) {
      ok('participantsContainer 元素存在');
    } else {
      fail('participantsContainer 元素', '未找到');
    }
    
  } catch (e) { fail('读取 index.html', e.message); }

  // ─────────────────────────────────────
  // M23/M25 横屏按钮可用性（v2.17 排查"聊天/更多失效"）
  // 根因: auto-hidden 用 opacity:0 + 下沉 + pointer-events:none，
  //      移动端 touch 被拦截无法唤出 → 按钮"失效"。
  // 修复: 保留隐藏机制（沉浸式）+ document 级 touchstart 唤出
  //      + M25 坐标命中检测（touch 按钮位置直接触发，同一击完成）。
  // ─────────────────────────────────────
  {
    const m23Css = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf-8');
    const m23AppJs = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf-8');
    const m23Html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf-8');
    const m23IndexHtml = m23Html;
    
    // M25-1: document 级 touchstart 唤出机制存在（修复移动端无法唤出）
    if (m23AppJs.includes("document.addEventListener('touchstart'") &&
        m23AppJs.includes('M24/M25/M26 横屏移动端唤出机制')) {
      ok('M25-1: document 级 touchstart 唤出机制存在（移动端可唤出）');
    } else {
      fail('M25-1: document touchstart 唤出', '未找到 M25 唤出机制');
    }
    
    // M25-2: 坐标命中检测 — touch 位置在按钮 rect 内直接触发按钮（同一击完成）
    if (m23AppJs.includes('getBoundingClientRect()') &&
        m23AppJs.includes('hitBtn.click()')) {
      ok('M25-2: 坐标命中检测存在（auto-hidden 下 touch 按钮位置直接触发）');
    } else {
      fail('M25-2: 坐标命中检测', '未找到 hitBtn 命中逻辑');
    }
    
    // M25-2b: 鼠标场景兜底 — mainContent click 也做坐标命中检测（M25b）
    if (m23AppJs.includes('M25b') &&
        m23AppJs.includes('mainContent.addEventListener(\'click\'')) {
      ok('M25-2b: 鼠标场景兜底存在（mainContent click 坐标命中，M25b）');
    } else {
      fail('M25-2b: 鼠标场景兜底', '未找到 M25b 逻辑');
    }
    
    // M26-1: preventDefault 阻止合成 click（touchstart 命中按钮时）
    // 根因: auto-hidden 时 M25 触发按钮（开菜单）→ showControls 恢复可点
    //      → touchend 合成 click 二次触发（关菜单）→ 横屏"不可用"（竖屏无此问题）
    if (m23AppJs.includes('e.preventDefault()') &&
        m23AppJs.includes('{ passive: false }') &&
        m23AppJs.includes('M26')) {
      ok('M26-1: touchstart 命中按钮时 preventDefault 阻止合成 click（防二次触发）');
    } else {
      fail('M26-1: preventDefault 防二次触发', '未找到 M26 逻辑');
    }
    
    // M25-3: 唤出后同一击可操作（showControls 后 click 落按钮）
    if (m23AppJs.includes('mainControls.classList.contains(\'auto-hidden\')') &&
        m23AppJs.includes('showControls();')) {
      ok('M25-3: auto-hidden 检测 + showControls 唤出逻辑存在');
    } else {
      fail('M25-3: 唤出逻辑', '未找到 showControls 唤出');
    }
    
    // M25-4: 横屏 auto-hidden 保留隐藏（opacity: 0）
    if (m23Css.match(/@media[^{]*max-width:\s*1024px[^{]*landscape[^{]*{[\s\S]*?\.main-controls\.auto-hidden\s*{[\s\S]*?opacity:\s*0\s*;/)) {
      ok('M25-4: 横屏 auto-hidden 保留隐藏（opacity:0 沉浸式）');
    } else {
      fail('M25-4: auto-hidden 保留隐藏', '未找到 opacity:0 规则');
    }
    
    // M25-5: 横屏 auto-hidden 不下沉（transform 仅居中，按钮原位可同击操作）
    if (m23Css.match(/@media[^{]*max-width:\s*1024px[^{]*landscape[^{]*{[\s\S]*?\.main-controls\.auto-hidden\s*{[\s\S]*?transform:\s*translateX\(-50%\)\s*;/)) {
      ok('M25-5: 横屏 auto-hidden 不下沉（transform 仅 translateX 居中）');
    } else {
      fail('M25-5: auto-hidden 不下沉', '未找到不下沉 transform');
    }
    
    // M25-6: 音量滑块打开时不隐藏（active 加在 wrapper 上，选择器必须匹配）
    if (m23AppJs.includes("mainControls.querySelector('.control-btn-wrapper.active')")) {
      ok('M25-6: 音量滑块 active 检查用 .control-btn-wrapper.active（正确）');
    } else {
      fail('M25-6: 音量滑块检查', '选择器未匹配 wrapper.active');
    }
    
    // M25-7: 更多菜单 4 项 data-target 都指向真实存在的按钮 id
    const moreTargets = ['toggleDenoiseBtn', 'toggleCustomAudioBtn', 'toggleTtsBtn', 'toggleOrientationBtn'];
    const allTargetsExist = moreTargets.every(id => m23IndexHtml.includes(`id="${id}"`));
    if (m23IndexHtml.includes('class="more-menu"') && allTargetsExist) {
      ok('M25-7: 更多菜单 4 项 data-target 指向真实按钮');
    } else {
      fail('M25-7: 更多菜单目标', '菜单项目标 id 缺失');
    }
    
    // M25-8: 聊天按钮 mobileChatBtn 与更多按钮 moreMenuBtn 存在（横屏胶囊核心按钮）
    if (m23IndexHtml.includes('id="mobileChatBtn"') && m23IndexHtml.includes('id="moreMenuBtn"')) {
      ok('M25-8: 横屏核心按钮 mobileChatBtn/moreMenuBtn 存在');
    } else {
      fail('M25-8: 核心按钮', 'mobileChatBtn/moreMenuBtn 缺失');
    }
    
    // M27-1: 横屏 auto-hidden 视觉隐藏但可点（M27 关键修复 — iPhone 真机可用）
    // 根因: 基础规则(656行) pointer-events:none 在横屏下仍生效 → 按钮点不到。
    // 修复: 横屏 auto-hidden 块显式 pointer-events:auto（视觉 opacity:0 保留）。
    if (m23Css.match(/@media[^{]*max-width:\s*1024px[^{]*landscape[^{]*{[\s\S]*?\.main-controls\.auto-hidden\s*{[\s\S]*?pointer-events:\s*auto\s*;/)) {
      ok('M27-1: 横屏 auto-hidden 隐藏但可点（pointer-events:auto 覆盖基础 none）');
    } else {
      fail('M27-1: 横屏 auto-hidden 可点', '横屏块未显式 pointer-events:auto');
    }
    
    // M28-1: moreMenu 移出 .main-controls（避免 transform 祖先导致 fixed 定位错位）
    // 根因: .main-controls 有 translateX(-50%) transform → moreMenu position:fixed
    //       相对胶囊定位（包含块）→ 横屏窄胶囊下菜单可能偏出视口"不在画布里"。
    // 修复: moreMenu 移到 room 容器外（body 级）→ fixed 相对视口定位。
    // 判断: 控制栏开标签 到 M28 注释之间的内容（控制栏内部）不应含 moreMenu。
    const controlsToM28 = m23Html.split('<div class="main-controls">')[1]?.split('M28')[0] || '';
    const menuInsideControls = controlsToM28.includes('id="moreMenu"');
    if (!menuInsideControls && m23Html.includes('id="moreMenu"') && m23Html.includes('M28')) {
      ok('M28-1: moreMenu 已移出 .main-controls（fixed 相对视口，不偏出画布）');
    } else {
      fail('M28-1: moreMenu 移出控制栏', '菜单仍在 .main-controls 内');
    }
    
    // M29-1: 点击非菜单区域关闭更多菜单（用户习惯"点外面关闭"）
    // 根因: 此前只有点 backdrop/菜单项才关闭 → 点主内容区菜单不关、
    //       backdrop（透明全屏 z-index:315）残留 → 后续按钮点击被拦截
    //       → "横屏更多不可用"（截图: 控制栏可见但菜单没弹、无可见异常）。
    // 修复: document click 监听，点 #moreMenu/#moreMenuBtn 之外任意处关闭；
    //       orientationchange 时强制清理 backdrop。
    if (m23AppJs.includes('M29') &&
        m23AppJs.includes("e.target.closest('#moreMenu')") &&
        m23AppJs.includes("closest('#moreMenuBtn')") &&
        m23AppJs.includes('closeMoreMenu()') &&
        m23AppJs.includes("window.addEventListener('orientationchange'")) {
      ok('M29-1: 点击非菜单区域关闭菜单 + 旋转强制清理（防 backdrop 残留拦截）');
    } else {
      fail('M29-1: 点外面关闭菜单', '未找到 M29 逻辑');
    }
    
    // M31-1: 更多菜单右缘对齐控制栏右缘（v2.24 — 用户反馈菜单太靠右）
    // 根因: .more-menu 基础 right:12px 固定贴屏幕右缘；横屏胶囊居中时
    //       菜单出现在屏幕最右，用户觉得"太靠右"。
    // 修复: openMoreMenu 时 JS 计算 right = 视口宽 - 控制栏右缘 + 6px，
    //       菜单跟随胶囊（更多按钮正上方），不再贴屏幕边。
    if (m23AppJs.includes('M31') &&
        m23AppJs.includes('moreMenu.style.right') &&
        m23AppJs.includes('getBoundingClientRect()') &&
        m23AppJs.includes('window.innerWidth - cr.right')) {
      ok('M31-1: 菜单右缘对齐控制栏右缘（跟随胶囊，不再贴屏幕边）');
    } else {
      fail('M31-1: 菜单右缘对齐', '未找到 M31 动态定位逻辑');
    }
    
    // M32-1: 在线用户列表高度自适应（v2.25 — 用户截图发现 IP 被截断）
    // 根因: 横屏块 .online-users-section max-height:25% → 面板400px时仅100px，
    //       header(33px)+list(77px) → 第二个用户的 IP 行超出被裁剪。
    // 修复: 横屏块 25%→40%（section），list max-height:220px 滚动上限；
    //       基础块 flex:0 1 auto（内容高度自适应）。
    if (m23Css.includes('M32') &&
        m23Css.includes('max-height: 40%') &&
        m23Css.includes('max-height: 220px') &&
        m23Css.includes('flex: 0 1 auto')) {
      ok('M32-1: 在线用户列表高度自适应（40% + 220px 滚动上限，IP 不再截断）');
    } else {
      fail('M32-1: 用户列表高度', '未找到 M32 高度规则');
    }
    
    // M33-1: 侧边栏开关避开 iPhone 圆角（v2.26 引入，v2.27 修正为 12px）
    // 根因: 横屏块 .sidebar-toggle top:0 left:0 贴左上角 → 被 iPhone 屏幕圆角
    //       （半径约47-55px）切掉。
    // 修复: iOS @supports + @media landscape 内 top/left = max(12px, env(safe-area-inset-*))
    //       → 刘海侧 env=44px 自动避开，圆角侧（env=0）12px 兼顾避圆角+不靠右。
    if (m23Css.includes('M33') &&
        m23Css.includes('max(12px, env(safe-area-inset-top))') &&
        m23Css.includes('max(12px, env(safe-area-inset-left))') &&
        m23Css.includes('@supports (-webkit-touch-callout: none)')) {
      ok('M33-1: 侧边栏开关避开 iPhone 圆角（env 安全区 + 12px 兜底）');
    } else {
      fail('M33-1: 侧边栏圆角避开', '未找到 M33 规则');
    }
    
    // M33-2: 侧边栏开关偏移修正（v2.27 — 用户反馈横屏太靠右）
    // v2.26 的 M33 把竖屏也改成 20px + 横屏 20px 兜底 → 用户说
    // '竖屏之前没问题，横屏现在也太靠右了'。
    // 修正: M33 移入 @media landscape 内（竖屏恢复 top:10 left:10），
    //       横屏兜底 20px→12px（圆角侧靠左，刘海侧 env 自动避让）。
    if (m23Css.includes('M33') &&
        m23Css.includes('max(12px, env(safe-area-inset-top))') &&
        m23Css.includes('max(12px, env(safe-area-inset-left))') &&
        m23Css.includes('top: 10px') && m23Css.includes('left: 10px')) {
      ok('M33-2: 侧边栏开关修正（竖屏恢复 10px，横屏兜底 12px 不靠右）');
    } else {
      fail('M33-2: 侧边栏修正', '未找到 M33 v2.27 规则');
    }
    
    // M25-9: 缓存版本号递增（v2.67: style.css v47 / app.js v57）
    if (m23Html.includes('app.js?v=57') && m23Html.includes('style.css?v=47')) {
      ok('M25-9: 缓存破坏 v2.67 (app.js?v=57 + style.css?v=47)');
    } else {
      fail('M25-9: 缓存版本', 'v57/v47 未找到');
    }

    // M71-1: 被@通知提醒（v2.66）— 消息高亮 + 标签 + 角标 + toast + 浏览器通知
    if (m23AppJs.includes('M71') &&
        m23AppJs.includes('function isMentioningMe') &&
        m23AppJs.includes('showMentionToast') &&
        m23AppJs.includes('new Notification') &&
        m23AppJs.includes('bumpMentionBadge') &&
        m23AppJs.includes('clearMentionBadge') &&
        m23AppJs.includes('requestMentionPermission') &&
        m23AppJs.includes("msgEl.classList.add('mention-me')") &&
        m23Html.includes('id="mentionBadge"') &&
        m23Css.includes('M71') &&
        m23Css.includes('.chat-message.mention-me .chat-message-content') &&
        m23Css.includes('.mention-badge')) {
      ok('M71-1: 被@通知提醒（高亮+标签+角标+toast+浏览器通知+权限请求）');
    } else {
      fail('M71-1: 被@通知提醒', '未找到 M71 完整实现');
    }
    
    // M34-1: 横竖屏切换按钮不可用修复（v2.28）
    // 根因: 1) iOS Safari 无 screen.orientation.lock → 旧代码静默 return → 按钮无反应;
    //       2) 桌面 Chrome 非全屏 lock() 抛 SecurityError → 仅 console.warn → 用户无感知;
    //       3) 无任何用户可见反馈。
    // 修复: iOS → showAlert 引导手动旋转; 桌面 Chrome → requestFullscreen 后再 lock;
    //       其他失败 → showAlert 可见提示。
    if (m23AppJs.includes('M34') &&
        m23AppJs.includes("typeof screen.orientation.lock !== 'function'") &&
        m23AppJs.includes('请手动旋转设备') &&
        m23AppJs.includes('requestFullscreen')) {
      ok('M34-1: 横竖屏切换修复（iOS 引导手动旋转 + 桌面 Chrome 先全屏再锁定）');
    } else {
      fail('M34-1: 横竖屏切换修复', '未找到 M34 逻辑');
    }
    
    // M35-1: 更多菜单状态显示反了修复（v2.29）
    // 根因: updateMoreMenuStatus 用 `!classList.contains('active')` 计算开关，
    //       但 active 类表示"开启"（enabled → add active），导致开启时菜单显示"关"。
    // 修复: 去掉 ! 反转 → active 时显示"开"。
    if (m23AppJs.includes('M35') &&
        !m23AppJs.includes('const on = !denoiseBtn.classList.contains') &&
        m23AppJs.includes('const on = denoiseBtn.classList.contains') &&
        !m23AppJs.includes('const on = !ttsBtn.classList.contains') &&
        m23AppJs.includes('const on = ttsBtn.classList.contains')) {
      ok('M35-1: 更多菜单状态显示修复（active=开启，去掉反转）');
    } else {
      fail('M35-1: 菜单状态显示', '未找到 M35 修复逻辑');
    }
    
    // M35-2: 登录框 Enter 键支持（v2.29）
    // 根因: userNameInput 无 keydown handler → 移动端虚拟键盘"前往"无法登录。
    // 修复: keydown Enter → login()。
    if (m23AppJs.includes('M35') &&
        m23AppJs.includes('userNameInput.addEventListener') &&
        m23AppJs.includes("e.key === 'Enter'") &&
        m23AppJs.includes('login()')) {
      ok('M35-2: 登录框 Enter 键支持（移动端键盘可直接登录）');
    } else {
      fail('M35-2: 登录 Enter 键', '未找到 M35-2 逻辑');
    }
    
    // M35-3: 竖屏音量滑块可用修复（v2.29）
    // 根因: 1) CSS 竖屏块强制隐藏 .volume-control → 竖屏无法调节音量;
    //       2) setupVolumeSlider touchstart → onStart → preventDefault 阻止按钮 click;
    //       3) 移动端无唤出滑块入口（桌面 mouseenter 不触发）。
    // 修复: CSS 删除隐藏覆盖; touchstart 点按钮不 preventDefault; 移动端 touchstart 唤出。
    if (m23Css.includes('M35') &&
        !m23Css.includes('.control-btn-wrapper.active .volume-control {\n        display: none !important') &&
        m23AppJs.includes('closest(\'.control-btn\')') &&
        m23AppJs.includes('wrapper.addEventListener(\'touchstart\', showSlider')) {
      ok('M35-3: 竖屏音量滑块可用（CSS 恢复 + 按钮不拦截 click + 触摸唤出）');
    } else {
      fail('M35-3: 竖屏音量滑块', '未找到 M35-3 逻辑');
    }
    
    // M36-1: iPhone 灵动岛横屏适配（v2.32 按用户反馈精修）
    // 根因: 灵动岛横屏时旋转到屏幕左侧/右侧（垂直条状 126.6×37pt），
    //       只覆盖屏幕高度中间 1/3（y≈133~260pt）。
    //       env(safe-area-inset-left/right) 返回整条侧边 59px 是保守值。
    // v2.30 曾对全部贴边元素加 env() 避让（过度适配，被用户否决）。
    // v2.31 曾对两个抽屉整体偏移（用户反馈头像/标题也被挪了）。
    // v2.32 精修: 只给频道列表项 #channelList 加安全区 padding；
    //       头像/退出/标题在顶部（y<133pt）保持原位；
    //       聊天面板完全不适配（用户明确要求）。
    if (m23Css.includes('M36') &&
        m23Css.includes('#channelList') &&
        m23Css.includes('padding-left: env(safe-area-inset-left') &&
        // 关键：sidebar-left / chat-panel 均不得整体偏移
        !m23Css.includes('.sidebar-left {\n            padding-left: env(safe-area-inset-left') &&
        !m23Css.includes('.chat-panel {\n            padding-right: env(safe-area-inset-right')) {
      ok('M36-1: 灵动岛横屏适配（仅频道列表项避让，头像/标题/聊天栏原位）');
    } else {
      fail('M36-1: 灵动岛适配', '未找到 v2.32 精修规则');
    }
    
    // M37/M38: 横屏聊天抽屉拉动与重开（v2.34）
    // M37 根因: initPanelSwipeResize 守卫只在初始化时判断一次 —
    //       竖屏打开页面时 isLandscape()=false 不 return，事件照常绑定；
    //       旋转横屏进入抽屉模式后 swipe 仍活跃 → 聊天面板往右拉被缩到
    //       0 宽 + hidden class；expandMobileChat 不清 hidden/inline style
    //       → 聊天再也打不开（CSS hidden transform 盖过 mobile-expanded）。
    // M37 修复: 1) swipe touchstart 运行时检查 isDrawerMode（旋转后禁用）；
    //       2) expandMobileChat 清理 hidden class + 内联 width/opacity/overflow/transform。
    // M38 精修（用户反馈 v2.33 禁得太彻底，要求保留拉动能力）:
    //       1) 移除初始化整体 return — 横屏直接加载也可绑定 swipe；
    //       2) 抽屉模式下聊天面板恢复拉动，但宽度下限 150px
    //          （DRAWER_CHAT_MIN_WIDTH）→ 拉不到 <80，永不触发 hidden；
    //       3) touchend 抽屉模式防御性不隐藏；侧边栏仍由 isDrawerMode 禁用。
    if (m23AppJs.includes('M37') &&
        m23AppJs.includes('const isDrawerMode = () => window.innerWidth <= 1024 && isLandscape()') &&
        m23AppJs.includes('DRAWER_CHAT_MIN_WIDTH') &&
        m23AppJs.includes("chatPanel.classList.remove('hidden')") &&
        m23AppJs.includes("chatPanel.style.width = ''") &&
        // M38: 抽屉模式聊天 touchstart 不再 return（允许拉动）
        !m23AppJs.includes('// M37: 运行时检查抽屉模式（旋转后进入抽屉模式时禁用 swipe）\n        if (isDrawerMode()) return;\n        if (chatPanel.offsetWidth === 0)')) {
      ok('M37-1: 横屏聊天抽屉可拉动且可重开（M38 精修：150px 下限 + expand 清理）');
    } else {
      fail('M37-1: 聊天抽屉拉动', '未找到 M38 修复逻辑');
    }
    
    // M39-1: 语音检测（v2.35）— P1-4 服务端 speaking-status 前端实现
    // 服务端早已有 speaking-status 广播（server.js 548行），前端零监听。
    // 实现: 本地 AnalyserNode 检测麦克风 RMS 音量（防抖阈值）→ 状态变化时
    //       emit speaking-status → 监听服务端广播维护 speakingUsers Set →
    //       在线用户列表/频道参与者头像高亮绿圈（.speaking class）。
    if (m23AppJs.includes('M39') &&
        m23AppJs.includes('speakingUsers') &&
        m23AppJs.includes('startSpeakingDetection') &&
        m23AppJs.includes('updateSpeakingDetection') &&
        m23AppJs.includes("socket.on('speaking-status'") &&
        m23AppJs.includes('SPEAKING_RMS_THRESHOLD') &&
        m23Css.includes('online-user-item.speaking') &&
        m23Css.includes('channel-participant-item.speaking')) {
      ok('M39-1: 语音检测实现（AnalyserNode 检测 + speaking-status 广播 + 高亮）');
    } else {
      fail('M39-1: 语音检测', '未找到 M39 实现');
    }
    
    // M40-1: 频道取消自动删除（v2.36）— P1-5 服务端 channel-delete-cancelled 前端实现
    // 服务端已有删除计时器机制（频道空→启动+广播 pendingDelete；有人加入→取消+广播
    // channel-delete-cancelled），但前端零监听、零 UI。
    // 实现: 1) 服务端新增 cancel-channel-delete 事件（房主主动取消）；
    //       2) 频道列表显示「即将删除」红色标记 + 倒计时（pendingDelete + deleteAt）；
    //       3) 右键菜单加「取消自动删除」（仅房主 + pendingDelete 时显示）；
    //       4) 监听 channel-delete-cancelled 刷新列表并清理倒计时。
    if (m23AppJs.includes('M40') &&
        m23AppJs.includes('ctxCancelDelete') &&
        m23AppJs.includes('cancel-channel-delete') &&
        m23AppJs.includes("socket.on('channel-delete-cancelled'") &&
        m23AppJs.includes('scheduleDeleteCountdown') &&
        m23Css.includes('channel-delete-tag') &&
        m23Html.includes('ctxCancelDelete')) {
      ok('M40-1: 频道取消自动删除（标记 + 倒计时 + 右键取消 + 监听刷新）');
    } else {
      fail('M40-1: 频道取消删除', '未找到 M40 实现');
    }
    
    // M41-1: 消息撤回（v2.37）— P1-1
    // 服务端已有 delete-message（作者/房主可撤）+ message-deleted 广播，前端零实现。
    // 实现: 1) addChatMessage 渲染时给消息元素加 data-msg-id；
    //       2) 自己的消息或房主可见撤回按钮（chat-message-delete），点击 emit
    //          delete-message（confirm 确认）；
    //       3) 监听 message-deleted 广播 → 从 DOM 与 chatMessagesList 移除该消息。
    if (m23AppJs.includes('M41') &&
        m23AppJs.includes('chat-message-delete') &&
        m23AppJs.includes("socket.emit('delete-message'") &&
        m23AppJs.includes("socket.on('message-deleted'") &&
        m23AppJs.includes('dataset.msgId') &&
        m23Css.includes('chat-message-delete')) {
      ok('M41-1: 消息撤回（撤回按钮 + delete-message + 广播移除）');
    } else {
      fail('M41-1: 消息撤回', '未找到 M41 实现');
    }
    
    // M42-1: 邀请链接（v2.37）— 新发现功能，前端完整缺失
    // 服务端已有 create-invite / join-by-invite / invite-created / invite-valid，
    // 前端零 UI 零 emit。实现: 1) 频道头部邀请按钮 + 邀请弹窗（次数/有效期选项 +
    // 链接展示 + 复制）；2) emit create-invite → 监听 invite-created 组装链接；
    // 3) URL ?invite=TOKEN 登录后自动 join-by-invite → invite-valid → 自动加入频道。
    if (m23AppJs.includes('M42') &&
        m23AppJs.includes('create-invite') &&
        m23AppJs.includes("socket.on('invite-created'") &&
        m23AppJs.includes("socket.on('invite-valid'") &&
        m23AppJs.includes('join-by-invite') &&
        m23AppJs.includes('buildInviteUrl') &&
        m23Html.includes('inviteModal') &&
        m23Html.includes('inviteBtn') &&
        m23Css.includes('invite-link-box')) {
      ok('M42-1: 邀请链接（生成/复制/URL自动加入）');
    } else {
      fail('M42-1: 邀请链接', '未找到 M42 实现');
    }
    
    // M43-1: 输入框工具栏（v2.38）— 仿飞书输入框 7 项功能
    // ① 表情面板（chatEmojiPanel + CHAT_EMOJIS 点击插入）
    // ② @ 提及（chatAtPanel 列频道成员，点击插入 @名字）
    // ③ 文字格式（chat-format-panel 粗体/斜体/删除线/行内代码包裹）
    // ④ 清空输入（toolbarClearBtn）
    // ⑤ 定时发送（服务端 schedule-message + schedule-confirmed）
    // ⑥ 输入框多行展开（textarea + toolbarExpandBtn + autoResizeChatInput）
    // ⑦ chatInput 从 input 改 textarea（Enter 发送、Shift+Enter 换行）
    if (m23AppJs.includes('M43') &&
        m23AppJs.includes('CHAT_EMOJIS') &&
        m23AppJs.includes('chatEmojiPanel') &&
        m23AppJs.includes('chatAtPanel') &&
        m23AppJs.includes('schedule-message') &&
        m23AppJs.includes('schedule-confirmed') &&
        m23AppJs.includes('autoResizeChatInput') &&
        m23Html.includes('chatToolbar') &&
        m23Html.includes('chatEmojiPanel') &&
        m23Html.includes('chatAtPanel') &&
        m23Html.includes('chatSchedulePanel') &&
        m23Html.includes('<textarea id="chatInput"') &&
        m23Css.includes('chat-toolbar') &&
        m23Css.includes('chat-emoji-panel') &&
        m23Css.includes('chat-at-panel') &&
        m23Css.includes('chat-format-panel')) {
      ok('M43-1: 输入框工具栏（表情/@提及/格式/清空/定时发送/多行展开）');
    } else {
      fail('M43-1: 输入框工具栏', '未找到 M43 实现');
    }
    
    // M44-1: 移动端全屏聊天页（v2.39）— 参考手机飞书
    // ① 竖屏展开聊天 → chatPanel.mobile-fullscreen 全屏化
    // ② 在线用户区隐藏（成员移到右上角 mobileMembersBtn）
    // ③ 成员底部弹出面板（mobileMembersOverlay/Sheet/List）
    // ④ 飞书风格气泡（自己 #4f6ef7 右 / 别人灰左）
    // ⑤ 旋转时同步 fullscreen 状态（resize 监听）
    if (m23AppJs.includes('M44') &&
        m23AppJs.includes('mobileMembersBtn') &&
        m23AppJs.includes('mobileMembersOverlay') &&
        m23AppJs.includes('buildMobileMembersList') &&
        m23AppJs.includes('mobile-fullscreen') &&
        m23AppJs.includes('closeMobileMembersPanel') &&
        m23Html.includes('mobileMembersBtn') &&
        m23Html.includes('mobileMembersOverlay') &&
        m23Css.includes('mobile-fullscreen') &&
        m23Css.includes('mobile-members-sheet') &&
        m23Css.includes('mobile-member-item')) {
      ok('M44-1: 移动端全屏聊天页（飞书风格 + 成员面板 + 气泡）');
    } else {
      fail('M44-1: 移动端全屏聊天页', '未找到 M44 实现');
    }

    // M45-1: 键盘避让 + 图片按钮并入工具栏（v2.40）
    // ① 竖屏全屏聊天输入框聚焦时按 visualViewport 收缩面板（防键盘遮挡）
    // ② 图片按钮移入工具栏按钮行（chatFileBtn 在 chatToolbar 内）
    // ③ 按钮顺序对齐飞书默认输入栏：表情→@→图片→格式→清空→定时→展开
    const toolbarIdx = (id) => m23Html.indexOf(id);
    const emojiIdx = toolbarIdx('toolbarEmojiBtn');
    const atIdx = toolbarIdx('toolbarAtBtn');
    const fileIdx = toolbarIdx('chatFileBtn');
    const formatIdx = toolbarIdx('toolbarFormatBtn');
    const clearIdx = toolbarIdx('toolbarClearBtn');
    const scheduleIdx = toolbarIdx('toolbarScheduleBtn');
    const expandIdx = toolbarIdx('toolbarExpandBtn');
    const inOrder = emojiIdx !== -1 && atIdx !== -1 && fileIdx !== -1 && formatIdx !== -1 &&
      clearIdx !== -1 && scheduleIdx !== -1 && expandIdx !== -1 &&
      emojiIdx < atIdx && atIdx < fileIdx && fileIdx < formatIdx &&
      formatIdx < clearIdx && clearIdx < scheduleIdx && scheduleIdx < expandIdx;
    const fileInToolbar = m23Html.indexOf('chatFileBtn') > m23Html.indexOf('<div class="chat-toolbar') &&
      m23Html.indexOf('chatFileBtn') < m23Html.indexOf('</div>\n                <textarea id="chatInput"');
    if (m23AppJs.includes('M45') &&
        m23AppJs.includes('syncChatKeyboardViewport') &&
        m23AppJs.includes("visualViewport.addEventListener('resize'") &&
        m23AppJs.includes('focusin') &&
        m23AppJs.includes('.chat-input-area') &&
        m23Css.includes('.chat-toolbar .chat-file-btn') &&
        fileInToolbar && inOrder) {
      ok('M45-1: 键盘避让（visualViewport 收缩）+ 图片按钮并入工具栏（飞书顺序）');
    } else {
      fail('M45-1: 键盘避让/工具栏顺序', '未找到 M45 实现或按钮顺序不符');
    }

    // M46-1: 底部安全区兜底（v2.41）— 安卓/微信 WebView env()=0 时输入栏贴底被手势条裁切
    // ① CSS 用 padding-bottom: calc(... + env(safe-area-inset-bottom)) 替代 margin 方式
    // ② JS 检测 env 未生效（padding-bottom 不足）时手动补 30px 底部间距
    if (m23AppJs.includes('M46') &&
        m23AppJs.includes('applySafeAreaBottom') &&
        m23AppJs.includes("area.style.paddingBottom = '30px'") &&
        m23AppJs.includes('SAFE_AREA_THRESHOLD') &&
        m23Css.includes('padding-bottom: calc(6px + env(safe-area-inset-bottom, 0px))') &&
        !m23Css.includes('margin-bottom: env(safe-area-inset-bottom, 0px)')) {
      ok('M46-1: 底部安全区兜底（env()=0 安卓兜底 30px）');
    } else {
      fail('M46-1: 底部安全区兜底', '未找到 M46 实现');
    }

    // M47-1: 竖屏聊天面板全屏加固（v2.42）— 防"聊天框在画布下方"
    // ① 竖屏判断改用宽高比（innerHeight>innerWidth），兼容安卓 WebView orientation 误报
    // ② expand/collapse/resize 全路径清理键盘避让残留内联高度（防面板卡在部分高度）
    // ③ 键盘避让对 bottom sheet/抽屉展开态同样生效（面板锚定可视区顶部）
    if (m23AppJs.includes('M47') &&
        m23AppJs.includes('window.innerHeight > window.innerWidth') &&
        m23AppJs.includes('chatPanel.style.minHeight = \'\'') &&
        m23AppJs.includes('chatPanel.style.maxHeight = \'\'') &&
        m23AppJs.includes("chatPanel.style.bottom = 'auto'") &&
        m23AppJs.includes("typeof syncChatKeyboardViewport === 'function'") &&
        !m23AppJs.includes("!window.matchMedia('(orientation: landscape)').matches")) {
      ok('M47-1: 竖屏全屏加固（宽高比判断 + 残留清理 + 键盘避让全覆盖）');
    } else {
      fail('M47-1: 竖屏全屏加固', '未找到 M47 实现');
    }

    // M48-1: 面板高度始终跟随可视视口（v2.43；v2.57 回退后恢复 height=vv）
    // ① iOS Safari viewport-fit=cover 下 height:100% 基于含地址栏的布局视口 → 输入栏沉底；
    //    改为面板高度恒等于 visualViewport.height（键盘/地址栏都会压缩可视区）
    // ② viewport meta 加 interactive-widget=resizes-content（安卓键盘弹出时布局视口自动收缩）
    // ③ expandMobileChat 展开时立即同步，不等 resize 事件
    if (m23AppJs.includes('M48') &&
        m23AppJs.includes('window.innerWidth <= 1024') &&
        m23AppJs.includes('chatPanel.style.height = vv.height + \'px\'') &&
        !m23AppJs.includes('kbShown = isChatInputActive()') &&
        m23Html.includes('interactive-widget=resizes-content') &&
        m23AppJs.includes('展开后立即同步面板高度')) {
      ok('M48-1: 面板高度跟随可视视口（iOS/安卓地址栏 + 键盘全覆盖）');
    } else {
      fail('M48-1: 面板高度跟随可视视口', '未找到 M48 实现');
    }

    // M49-1: 移动端工具栏移到输入框下方（v2.44）— 对齐飞书"输入框在上、工具栏贴键盘"布局
    if (m23Css.includes('M49') &&
        m23Css.includes('.chat-input-area .chat-input') &&
        m23Css.includes('order: 4') &&
        m23Css.includes('.chat-input-area .chat-toolbar') &&
        m23Css.includes('order: 5')) {
      ok('M49-1: 移动端工具栏移至输入框下方（对齐飞书）');
    } else {
      fail('M49-1: 移动端工具栏位置', '未找到 M49 order 规则');
    }

    // M50-1: 键盘弹出时强制面板全屏覆盖主内容区（v2.45）— 修复"共享视频露出来"
    // ① ensureChatPanelFullscreen：任何路径展开 + 竖屏 → 补 mobile-fullscreen
    // ② collapseMobileChat 收起时 blur 输入框（防键盘残留，主界面+键盘露出共享视频）
    // ③ focusin/resize 独立绑定 ensure（即使 visualViewport 不存在也生效）
    if (m23AppJs.includes('M50') &&
        m23AppJs.includes('ensureChatPanelFullscreen') &&
        m23AppJs.includes("chatPanel.classList.add('mobile-fullscreen')") &&
        m23AppJs.includes('.chat-input-area') &&
        m23AppJs.includes('activeEl.blur()') &&
        m23AppJs.includes("document.addEventListener('focusin', ensureChatPanelFullscreen)")) {
      ok('M50-1: 键盘弹出强制全屏（防共享视频露出）+ 收起关键盘');
    } else {
      fail('M50-1: 键盘弹出强制全屏', '未找到 M50 实现');
    }

    // M51-1: 全屏聊天面板 z-index 400（v2.46）— 汉堡菜单 z-index 300 挡返回按钮
    // 根因：sidebar-toggle z-index 300 > 面板 200 → 返回按钮被汉堡盖住点不到
    if (m23Css.includes('M51') &&
        m23Css.includes('.chat-panel.mobile-fullscreen') &&
        m23Css.includes('z-index: 400;')) {
      ok('M51-1: 全屏聊天面板 z-index 400（盖过汉堡 300，返回按钮可点）');
    } else {
      fail('M51-1: 面板 z-index 层级', '未找到 M51 z-index 400');
    }

    // M52-1: 键盘动画结束后延迟重同步面板高度（v2.47）
    // 防止键盘弹出动画中间态 vv 被捕获 → 面板卡小高度 → 工具栏浮顶/共享视频露出
    if (m23AppJs.includes('M52') &&
        m23AppJs.includes('kbSettleTimer') &&
        m23AppJs.includes('setTimeout(() => {') &&
        m23AppJs.includes('}, 400)')) {
      ok('M52-1: 键盘动画结束延迟重同步面板高度');
    } else {
      fail('M52-1: 键盘动画重同步', '未找到 M52 延迟重同步');
    }

    // M53-1: 键盘弹出时面板 z-index 500 + 锁定滚动（v2.48，M54 起用 lockBodyScroll）
    // 终极兜底：无论面板状态/模式，键盘弹出时强制面板盖过共享视频
    if (m23AppJs.includes('M53') &&
        m23AppJs.includes("chatPanel.style.zIndex = '500'") &&
        m23AppJs.includes('lockBodyScroll()') &&
        m23AppJs.includes("chatPanel.style.zIndex = ''")) {
      ok('M53-1: 键盘弹出强制面板 z-index 500 + 锁定滚动');
    } else {
      fail('M53-1: 键盘弹出强制覆盖', '未找到 M53 zIndex/lockBodyScroll');
    }

    // M54-1: 键盘弹出防滚动（v2.49，v2.51 改 html overflow 锁滚动）
    // M65: scrollTo(0,0) 已移除（v2.60）— 与 M64 offsetTop 补偿冲突造成标题瞬移竞态，
    // 防滚动核心是 html overflow 锁定，scrollTo 不再需要（M65-1 单独断言其移除）。
    if (m23AppJs.includes('M54') &&
        m23AppJs.includes('function lockBodyScroll') &&
        m23AppJs.includes("document.documentElement.style.overflow = 'hidden'") &&
        m23AppJs.includes('function unlockBodyScroll')) {
      ok('M54-1: 键盘弹出防滚动（html overflow 锁定）');
    } else {
      fail('M54-1: 键盘弹出防滚动', '未找到 M54 lockBodyScroll');
    }

    // M56-1: 输入框聚焦时强制展开面板（v2.51）— 终极保险
    if (m23AppJs.includes('M56') &&
        m23AppJs.includes('function forceChatPanelOpenOnFocus') &&
        m23AppJs.includes("chatPanel.classList.add('mobile-expanded')") &&
        m23AppJs.includes("document.addEventListener('focusin', forceChatPanelOpenOnFocus)")) {
      ok('M56-1: 输入框聚焦强制展开面板（终极保险）');
    } else {
      fail('M56-1: 输入框聚焦强制展开', '未找到 M56');
    }

    // M57-1: 收起态面板强制高度 100%（v2.52）— CSS !important 防 inline 残留
    // 键盘避让残留 inline height 让 translateY(100%) 收起不彻底 → 面板部分显示在顶部
    if (m23Css.includes('M57') &&
        m23Css.includes('.chat-panel:not(.mobile-expanded)') &&
        m23Css.includes('height: 100% !important;') &&
        m23Css.includes('bottom: 0 !important;')) {
      ok('M57-1: 收起态强制高度 100%（防面板残留在屏幕顶部）');
    } else {
      fail('M57-1: 收起态强制高度', '未找到 M57 !important 规则');
    }

    // M58-1: 键盘弹出时隐藏主内容区（v2.53）— 输入法工具条半透明透出共享视频
    if (m23AppJs.includes('M58') &&
        m23AppJs.includes('function hideMainContentOnKb') &&
        m23AppJs.includes('.current-channel') &&
        m23AppJs.includes("mc.style.display = 'none'") &&
        m23AppJs.includes('showMainContentOnKbClose')) {
      ok('M58-1: 键盘弹出隐藏主内容区（防工具条透出共享视频）');
    } else {
      fail('M58-1: 键盘弹出隐藏主内容区', '未找到 M58');
    }

    // M59-1: 收起面板时恢复主内容区 + 共享视频播放（v2.54）
    if (m23AppJs.includes('M59') &&
        m23AppJs.includes('showMainContentOnKbClose();') &&
        m23AppJs.includes("sv.play().catch(() => {})")) {
      ok('M59-1: 收起面板恢复主内容区 + 共享视频播放');
    } else {
      fail('M59-1: 收起面板恢复主内容区', '未找到 M59');
    }

    // M60-1: 键盘收起后延迟恢复主内容区（v2.55）— 防布局跳变动画
    if (m23AppJs.includes('M60') &&
        m23AppJs.includes('function scheduleShowMainContent') &&
        m23AppJs.includes('kbRestoreTimer') &&
        m23AppJs.includes('scheduleShowMainContent();')) {
      ok('M60-1: 键盘收起延迟恢复主内容区（防跳变）');
    } else {
      fail('M60-1: 键盘收起延迟恢复', '未找到 M60 scheduleShowMainContent');
    }

    // M62-1: 画面回退 v2.55 逻辑（v2.57）— 撤销 M61（40% 下半部分），恢复全屏+隐藏主内容区
    if (m23AppJs.includes('M62') &&
        m23AppJs.includes('chatPanel.style.height = vv.height + \'px\'') &&
        m23AppJs.includes('hideMainContentOnKb();')) {
      ok('M62-1: 回退 v2.55 画面（全屏 + 隐藏主内容区 + 延迟恢复）');
    } else {
      fail('M62-1: 回退 v2.55', '未找到 M62 回退逻辑');
    }

    // M63-1: 面板高度过渡动画（v2.58）— 消除键盘弹出/收起时高度突变的跳动
    if (m23Css.includes('M63') &&
        m23Css.includes('.chat-panel.mobile-fullscreen') &&
        m23Css.includes('transition: height 0.2s ease')) {
      ok('M63-1: 面板高度过渡动画（消除跳动）');
    } else {
      fail('M63-1: 面板高度过渡动画', '未找到 M63 transition');
    }

    // M64-1: 历史：top 跟随 vv.offsetTop（v2.59）+ vv scroll 监听 + CSS 去 top 过渡。
    // M67 改为锁死页面高度方案（top 固定 0），vv scroll 监听保留作为兜底，
    // CSS 去 top 过渡保留（防滑动）。此断言只验证这些历史痕迹仍然存在。
    if (m23AppJs.includes('M64') &&
        m23AppJs.includes("visualViewport.addEventListener('scroll'") &&
        m23Css.includes('M64') &&
        !m23Css.includes('top 0.2s ease')) {
      ok('M64-1: vv scroll 监听保留 + CSS 无 top 过渡（M67 锁高度方案的兜底）');
    } else {
      fail('M64-1: vv scroll 监听', '未找到 M64 遗留监听/CSS 去 top 过渡');
    }

    // M70-1: 最终方案（v2.65）— offsetTop 补偿 + rAF 循环，去掉 scrollTo。
    // 关键认知：iOS 键盘弹出滚动的是 visual viewport（offsetTop），scrollTo 对
    // offsetTop 无效且和补偿打架（M64/M66 失败根源）。面板 top=offsetTop 补偿
    // → 视觉位置恒 0；同时隐藏 .main-controls 防透明键盘透出共享屏幕按钮。
    if (m23AppJs.includes('M70') &&
        m23AppJs.includes('(vv.offsetTop || 0) + \'px\'') &&
        m23AppJs.includes('function startKbCompensateLoop') &&
        m23AppJs.includes('requestAnimationFrame(tick)') &&
        !m23AppJs.includes('window.scrollTo(0, 0)') &&
        m23AppJs.includes('.main-controls') &&
        m23AppJs.includes('mctrl.style.display = \'none\'')) {
      ok('M70-1: offsetTop 补偿 + rAF 循环 + 去 scrollTo + 隐藏控制栏');
    } else {
      fail('M70-1: 最终键盘方案', '未找到 M70 组合方案');
    }

    // M69-1: 点开键盘时聊天记录默认滚到底部（v2.64）— 输入框聚焦（forceChatPanelOpenOnFocus）
    // 时调用 scrollChatToBottom()，立即滚 + 400ms 后再滚（键盘动画会改变消息区高度）。
    if (m23AppJs.includes('M69') &&
        m23AppJs.includes('function scrollChatToBottom') &&
        m23AppJs.includes('messages.scrollTop = messages.scrollHeight') &&
        m23AppJs.includes('scrollToBottomTimer = setTimeout') &&
        m23AppJs.includes('scrollChatToBottom();')) {
      ok('M69-1: 点开键盘聊天记录滚到底部（立即 + 400ms 防动画半路）');
    } else {
      fail('M69-1: 点开键盘滚到底部', '未找到 M69 scrollChatToBottom');
    }

    // M55-1: 键盘弹出时跳过 resize 布局重算（v2.50）
    // iOS/WebView 键盘弹出触发 resize + matchMedia(landscape) 误报 → 面板被收起
    if (m23AppJs.includes('M55') &&
        m23AppJs.includes('const kbActive = vv && vv.height < (window.innerHeight - 40)') &&
        m23AppJs.includes('if (kbActive) return;')) {
      ok('M55-1: 键盘弹出跳过 resize 重算（防面板被误收起）');
    } else {
      fail('M55-1: 键盘弹出跳过 resize', '未找到 M55 kbActive 保护');
    }
  }

  // ─────────────────────────────────────
  // 结果
  // ─────────────────────────────────────
  printResults();
}

function printResults() {
  console.log('\n' + '='.repeat(50));
  console.log(`📊 测试结果: ${passed} 通过, ${failed} 失败, 共 ${total} 项`);
  if (failures.length > 0) {
    console.log('\n失败详情:');
    failures.forEach((f, i) => console.log(`  ${i + 1}. ${f.name}: ${f.reason}`));
  }
  console.log('='.repeat(50));
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(e => {
  console.error('测试异常:', e);
  process.exit(1);
});

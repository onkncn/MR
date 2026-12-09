const express = require('express');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const cors = require('cors');

// 加载配置
const configPath = path.join(__dirname, 'config.json');
if (!fs.existsSync(configPath)) {
  console.error('❌ config.json 不存在，请复制 config_example.json 并填写配置：');
  console.error('   cp config_example.json config.json');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const app = express();

const options = {
  key: fs.readFileSync(path.resolve(__dirname, config.ssl.key)),
  cert: fs.readFileSync(path.resolve(__dirname, config.ssl.cert))
};

const server = https.createServer(options, app);
const io = new Server(server, {
  cors: config.cors,
  // SO4: 50MB 传输上限（S6 data URL 100KB 产品限制已按用户要求移除，图片大小仅剩此物理上限），
  // 保留余量给 WebRTC SDP（可达数 MB）和多条并发消息
  maxHttpBufferSize: 50 * 1024 * 1024
});

app.use(cors());
app.use(express.json()); // BUGFIX: N1 解析 JSON body（用于 /api/nuke）
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false, lastModified: false,
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' wss: https:; font-src 'self' data:;");
  }
}));

// 提供 ICE 服务器配置给客户端
app.get('/api/config', (req, res) => {
  res.json({ iceServers: config.iceServers });
});

// BUGFIX: N1 清空所有频道/消息/连接，返回首页（部署前使用）
app.post('/api/nuke', (req, res) => {
  const secret = req.body?.secret;
  const expectedSecret = config.nukeSecret || 'mr-nuke-default';
  if (secret !== expectedSecret) {
    console.warn('[Nuke] 密钥验证失败，来自:', req.ip);
    return res.status(403).json({ error: 'unauthorized: invalid nukeSecret' });
  }

  console.log('[Nuke] 开始清空所有频道、消息、连接...');

  // 1. 通知所有客户端被踢出（返回首页）
  io.emit('nuked', { reason: '管理员已清空所有频道，即将返回首页' });

  // 2. 踢出所有用户，清理频道状态
  for (const [id, socket] of io.sockets.sockets) {
    if (socket.currentChannel) {
      socket.leave(socket.currentChannel);
    }
    socket.currentChannel = null;
  }

  // 3. 清理所有 delete 定时器
  for (const [id, timer] of deleteTimers) {
    clearTimeout(timer);
  }
  deleteTimers.clear();

  // 4. 清空所有内存状态
  channels.clear();
  channelMessages.clear();
  joinTimers.clear();
  screenShareStatus.clear();
  screenShareSurface.clear();
  for (const [chId, pendMap] of remoteControlPending) {
    for (const [, p] of pendMap) clearTimeout(p.timer);
  }
  remoteControlPending.clear();
  remoteControlSessions.clear();
  mutedUsers.clear();
  typingUsers.clear();
  activeUsernames.clear();
  userSockets.clear();

  // 5. 立即写入空文件（不走 debouncedSave）
  try {
    fs.writeFileSync(CHANNELS_FILE, JSON.stringify({}, null, 2));
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify({}, null, 2));
    console.log('[Nuke] 数据文件已清空');
  } catch (err) {
    console.error('[Nuke] 文件写入失败:', err.message);
    return res.status(500).json({ error: 'file write failed' });
  }

  // 6. 通知 channel-updated（清空频道列表）
  io.emit('channel-updated', null);

  const usersCount = io.sockets.sockets.size;
  console.log(`[Nuke] 完成！已清空所有数据，${usersCount} 个连接已通知`);
  res.json({ ok: true, message: `已清空所有频道、消息、连接（${usersCount} 个用户已通知）` });
});

// ====== 频道持久化 ======
const DATA_DIR = path.join(__dirname, 'data');
const CHANNELS_FILE = path.join(DATA_DIR, 'channels.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ---- Web Push（装机 PWA 消息推送：订阅存储 + VAPID；web-push 未装则整段静默降级）----
const PUSH_SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json')
let webPush = null
try { webPush = require('web-push') } catch (e) { console.log('[push] web-push 未安装，推送能力关闭') }
if (webPush && config.pushVapidPublicKey && config.pushVapidPrivateKey) {
  try { webPush.setVapidDetails('mailto:admin@onkn.cn', config.pushVapidPublicKey, config.pushVapidPrivateKey) }
  catch (e) { console.log('[push] VAPID 初始化失败: ' + e.message); webPush = null }
}
function readPushSubs() {
  try { return JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf-8')) } catch (e) { return [] }
}
function writePushSubs(list) {
  try { fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(list, null, 2)) } catch (e) { /* ignore */ }
}
function sendChatPush(channelName, sender, message) {
  if (!webPush) return
  let subs = []
  try { subs = readPushSubs().filter((x) => x && x.endpoint && x.user && x.user !== sender) } catch (e) { return }
  if (!subs.length) return
  const body = (message && String(message).startsWith('data:')) ? '[图片/视频]' : String(message || '').slice(0, 80)
  const payload = JSON.stringify({ title: String(channelName || '会议消息').slice(0, 40), body: String(sender || '') + '：' + body })
  for (const sub of subs) {
    try { webPush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 60 }).catch(() => {}) }
    catch (e) { /* 单条失败不影响其它 */ }
  }
}

function loadChannels() {
  try {
    if (fs.existsSync(CHANNELS_FILE)) {
      const data = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf-8'));
      const m = new Map();
      for (const [id, ch] of Object.entries(data)) {
        m.set(id, {
          id,
          name: ch.name,
          users: new Set(),
          password: ch.password || null,
          owner: ch.owner || null,
          createdAt: ch.createdAt || Date.now(),
          personTime: ch.personTime || 0
        });
      }
      return m;
    }
  } catch (e) { console.error('加载频道数据失败:', e); }
  return new Map();
}

let channelsDirty = false;
let messagesDirty = false;
let saveTimer = null;

function debouncedSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    let retry = false;
    // BUGFIX: R8 仅在写入成功后才清除 dirty 标志，防止写失败丢数据
    if (channelsDirty) {
      try {
        const obj = {};
        channels.forEach((ch, id) => {
          obj[id] = { name: ch.name, password: ch.password, owner: ch.owner, createdAt: ch.createdAt, personTime: ch.personTime || 0 };
        });
        fs.writeFileSync(CHANNELS_FILE, JSON.stringify(obj, null, 2));
        channelsDirty = false;
      } catch(e) { console.error('保存频道失败:', e); retry = true; }
    }
    if (messagesDirty) {
      try {
        const obj = {};
        channelMessages.forEach((msgs, id) => { obj[id] = msgs; });
        fs.writeFileSync(MESSAGES_FILE, JSON.stringify(obj, null, 2));
        messagesDirty = false;
      } catch(e) { console.error('保存消息失败:', e); retry = true; }
    }
    // 任一保存失败则重试
    if (retry) setTimeout(debouncedSave, 2000);
  }, 1000);
}

function saveChannels() {
  channelsDirty = true;
  debouncedSave();
}

const channels = loadChannels();
const screenShareStatus = new Map();
const inviteTokens = new Map(); // token -> { channelId, createdAt, maxUses, uses }
const mutedUsers = new Map();  // channelId -> Set<userId>
const joinTimers = new Map();  // channelId -> Map<userId, joinTimestamp>
const deleteTimers = new Map(); // channelId -> timeout handle
const typingUsers = new Map(); // channelId -> Map<userId, timeout>
const userIps = new Map(); // userId -> ip
// RC (v2.67): 远程控制状态
const screenShareSurface = new Map();    // channelId -> Map<userId, 'browser'|'window'|'monitor'|''>
const remoteControlSessions = new Map(); // channelId -> Map<sharerName, controllerName>
const remoteControlPending = new Map();  // channelId -> Map<sharerName, { controller, timer }>
const MAX_MESSAGES = 200; // 每频道最多存储消息数
const MAX_TEXT_MESSAGE_LENGTH = 5000; // S6: 文本消息最大长度

// P1: 用户-连接索引，替代 O(n) 遍历
const userSockets = new Map(); // username -> Set<socketId>

// S2: 活跃用户名集合，防止同名冒充
const activeUsernames = new Set();

// S4: 速率限制
const rateLimitMap = new Map(); // key -> { count, resetAt }

// v3.2.0 + v3.3.0: 直接语音呼叫（mode:'create' 双方空闲新建频道）& 频道内拉人（mode:'pull' 拉人进当前频道）
const pendingDirectCalls = new Map(); // callId -> { id, mode, caller, callee, channelId, channelName, createdAt, timer }
const pullJoinGrants = new Map();     // `${username}:${channelId}` -> expiresAt（受邀加入密码频道的 30s 一次性豁免）

function emitToUser(username, event, payload) {
  const sids = userSockets.get(username);
  if (!sids) return false;
  let sent = false;
  for (const sid of sids) {
    const s = io.sockets.sockets.get(sid);
    if (s) {
      s.emit(event, payload);
      sent = true;
    }
  }
  return sent;
}

function isUserInAnyChannel(username) {
  for (const ch of channels.values()) {
    if (ch.users && ch.users.has(username)) return true;
  }
  return false;
}

function findPendingCallForUser(username) {
  for (const call of pendingDirectCalls.values()) {
    if (call.caller === username || call.callee === username) return call;
  }
  return null;
}

function sendDirectCallPush(targetUser, caller, channelName = '') {
  if (!webPush) return;
  let subs = [];
  try { subs = readPushSubs().filter((x) => x && x.endpoint && x.user === targetUser); } catch (e) { return; }
  if (!subs.length) return;
  const payload = JSON.stringify(channelName
    ? { title: '📞 频道语音邀请', body: `${caller} 拉你加入频道「${channelName}」，点击加入` }
    : { title: '📞 语音呼叫', body: `${caller} 邀请你语音通话，点击接听` });
  for (const sub of subs) {
    try { webPush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 30 }).catch(() => {}); }
    catch (e) {}
  }
}

function cancelPendingCallsForUser(username, reason, msgForOther, opts = {}) {
  for (const [callId, call] of pendingDirectCalls) {
    if (call.caller !== username && call.callee !== username) continue;
    if (opts.onlyPullFromChannelId && !(call.mode === 'pull' && call.caller === username && call.channelId === opts.onlyPullFromChannelId)) {
      continue;
    }
    if (opts.skipOwnPullAsCaller && call.mode === 'pull' && call.caller === username) {
      continue;
    }
    clearTimeout(call.timer);
    pendingDirectCalls.delete(callId);
    const other = call.caller === username ? call.callee : call.caller;
    emitToUser(other, 'direct-call-ended', { callId, reason, message: msgForOther });
    emitToUser(username, 'direct-call-ended', { callId, reason, message: '' });
  }
}

// 启动时为空频道恢复删除计时器（服务器重启后 deleteTimers 会丢失）
for (const [channelId, channel] of channels) {
  if (channel.users.size === 0) {
    const delay = calcDeleteDelay(channel.personTime || 0);
    console.log(`恢复空闲频道删除计时: ${channel.name} (${channelId}) → ${Math.round(delay/1000/60)} 分钟后删除`);
    const timer = setTimeout(() => {
      if (channels.has(channelId) && channels.get(channelId).users.size === 0) {
        deleteChannel(channelId, channels.get(channelId));
      }
    }, delay);
    deleteTimers.set(channelId, timer);
  }
}

// 定期清理过期邀请令牌（每 10 分钟）
setInterval(() => {
  const now = Date.now();
  for (const [token, invite] of inviteTokens) {
    if (now - invite.createdAt > invite.expiresIn) {
      inviteTokens.delete(token);
    }
  }
}, 10 * 60 * 1000);

// ====== 消息持久化 ======
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');

function loadMessages() {
  try {
    if (fs.existsSync(MESSAGES_FILE)) {
      const data = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf-8'));
      const m = new Map();
      for (const [id, msgs] of Object.entries(data)) {
        m.set(id, msgs || []);
      }
      return m;
    }
  } catch (e) { console.error('加载消息数据失败:', e); }
  return new Map();
}

function saveMessages() {
  messagesDirty = true;
  debouncedSave();
}

const channelMessages = loadMessages();

// ====== S5: 密码哈希与验证 ======
function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(plainPassword, salt, 64).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(plainPassword, stored) {
  // 向后兼容：无冒号即为明文密码
  if (!stored || stored.indexOf(':') === -1) {
    return plainPassword === stored;
  }
  const [salt, hash] = stored.split(':');
  const verify = crypto.scryptSync(plainPassword, salt, 64);
  const hashBuf = Buffer.from(hash, 'hex');
  if (verify.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(verify, hashBuf);
}

// ====== S4: 速率限制 ======
function checkRate(socket, eventName, maxPerMinute) {
  const key = socket.id + ':' + eventName;
  const now = Date.now();
  let entry = rateLimitMap.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 60000 };
    rateLimitMap.set(key, entry);
  }
  entry.count++;
  return entry.count <= maxPerMinute;
}

// S3: 根据用户名查找目标 socket（单播用）
function findSocketByUsername(username) {
  const socketIds = userSockets.get(username);
  if (!socketIds) return null;
  for (const id of socketIds) {
    const s = io.sockets.sockets.get(id);
    if (s && s.username === username && s.currentChannel) return s;
  }
  return null;
}

// 定期清理过期的速率限制条目（每 5 分钟）
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(key);
  }
}, 5 * 60 * 1000);

// ====== Socket.IO ======
io.on('connection', (socket) => {
  console.log('用户连接:', socket.id);

  socket.on('login', (username) => {
    if (!username || typeof username !== 'string') return;
    const name = username.trim();
    if (name.length === 0 || name.length > 20) return;
    // S2: 用户名去重防冒充 — 同一用户名已在线的连接会被拒绝（同一 socket 允许重登刷新）
    if (activeUsernames.has(name) && socket.username !== name) {
      socket.emit('login-error', '该用户名已在线，请换一个名字');
      return;
    }
    // 同一 socket 重登：清理旧索引再重新注册
    if (socket.username && socket.username !== name) {
      const oldSockets = userSockets.get(socket.username);
      if (oldSockets) { oldSockets.delete(socket.id); if (oldSockets.size === 0) { userSockets.delete(socket.username); activeUsernames.delete(socket.username); } }
    }
    socket.username = name;
    activeUsernames.add(name);
    // P1: 维护用户-连接索引
    if (!userSockets.has(name)) userSockets.set(name, new Set());
    userSockets.get(name).add(socket.id);

    // 追踪用户 IP
    const clientIp = socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim()
      || socket.handshake.address
      || socket.request.connection?.remoteAddress;
    userIps.set(name, clientIp);

    // 广播新用户上线（给所有已连接客户端）
    socket.broadcast.emit('user-online', { name, ip: clientIp });

    // 构建当前所有在线用户列表返回给登录者
    const onlineUsers = [];
    for (const [uname, uip] of userIps) {
      onlineUsers.push({ name: uname, ip: uip });
    }
    socket.emit('online-users', onlineUsers);

    socket.emit('channel-list', Array.from(channels.entries()).map(([id, ch]) => ({
      id,
      name: ch.name,
      users: Array.from(ch.users),
      hasPassword: !!ch.password,
      owner: ch.owner,
      personTime: ch.personTime || 0,
      pendingDelete: deleteTimers.has(id)
    })));
  });

  // 创建频道（支持密码）
  socket.on('create-channel', (data) => {
    if (!socket.username) return;
    // S4: 速率限制 — 5次/分钟
    if (!checkRate(socket, 'create-channel', 5)) return;
    const name = typeof data === 'string' ? data : data.name;
    if (!name || typeof name !== 'string') return;
    const trimmedName = name.trim();
    if (trimmedName.length === 0 || trimmedName.length > 30) return;
    const plainPassword = typeof data === 'object' ? data.password : null;
    // S5: 密码哈希存储
    const hashedPassword = plainPassword ? hashPassword(plainPassword) : null;
    const channelId = generateRoomId();
    channels.set(channelId, {
      id: channelId,
      name: trimmedName,
      users: new Set(),
      password: hashedPassword || null,
      owner: socket.username,
      createdAt: Date.now(),
      personTime: 0
    });
    saveChannels();
    io.emit('channel-created', {
      id: channelId,
      name: trimmedName,
      users: [],
      hasPassword: !!hashedPassword,
      owner: socket.username,
      personTime: 0,
      pendingDelete: false
    });
  });

  // 加入频道（密码验证）
  socket.on('join-channel', (data) => {
    if (!socket.username) return;
    // S4: 速率限制 — 10次/分钟
    if (!checkRate(socket, 'join-channel', 10)) return;
    const channelId = typeof data === 'string' ? data : data.channelId;
    const password = typeof data === 'object' ? data.password : undefined;
    const userId = socket.username;
    const channel = channels.get(channelId);
    if (!channel) return socket.emit('join-error', '频道不存在');

    // S5: 密码哈希验证（向后兼容明文密码；若持有频道内拉人一次性授权 pullJoinGrants 则豁免密码）
    const grantKey = `${userId}:${channelId}`;
    const grantExp = pullJoinGrants.get(grantKey);
    const hasPullGrant = Boolean(grantExp && grantExp > Date.now());
    if (hasPullGrant) pullJoinGrants.delete(grantKey);
    if (channel.password && !hasPullGrant && !verifyPassword(password || '', channel.password)) {
      return socket.emit('join-error', '密码错误');
    }

    // 若用户此时仍有未接听的直接呼叫，加入其他频道时自动取消该呼叫
    cancelPendingCallsForUser(userId, 'busy', `${userId} 已加入其他频道`, { skipOwnPullAsCaller: true });

    socket.join(channelId);
    socket.currentChannel = channelId;
    socket.userId = userId;
    socket._leaving = false; // SO2: 重置离开标志，允许后续正常离开
    channel.users.add(userId);

    // 追踪用户 IP
    const clientIp = socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim()
      || socket.handshake.address
      || socket.request.connection?.remoteAddress;
    userIps.set(userId, clientIp);

    // 记录加入时间
    if (!joinTimers.has(channelId)) joinTimers.set(channelId, new Map());
    joinTimers.get(channelId).set(userId, Date.now());

    // 取消该频道的自动删除计时器
    if (deleteTimers.has(channelId)) {
      clearTimeout(deleteTimers.get(channelId));
      deleteTimers.delete(channelId);
      io.emit('channel-delete-cancelled', channelId);
    }

    console.log(`用户 ${userId} 加入频道 ${channel.name} (${channelId})`);

    const channelScreenStatus = screenShareStatus.get(channelId) || new Map();
    const channelMuted = mutedUsers.get(channelId) || new Set();
    const roomUsers = Array.from(channel.users)
      .filter(u => u !== userId)
      .map(u => ({
        name: u,
        screenSharing: channelScreenStatus.get(u) || false,
        muted: channelMuted.has(u),
        ip: userIps.get(u) || ''
      }));
    socket.emit('room-users', roomUsers);
    socket.to(channelId).emit('user-connected', { name: userId, ip: userIps.get(userId) || '' });

    io.emit('channel-updated', {
      id: channelId,
      name: channel.name,
      users: Array.from(channel.users),
      hasPassword: !!channel.password,
      owner: channel.owner,
      personTime: channel.personTime || 0,
      pendingDelete: deleteTimers.has(channelId)
    });

    // 通知有人加入
    socket.to(channelId).emit('user-joined-notification', { user: userId, channel: channel.name });

    // 发送历史消息
    const history = channelMessages.get(channelId) || [];
    socket.emit('chat-history', history);
  });

  // ====== v3.2.0: 直接语音呼叫（双方均不在频道中 → 接听后自动新建频道拉入双方） ======
  socket.on('direct-call-request', (data) => {
    if (!socket.username) return;
    if (!checkRate(socket, 'direct-call', 10)) {
      return socket.emit('direct-call-error', '呼叫过于频繁，请稍后再试');
    }
    const caller = socket.username;
    const targetUser = data && typeof data.targetUser === 'string' ? data.targetUser.trim() : '';
    if (!targetUser || targetUser === caller) {
      return socket.emit('direct-call-error', '无效的呼叫对象');
    }
    if (isUserInAnyChannel(caller)) {
      return socket.emit('direct-call-error', '你当前已在频道中，请先离开频道或直接分享频道邀请');
    }
    if (!userSockets.has(targetUser) || userSockets.get(targetUser).size === 0) {
      return socket.emit('direct-call-error', `${targetUser} 当前不在线`);
    }
    if (isUserInAnyChannel(targetUser)) {
      return socket.emit('direct-call-error', `${targetUser} 已在频道中，可直接加入对方所在频道`);
    }
    if (findPendingCallForUser(caller)) {
      return socket.emit('direct-call-error', '你当前已有正在进行的呼叫');
    }
    if (findPendingCallForUser(targetUser)) {
      return socket.emit('direct-call-error', `${targetUser} 正在通话呼叫中，请稍候再试`);
    }

    const callId = 'call_' + crypto.randomBytes(6).toString('hex');
    const timer = setTimeout(() => {
      const existing = pendingDirectCalls.get(callId);
      if (!existing) return;
      pendingDirectCalls.delete(callId);
      emitToUser(existing.caller, 'direct-call-ended', { callId, reason: 'timeout', message: `${existing.callee} 暂时无人接听` });
      emitToUser(existing.callee, 'direct-call-ended', { callId, reason: 'timeout', message: `未接听 ${existing.caller} 的语音呼叫` });
    }, 30000);

    pendingDirectCalls.set(callId, {
      id: callId,
      mode: 'create',
      caller,
      callee: targetUser,
      channelId: null,
      channelName: '',
      createdAt: Date.now(),
      timer
    });

    console.log(`[DirectCall] ${caller} 呼叫 ${targetUser} (${callId})`);
    emitToUser(caller, 'direct-call-outgoing', { callId, mode: 'create', targetUser });
    emitToUser(targetUser, 'direct-call-incoming', { callId, mode: 'create', fromUser: caller });
    sendDirectCallPush(targetUser, caller);
  });

  // ====== v3.3.0: 在频道里拉人（邀请在线用户直接加入当前频道，支持免密直进） ======
  socket.on('channel-pull-request', (data) => {
    if (!socket.username) return;
    if (!checkRate(socket, 'direct-call', 10)) {
      return socket.emit('direct-call-error', '拉人过于频繁，请稍后再试');
    }
    const caller = socket.username;
    const targetUser = data && typeof data.targetUser === 'string' ? data.targetUser.trim() : '';
    const channelId = (data && data.channelId) || socket.currentChannel;
    if (!channelId || socket.currentChannel !== channelId) {
      return socket.emit('direct-call-error', '请先加入频道后再拉人');
    }
    const channel = channels.get(channelId);
    if (!channel) {
      return socket.emit('direct-call-error', '当前频道不存在');
    }
    if (!targetUser || targetUser === caller) {
      return socket.emit('direct-call-error', '无效的邀请对象');
    }
    if (!userSockets.has(targetUser) || userSockets.get(targetUser).size === 0) {
      return socket.emit('direct-call-error', `${targetUser} 当前不在线`);
    }
    if (channel.users.has(targetUser)) {
      return socket.emit('direct-call-error', `${targetUser} 已在当前频道中`);
    }
    if (findPendingCallForUser(caller)) {
      return socket.emit('direct-call-error', '你当前已有正在等待的语音邀请');
    }
    if (findPendingCallForUser(targetUser)) {
      return socket.emit('direct-call-error', `${targetUser} 正在通话呼叫中，请稍候再试`);
    }

    const callId = 'pull_' + crypto.randomBytes(6).toString('hex');
    const timer = setTimeout(() => {
      const existing = pendingDirectCalls.get(callId);
      if (!existing) return;
      pendingDirectCalls.delete(callId);
      emitToUser(existing.caller, 'direct-call-ended', { callId, reason: 'timeout', message: `${existing.callee} 暂时未响应邀请` });
      emitToUser(existing.callee, 'direct-call-ended', { callId, reason: 'timeout', message: `未响应 ${existing.caller} 的频道邀请` });
    }, 30000);

    pendingDirectCalls.set(callId, {
      id: callId,
      mode: 'pull',
      caller,
      callee: targetUser,
      channelId,
      channelName: channel.name,
      createdAt: Date.now(),
      timer
    });

    console.log(`[ChannelPull] ${caller} 拉 ${targetUser} 加入频道 ${channel.name} (${channelId}, ${callId})`);
    emitToUser(caller, 'direct-call-outgoing', { callId, mode: 'pull', targetUser, channelId, channelName: channel.name });
    emitToUser(targetUser, 'direct-call-incoming', { callId, mode: 'pull', fromUser: caller, channelId, channelName: channel.name });
    sendDirectCallPush(targetUser, caller, channel.name);
  });

  socket.on('direct-call-cancel', (data) => {
    if (!socket.username) return;
    const callId = data && data.callId;
    const call = callId ? pendingDirectCalls.get(callId) : findPendingCallForUser(socket.username);
    if (!call || call.caller !== socket.username) return;
    clearTimeout(call.timer);
    pendingDirectCalls.delete(call.id);
    console.log(`[DirectCall] ${call.caller} 取消呼叫 ${call.callee} (${call.id})`);
    emitToUser(call.caller, 'direct-call-ended', { callId: call.id, reason: 'cancelled', message: call.mode === 'pull' ? '已取消拉人邀请' : '已取消语音呼叫' });
    emitToUser(call.callee, 'direct-call-ended', { callId: call.id, reason: 'cancelled', message: `${call.caller} 已取消邀请` });
  });

  socket.on('direct-call-reject', (data) => {
    if (!socket.username) return;
    const callId = data && data.callId;
    const call = callId ? pendingDirectCalls.get(callId) : findPendingCallForUser(socket.username);
    if (!call || call.callee !== socket.username) return;
    clearTimeout(call.timer);
    pendingDirectCalls.delete(call.id);
    console.log(`[DirectCall] ${call.callee} 拒绝了 ${call.caller} 的呼叫 (${call.id})`);
    emitToUser(call.caller, 'direct-call-ended', { callId: call.id, reason: 'rejected', message: call.mode === 'pull' ? `${call.callee} 拒绝了加入频道邀请` : `${call.callee} 拒绝了语音呼叫` });
    emitToUser(call.callee, 'direct-call-ended', { callId: call.id, reason: 'rejected', message: '已拒绝邀请' });
  });

  socket.on('direct-call-accept', (data) => {
    if (!socket.username) return;
    const callId = data && data.callId;
    const call = callId ? pendingDirectCalls.get(callId) : findPendingCallForUser(socket.username);
    if (!call || call.callee !== socket.username) {
      return socket.emit('direct-call-error', '呼叫已失效或已取消');
    }
    clearTimeout(call.timer);
    pendingDirectCalls.delete(call.id);

    // 分支 A：频道内拉人（mode === 'pull'）→ 发放一次性免密授权，拉入已有频道；发起人已在频道中无需重连
    if (call.mode === 'pull') {
      const targetChannel = channels.get(call.channelId);
      if (!targetChannel) {
        emitToUser(call.caller, 'direct-call-ended', { callId: call.id, reason: 'error', message: '频道已不存在' });
        return socket.emit('direct-call-error', '目标频道已不存在');
      }
      pullJoinGrants.set(`${call.callee}:${call.channelId}`, Date.now() + 30000);
      const channelPayload = {
        id: call.channelId,
        name: targetChannel.name,
        users: Array.from(targetChannel.users),
        hasPassword: !!targetChannel.password,
        owner: targetChannel.owner,
        personTime: targetChannel.personTime || 0,
        pendingDelete: deleteTimers.has(call.channelId)
      };
      console.log(`[ChannelPull] ${call.callee} 接受 ${call.caller} 邀请加入频道 ${targetChannel.name} (${call.channelId})`);
      emitToUser(call.caller, 'direct-call-ended', { callId: call.id, reason: 'accepted', message: `${call.callee} 已接受邀请，正在加入频道` });
      emitToUser(call.callee, 'direct-call-accepted', { callId: call.id, mode: 'pull', channel: channelPayload, autoOpenMic: true, bypassPassword: true });
      return;
    }

    // 分支 B：双方空闲呼叫（mode === 'create'）→ 新建频道并自动放入双方
    if (!userSockets.has(call.caller) || userSockets.get(call.caller).size === 0) {
      return socket.emit('direct-call-ended', { callId: call.id, reason: 'offline', message: `${call.caller} 已离线` });
    }

    const channelId = generateRoomId();
    const rawName = `${call.caller} & ${call.callee} 的语音`;
    const channelName = rawName.length > 30 ? rawName.slice(0, 30) : rawName;
    channels.set(channelId, {
      id: channelId,
      name: channelName,
      users: new Set(),
      password: null,
      owner: call.caller,
      createdAt: Date.now(),
      personTime: 0
    });
    saveChannels();

    const channelPayload = {
      id: channelId,
      name: channelName,
      users: [],
      hasPassword: false,
      owner: call.caller,
      personTime: 0,
      pendingDelete: false
    };
    io.emit('channel-created', channelPayload);

    console.log(`[DirectCall] ${call.callee} 接听 ${call.caller}，自动创建频道 ${channelName} (${channelId})`);
    emitToUser(call.caller, 'direct-call-accepted', { callId: call.id, mode: 'create', channel: channelPayload, autoOpenMic: true });
    emitToUser(call.callee, 'direct-call-accepted', { callId: call.id, mode: 'create', channel: channelPayload, autoOpenMic: true });
  });

  // 生成邀请链接
  socket.on('create-invite', (data) => {
    const { channelId, maxUses, expiresIn } = data;
    const channel = channels.get(channelId);
    if (!channel) return;
    if (socket.currentChannel !== channelId && channel.owner !== socket.username) return;

    const token = crypto.randomBytes(8).toString('hex');
    inviteTokens.set(token, {
      channelId,
      createdAt: Date.now(),
      maxUses: maxUses || 0, // 0 = unlimited
      uses: 0,
      expiresIn: expiresIn || 86400000 // default 24h
    });
    socket.emit('invite-created', { token, channelId });
  });

  // 通过邀请链接加入
  socket.on('join-by-invite', (token) => {
    const invite = inviteTokens.get(token);
    if (!invite) return socket.emit('join-error', '邀请链接无效或已过期');

    if (invite.maxUses > 0 && invite.uses >= invite.maxUses) {
      return socket.emit('join-error', '邀请链接已达使用次数上限');
    }
    if (Date.now() - invite.createdAt > invite.expiresIn) {
      inviteTokens.delete(token);
      return socket.emit('join-error', '邀请链接已过期');
    }

    invite.uses++;
    const channel = channels.get(invite.channelId);
    if (!channel) return socket.emit('join-error', '频道不存在');

    socket.emit('invite-valid', { channelId: invite.channelId, channelName: channel.name, hasPassword: !!channel.password });
  });

  // 房主踢人
  socket.on('kick-user', (data) => {
    const { channelId, targetUser } = data;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;
    if (targetUser === socket.username) return;

    // BUGFIX: R9 踢出目标用户的所有连接（多标签页场景）
    const sockets = io.sockets.sockets;
    let kicked = false;
    for (const [id, s] of sockets) {
      if (s.userId === targetUser && s.currentChannel === channelId) {
        s.emit('kicked', { channel: channel.name });
        s.leave(channelId);
        s.currentChannel = null;
        kicked = true;
      }
    }
    if (kicked) {
      channel.users.delete(targetUser);
      if (joinTimers.has(channelId)) joinTimers.get(channelId).delete(targetUser);
      // 清理输入状态
      if (typingUsers.has(channelId)) {
        const typeMap = typingUsers.get(channelId);
        if (typeMap.has(targetUser)) {
          clearTimeout(typeMap.get(targetUser));
          typeMap.delete(targetUser);
        }
      }
      socket.to(channelId).emit('user-disconnected', targetUser);
    }
    io.emit('channel-updated', {
      id: channelId,
      name: channel.name,
      users: Array.from(channel.users),
      hasPassword: !!channel.password,
      owner: channel.owner,
      personTime: channel.personTime || 0,
      pendingDelete: deleteTimers.has(channelId)
    });
  });

  // 房主静音他人
  socket.on('mute-user', (data) => {
    const { channelId, targetUser } = data;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;

    if (!mutedUsers.has(channelId)) mutedUsers.set(channelId, new Set());
    mutedUsers.get(channelId).add(targetUser);

    io.to(channelId).emit('user-muted', { user: targetUser, muted: true });
  });

  socket.on('unmute-user', (data) => {
    const { channelId, targetUser } = data;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;

    if (mutedUsers.has(channelId)) mutedUsers.get(channelId).delete(targetUser);
    io.to(channelId).emit('user-muted', { user: targetUser, muted: false });
  });

  // 音量/说话状态广播
  socket.on('speaking-status', (data) => {
    if (socket.currentChannel) {
      socket.to(socket.currentChannel).emit('speaking-status', { user: socket.userId, speaking: data.speaking });
    }
  });

  // SO1: 重连后通知频道内其他用户重发 offer
  socket.on('reconnect', () => {
    if (socket.currentChannel && socket.userId) {
      console.log(`用户 ${socket.userId} 重连到频道 ${socket.currentChannel}`);
      socket.to(socket.currentChannel).emit('user-reconnected', socket.userId);
    }
  });

  // S3: WebRTC 信令改单播 — 根据 data.to 找到目标 socket 单播
  socket.on('offer', (data) => {
    if (socket.currentChannel) {
      data.from = socket.userId;
      if (data.to) {
        const target = findSocketByUsername(data.to);
        if (target) {
          target.emit('offer', data);
          return;
        }
      }
      socket.to(socket.currentChannel).emit('offer', data);
    }
  });

  socket.on('answer', (data) => {
    if (socket.currentChannel) {
      data.from = socket.userId;
      if (data.to) {
        const target = findSocketByUsername(data.to);
        if (target) {
          target.emit('answer', data);
          return;
        }
      }
      socket.to(socket.currentChannel).emit('answer', data);
    }
  });

  socket.on('ice-candidate', (data) => {
    if (socket.currentChannel) {
      data.from = socket.userId;
      if (data.to) {
        const target = findSocketByUsername(data.to);
        if (target) {
          target.emit('ice-candidate', data);
          return;
        }
      }
      socket.to(socket.currentChannel).emit('ice-candidate', data);
    }
  });

  socket.on('audio-status', (data) => {
    if (socket.currentChannel) {
      socket.to(socket.currentChannel).emit('audio-status', { user: socket.userId, enabled: !!data.enabled });
    }
  });

  socket.on('screen-share-status', (data) => {
    if (socket.currentChannel) {
      const channelId = socket.currentChannel;
      if (!screenShareStatus.has(channelId)) screenShareStatus.set(channelId, new Map());
      screenShareStatus.get(channelId).set(socket.userId, !!data.sharing);
      if (data.sharing) {
        // RC (v2.67): 记录共享来源类型，用于判断远程控制是否可能生效
        if (!screenShareSurface.has(channelId)) screenShareSurface.set(channelId, new Map());
        screenShareSurface.get(channelId).set(socket.userId, typeof data.surface === 'string' ? data.surface : '');
      } else {
        if (screenShareSurface.has(channelId)) screenShareSurface.get(channelId).delete(socket.userId);
        // RC (v2.67): 共享停止 → 结束该共享者的远程控制会话
        if (remoteControlSessions.has(channelId) && remoteControlSessions.get(channelId).has(socket.username)) {
          endRemoteControl(channelId, socket.username, 'share-stopped');
        }
      }
      socket.to(channelId).emit('screen-share-status', { user: socket.userId, sharing: data.sharing });
    }
  });

  // ====== RC (v2.67): 远程控制 ======

  // 观看者 → 共享者：申请控制
  socket.on('remote-control-request', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data.to !== 'string') return;
    if (!checkRate(socket, 'rc-request', 10)) return;
    const channelId = socket.currentChannel;
    const sharer = data.to;
    const controller = socket.username;
    if (sharer === controller) return;
    const channel = channels.get(channelId);
    if (!channel || !channel.users.has(sharer)) return; // 不在同一频道

    const chScreen = screenShareStatus.get(channelId);
    const isSharing = chScreen && chScreen.get(sharer);
    if (!isSharing) return socket.emit('remote-control-denied', { sharer, reason: 'not-sharing' });

    // 纯网页只能操作共享的浏览器标签页；整屏/窗口共享无法注入事件
    const surface = (screenShareSurface.get(channelId) || new Map()).get(sharer) || '';
    if (surface === 'monitor' || surface === 'window') {
      return socket.emit('remote-control-denied', { sharer, reason: 'surface' });
    }

    // 该共享者已有控制会话 / 已有待处理请求 → busy
    const sessions = remoteControlSessions.get(channelId);
    if (sessions && sessions.has(sharer)) {
      return socket.emit('remote-control-denied', { sharer, reason: 'busy' });
    }
    if (sessions) {
      for (const c of sessions.values()) {
        if (c === controller) return socket.emit('remote-control-denied', { sharer, reason: 'busy' });
      }
    }
    const pendings = remoteControlPending.get(channelId);
    if (pendings && pendings.has(sharer)) {
      return socket.emit('remote-control-denied', { sharer, reason: 'busy' });
    }

    const sharerSocket = findSocketByUsername(sharer);
    if (!sharerSocket || sharerSocket.currentChannel !== channelId) {
      return socket.emit('remote-control-denied', { sharer, reason: 'not-sharing' });
    }

    // 20 秒未响应自动作废
    const timer = setTimeout(() => {
      const p = remoteControlPending.get(channelId);
      if (p && p.has(sharer)) {
        p.delete(sharer);
        if (p.size === 0) remoteControlPending.delete(channelId);
        const ctlSocket = findSocketByUsername(controller);
        if (ctlSocket && ctlSocket.currentChannel === channelId) {
          ctlSocket.emit('remote-control-denied', { sharer, reason: 'timeout' });
        }
        const shSocket = findSocketByUsername(sharer);
        if (shSocket && shSocket.currentChannel === channelId) {
          shSocket.emit('remote-control-request-cancelled', { from: controller });
        }
      }
    }, 20000);
    if (!remoteControlPending.has(channelId)) remoteControlPending.set(channelId, new Map());
    remoteControlPending.get(channelId).set(sharer, { controller, timer });

    sharerSocket.emit('remote-control-request', { from: controller });
  });

  // 观看者 → 共享者：取消申请
  socket.on('remote-control-cancel-request', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data.to !== 'string') return;
    const channelId = socket.currentChannel;
    const pendings = remoteControlPending.get(channelId);
    const p = pendings && pendings.get(data.to);
    if (!p || p.controller !== socket.username) return;
    clearTimeout(p.timer);
    pendings.delete(data.to);
    if (pendings.size === 0) remoteControlPending.delete(channelId);
    const shSocket = findSocketByUsername(data.to);
    if (shSocket && shSocket.currentChannel === channelId) {
      shSocket.emit('remote-control-request-cancelled', { from: socket.username });
    }
  });

  // 共享者 → 服务端：同意/拒绝
  socket.on('remote-control-response', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    const data2 = data || {};
    if (typeof data2.to !== 'string') return;
    const channelId = socket.currentChannel;
    const sharer = socket.username;
    const controller = data2.to;
    const pendings = remoteControlPending.get(channelId);
    const p = pendings && pendings.get(sharer);
    if (p) {
      clearTimeout(p.timer);
      pendings.delete(sharer);
      if (pendings.size === 0) remoteControlPending.delete(channelId);
    }

    const chScreen = screenShareStatus.get(channelId);
    const stillSharing = chScreen && chScreen.get(sharer);
    const sessions = remoteControlSessions.get(channelId);
    const already = sessions && sessions.get(sharer);
    if (!data2.accepted || !stillSharing || (already && already !== controller)) {
      if (data2.accepted && !stillSharing) {
        const ctlSocket = findSocketByUsername(controller);
        if (ctlSocket && ctlSocket.currentChannel === channelId) {
          ctlSocket.emit('remote-control-denied', { sharer, reason: 'not-sharing' });
        }
      } else if (!data2.accepted && p) {
        const ctlSocket = findSocketByUsername(controller);
        if (ctlSocket && ctlSocket.currentChannel === channelId) {
          ctlSocket.emit('remote-control-denied', { sharer, reason: 'declined' });
        }
      }
      return;
    }
    if (already === controller) return; // 已存在同控制者会话（重复同意）无需重复建

    if (!remoteControlSessions.has(channelId)) remoteControlSessions.set(channelId, new Map());
    remoteControlSessions.get(channelId).set(sharer, controller);
    console.log(`[RC] ${controller} 开始远程控制 ${sharer} 的屏幕 (频道 ${channelId})`);
    const ctlSocket = findSocketByUsername(controller);
    if (ctlSocket && ctlSocket.currentChannel === channelId) {
      ctlSocket.emit('remote-control-started', { sharer, controller });
    }
  });

  // 任一方停止（控制者释放 / 共享者收回）
  socket.on('remote-control-stop', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    const data2 = data || {};
    if (typeof data2.to !== 'string') return;
    const channelId = socket.currentChannel;
    const sessions = remoteControlSessions.get(channelId);
    if (!sessions) return;
    // 场景1: 控制者停止 → to 是 sharer；sessions.get(sharer) === 自己(controller)
    // 场景2: 共享者收回 → to 是 controller；但 sessions 的 key 是 sharer，
    //        需按"自己是被控 sharer"判断（BUGFIX: 真机回归发现原逻辑漏掉共享者收回）
    const ctlForTo = sessions.get(data2.to);
    if (ctlForTo === socket.username || data2.to === socket.username) {
      endRemoteControl(channelId, data2.to, 'manual');
      return;
    }
    if (sessions.has(socket.username)) {
      endRemoteControl(channelId, socket.username, 'manual');
    }
  });

  // 控制者 → 共享者：转发鼠标/键盘事件（服务端中继，不经频道广播）
  socket.on('remote-control-event', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data.to !== 'string' || !data.ev || typeof data.ev !== 'object') return;
    if (!checkRate(socket, 'rc-event', 300)) return;
    const channelId = socket.currentChannel;
    const sessions = remoteControlSessions.get(channelId);
    if (!sessions || sessions.get(data.to) !== socket.username) return; // 只有当前控制者可发
    const sharerSocket = findSocketByUsername(data.to);
    if (!sharerSocket || sharerSocket.currentChannel !== channelId) return;

    const ev = data.ev;
    const allowedTypes = ['move', 'down', 'up', 'click', 'wheel', 'keydown', 'keyup'];
    if (typeof ev.type !== 'string' || !allowedTypes.includes(ev.type)) return;
    if (typeof ev.x === 'number' && (ev.x < -0.05 || ev.x > 1.05)) return;
    if (typeof ev.y === 'number' && (ev.y < -0.05 || ev.y > 1.05)) return;
    if (typeof ev.key === 'string' && ev.key.length > 32) return;
    sharerSocket.emit('remote-control-event', Object.assign({ sharer: data.to, controller: socket.username }, ev));
  });

  socket.on('chat-message', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || !data.message) return;
    // S4: 速率限制 — 30次/分钟
    if (!checkRate(socket, 'chat-message', 30)) return;
    // S6: 文本消息限制 5000 字符
    if (data.type !== 'image' && data.type !== 'video' && data.message.length > MAX_TEXT_MESSAGE_LENGTH) return;
    // S6: 过滤控制字符（保留换行）
    if (data.type !== 'image' && data.type !== 'video') {
      data.message = data.message.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    }
    // S1: 图片/视频消息必须是 data: URL
    if (data.type === 'image' || data.type === 'video') {
      if (!data.message.startsWith('data:')) return;
    }
    // 纯文本消息也检查长度兜底
    if (!data.type || data.type === 'text') {
      if (data.message.length > MAX_TEXT_MESSAGE_LENGTH) return;
    }
    if (socket.currentChannel) {
      const msgId = Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
      const msg = { ...data, user: socket.username, id: msgId, reactions: {} };
      // 持久化
      if (!channelMessages.has(socket.currentChannel)) channelMessages.set(socket.currentChannel, []);
      const msgs = channelMessages.get(socket.currentChannel);
      msgs.push(msg);
      if (msgs.length > MAX_MESSAGES) msgs.splice(0, msgs.length - MAX_MESSAGES);
      saveMessages();
      // 广播
      socket.to(socket.currentChannel).emit('chat-message', msg);
      socket.emit('chat-message', msg);
      // Web Push：推给频道内其他用户的订阅（前台聚焦由 SW 静默过滤；发送失败静默，绝不影响聊天）
      try {
        const chObj = channels.get(socket.currentChannel)
        sendChatPush(chObj && chObj.name ? chObj.name : socket.currentChannel, socket.username, msg.message)
      } catch (e) { /* ignore */ }
    }
  });

  // M43: 定时发送（v2.38）— 服务端延迟投递，页面关闭/断开也存活
  socket.on('schedule-message', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || !data.message) return;
    if (typeof data.delayMs !== 'number' || data.delayMs < 1000 || data.delayMs > 86400000) return;
    // 校验同 chat-message
    if (data.type !== 'image' && data.type !== 'video' && data.message.length > MAX_TEXT_MESSAGE_LENGTH) return;
    if (data.type === 'image' || data.type === 'video') {
      if (!data.message.startsWith('data:')) return;
    }
    const channelId = socket.currentChannel;
    const channel = channels.get(channelId);
    if (!channel) return;
    const msgData = { ...data, user: socket.username };
    // 服务端定时器：到点后持久化并广播（不依赖发送者 socket 存活）
    const timer = setTimeout(() => {
      if (!channels.has(channelId)) return; // 频道已删除
      const msgId = Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
      const msg = { ...msgData, id: msgId, reactions: {} };
      if (!channelMessages.has(channelId)) channelMessages.set(channelId, []);
      const msgs = channelMessages.get(channelId);
      msgs.push(msg);
      if (msgs.length > MAX_MESSAGES) msgs.splice(0, msgs.length - MAX_MESSAGES);
      saveMessages();
      io.to(channelId).emit('chat-message', msg);
    }, data.delayMs);
    socket.emit('schedule-confirmed', { at: Date.now() + data.delayMs, channelId });
  });

  // 消息撤回
  socket.on('delete-message', (msgId) => {
    if (!socket.currentChannel) return;
    const channel = channels.get(socket.currentChannel);
    const msgs = channelMessages.get(socket.currentChannel);
    if (!msgs) return;
    const idx = msgs.findIndex(m => m.id === msgId);
    if (idx >= 0 && (msgs[idx].user === socket.username || (channel && channel.owner === socket.username))) {
      msgs.splice(idx, 1);
      saveMessages();
      io.to(socket.currentChannel).emit('message-deleted', msgId);
    }
  });

  // 输入中指示器
  socket.on('typing-status', (data) => {
    if (!socket.currentChannel) return;
    const channelId = socket.currentChannel;
    if (!typingUsers.has(channelId)) typingUsers.set(channelId, new Map());
    const map = typingUsers.get(channelId);
    if (data.typing) {
      // 清除旧计时器
      if (map.has(socket.username)) clearTimeout(map.get(socket.username));
      // 3秒后自动清除
      const timer = setTimeout(() => {
        map.delete(socket.username);
        socket.to(channelId).emit('typing-users', Array.from(map.keys()));
      }, 3000);
      map.set(socket.username, timer);
    } else {
      if (map.has(socket.username)) clearTimeout(map.get(socket.username));
      map.delete(socket.username);
    }
    socket.to(channelId).emit('typing-users', Array.from(map.keys()));
  });

  // 表情回复
  socket.on('add-reaction', (data) => {
    if (!socket.currentChannel) return;
    const { msgId, emoji } = data;
    const msgs = channelMessages.get(socket.currentChannel);
    if (!msgs) return;
    const msg = msgs.find(m => m.id === msgId);
    if (!msg) return;
    if (!msg.reactions) msg.reactions = {};
    if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
    const users = msg.reactions[emoji];
    const userIdx = users.indexOf(socket.username);
    if (userIdx >= 0) {
      users.splice(userIdx, 1); // 取消
      if (users.length === 0) delete msg.reactions[emoji];
    } else {
      users.push(socket.username); // 添加
    }
    saveMessages();
    io.to(socket.currentChannel).emit('reaction-updated', { msgId, reactions: msg.reactions });
  });

  socket.on('leave-channel', () => {
    handleLeave(socket);
  });

  socket.on('rename-channel', (channelId, newName) => {
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;
    if (!newName || typeof newName !== 'string') return;
    const trimmedNewName = newName.trim();
    if (trimmedNewName.length === 0 || trimmedNewName.length > 30) return;
    if (channels.has(channelId)) {
      channel.name = trimmedNewName;
      saveChannels();
      io.emit('channel-updated', {
        id: channelId,
        name: trimmedNewName,
        users: Array.from(channel.users),
        hasPassword: !!channel.password,
        owner: channel.owner,
        personTime: channel.personTime || 0,
        pendingDelete: deleteTimers.has(channelId)
      });
    }
  });

  socket.on('delete-channel', (channelId) => {
    if (channels.has(channelId)) {
      const channel = channels.get(channelId);
      // 只有房主可以手动删除
      if (channel.owner !== socket.username) return;
      deleteChannel(channelId, channel);
    }
  });

  // M40: 取消自动删除（v2.36）— 房主主动取消，或任何人加入时也会取消（见 join-channel）
  socket.on('cancel-channel-delete', (channelId) => {
    if (!channels.has(channelId)) return;
    const channel = channels.get(channelId);
    // 仅房主可主动取消自动删除
    if (channel.owner !== socket.username) return;
    if (deleteTimers.has(channelId)) {
      clearTimeout(deleteTimers.get(channelId));
      deleteTimers.delete(channelId);
      console.log(`用户 ${socket.username} 取消频道 ${channel.name} (${channelId}) 的自动删除`);
      io.emit('channel-delete-cancelled', channelId);
      io.emit('channel-updated', {
        id: channelId,
        name: channel.name,
        users: Array.from(channel.users),
        hasPassword: !!channel.password,
        owner: channel.owner,
        personTime: channel.personTime || 0,
        pendingDelete: false
      });
    }
  });

  socket.on('disconnect', () => {
    // P1: 从用户索引中清理
    if (socket.username) {
      const sockets = userSockets.get(socket.username);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          userSockets.delete(socket.username);
          // S2: 只有所有连接都断开才移除活跃用户名
          activeUsernames.delete(socket.username);
          // 广播用户离线（给所有剩余客户端）
          socket.broadcast.emit('user-offline', { name: socket.username });
          // 清理 IP 记录（仅在完全断开时）
          userIps.delete(socket.username);
          // 清理未接听的直接语音呼叫
          cancelPendingCallsForUser(socket.username, 'offline', `${socket.username} 已离线`);
        }
      }
    }
    // 清理该 socket 的速率限制条目
    const prefix = socket.id + ':';
    for (const [key] of rateLimitMap) {
      if (key.startsWith(prefix)) rateLimitMap.delete(key);
    }
    handleLeave(socket);
  });

  // SO3: 全局错误处理日志
  socket.on('error', (err) => {
    console.error('Socket 错误 [' + (socket.username || socket.id) + ']:', err.message);
  });
});

// SO3: 引擎级连接错误
io.engine.on('connection_error', (err) => {
  console.error('连接错误:', err.code, err.message, err.context);
});

// 计算自动删除延迟（基于累计人时）
function calcDeleteDelay(personTimeSeconds) {
  const BASE_DELAY = 10 * 60 * 1000;  // 10 分钟基础
  const MAX_DELAY = 24 * 60 * 60 * 1000; // 24 小时上限
  const delay = BASE_DELAY + personTimeSeconds * 0.2 * 1000;
  return Math.min(Math.round(delay), MAX_DELAY);
}

// 通用频道删除
function deleteChannel(channelId, channel) {
  console.log(`频道 ${channel.name} (${channelId}) 被删除`);
  io.to(channelId).emit('channel-removed', { reason: 'deleted' });
  channels.delete(channelId);
  joinTimers.delete(channelId);
  screenShareStatus.delete(channelId);
  screenShareSurface.delete(channelId);
  // RC (v2.67): 频道删除 → 结束所有远程控制会话
  const delSessions = remoteControlSessions.get(channelId);
  if (delSessions) {
    for (const sharerName of Array.from(delSessions.keys())) {
      endRemoteControl(channelId, sharerName, 'channel-deleted');
    }
  }
  remoteControlSessions.delete(channelId);
  const delPendings = remoteControlPending.get(channelId);
  if (delPendings) {
    for (const [, p] of delPendings) clearTimeout(p.timer);
  }
  remoteControlPending.delete(channelId);
  mutedUsers.delete(channelId);
  channelMessages.delete(channelId);
  typingUsers.delete(channelId);
  if (deleteTimers.has(channelId)) {
    clearTimeout(deleteTimers.get(channelId));
    deleteTimers.delete(channelId);
  }
  saveChannels();
  saveMessages();
  io.emit('channel-deleted', channelId);
}

// RC (v2.67): 结束远程控制会话并通知双方（幂等）
function endRemoteControl(channelId, sharer, reason) {
  const sessions = remoteControlSessions.get(channelId);
  if (!sessions || !sessions.has(sharer)) return;
  const controller = sessions.get(sharer);
  sessions.delete(sharer);
  if (sessions.size === 0) remoteControlSessions.delete(channelId);

  // 清掉残留的待处理请求（若有）
  const pendings = remoteControlPending.get(channelId);
  if (pendings && pendings.has(sharer)) {
    clearTimeout(pendings.get(sharer).timer);
    pendings.delete(sharer);
    if (pendings.size === 0) remoteControlPending.delete(channelId);
  }

  const payload = { sharer, controller, reason };
  const sharerSocket = findSocketByUsername(sharer);
  if (sharerSocket && sharerSocket.currentChannel === channelId) {
    sharerSocket.emit('remote-control-ended', payload);
  }
  const controllerSocket = findSocketByUsername(controller);
  if (controllerSocket && controllerSocket.currentChannel === channelId) {
    controllerSocket.emit('remote-control-ended', payload);
  }
  console.log(`[RC] ${controller} 对 ${sharer} 的控制已结束 (${reason})`);
}

function handleLeave(socket) {
  // SO2: 幂等保护 — 防止 disconnect 和 leave-channel 双触发
  if (socket._leaving) return;
  socket._leaving = true;
  if (socket.currentChannel && socket.userId) {
    const channelId = socket.currentChannel;
    const userId = socket.userId;
    const channel = channels.get(channelId);
    // 发起人离开频道时自动取消该频道尚未被接听的拉人邀请
    cancelPendingCallsForUser(userId, 'cancelled', `${userId} 已离开频道，邀请已取消`, { onlyPullFromChannelId: channelId });

    if (channel) {
      // BUGFIX: R9 检查是否有同一用户的其他 socket 仍在频道中（多标签页场景）
      let hasOtherSocket = false;
      for (const [id, s] of io.sockets.sockets) {
        if (id !== socket.id && s.userId === userId && s.currentChannel === channelId) {
          hasOtherSocket = true;
          break;
        }
      }

      if (hasOtherSocket) {
        // 另一标签页仍在频道中，只清理当前 socket，不移除用户
        console.log(`用户 ${userId} 离开频道 ${channel.name} (${channelId})，但其他标签页仍在`);
        socket.leave(channelId);
        socket.currentChannel = null;
        return;
      }

      // 累计人时
      const timers = joinTimers.get(channelId);
      if (timers && timers.has(userId)) {
        const joinTime = timers.get(userId);
        const duration = (Date.now() - joinTime) / 1000; // 秒
        channel.personTime = (channel.personTime || 0) + duration;
        timers.delete(userId);
        saveChannels();
      }

      console.log(`用户 ${userId} 离开频道 ${channel.name} (${channelId})`);
      socket.leave(channelId);
      socket.to(channelId).emit('user-disconnected', userId);
      socket.to(channelId).emit('user-left-notification', { user: userId, channel: channel.name });

      channel.users.delete(userId);
      if (screenShareStatus.has(channelId)) screenShareStatus.get(channelId).delete(userId);
      if (screenShareSurface.has(channelId)) screenShareSurface.get(channelId).delete(userId);
      // RC (v2.67): 离开频道 → 共享者或控制者任一方离开都结束会话
      const rcSessions = remoteControlSessions.get(channelId);
      if (rcSessions) {
        for (const sharerName of Array.from(rcSessions.keys())) {
          if (sharerName === userId || rcSessions.get(sharerName) === userId) {
            endRemoteControl(channelId, sharerName, 'leave');
          }
        }
      }
      const rcPendings = remoteControlPending.get(channelId);
      if (rcPendings) {
        for (const [sharerName, p] of Array.from(rcPendings)) {
          if (sharerName === userId || p.controller === userId) {
            clearTimeout(p.timer);
            rcPendings.delete(sharerName);
          }
        }
        if (rcPendings.size === 0) remoteControlPending.delete(channelId);
      }
      // 清理输入状态
      if (typingUsers.has(channelId)) {
        const typeMap = typingUsers.get(channelId);
        if (typeMap.has(userId)) {
          clearTimeout(typeMap.get(userId));
          typeMap.delete(userId);
          socket.to(channelId).emit('typing-users', Array.from(typeMap.keys()));
        }
      }

      if (channel.users.size === 0) {
        // 频道为空，启动自动删除计时器
        const delay = calcDeleteDelay(channel.personTime || 0);
        console.log(`频道 ${channel.name} 空闲，${Math.round(delay/1000/60)} 分钟后自动删除 (累计人时: ${Math.round(channel.personTime || 0)}s)`);
        const timer = setTimeout(() => {
          if (channels.has(channelId) && channels.get(channelId).users.size === 0) {
            deleteChannel(channelId, channels.get(channelId));
          }
        }, delay);
        deleteTimers.set(channelId, timer);

        io.emit('channel-updated', {
          id: channelId,
          name: channel.name,
          users: [],
          hasPassword: !!channel.password,
          owner: channel.owner,
          personTime: channel.personTime || 0,
          pendingDelete: true,
          deleteAt: Date.now() + delay
        });
      } else {
        io.emit('channel-updated', {
          id: channelId,
          name: channel.name,
          users: Array.from(channel.users),
          hasPassword: !!channel.password,
          owner: channel.owner,
          personTime: channel.personTime || 0,
          pendingDelete: false
        });
      }
    }
    socket.currentChannel = null;
  }
}

function generateRoomId() {
  let id;
  do {
    id = crypto.randomBytes(4).toString('hex').toUpperCase();
  } while (channels.has(id));
  return id;
}

const os = require('os');
const PORT = config.port || 6800;
const HOST = config.host || '0.0.0.0';
const DOMAIN = config.domain || 'localhost';

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

// ---- Web Push 订阅端点（GET 公钥 / 订阅 upsert / 退订）----
app.get('/api/push/vapid-public', (req, res) => {
  res.json({ key: config.pushVapidPublicKey || null })
})
app.post('/api/push/subscribe', (req, res) => {
  const b = req.body
  if (!b || !b.endpoint || b.endpoint.length > 500 || !b.keys || !b.keys.p256dh || !b.keys.auth) {
    return res.status(400).json({ error: 'bad subscription' })
  }
  const list = readPushSubs().filter((x) => x.endpoint !== b.endpoint)
  list.push({ endpoint: b.endpoint, keys: { p256dh: String(b.keys.p256dh), auth: String(b.keys.auth) },
    user: String(b.user || '').slice(0, 60), at: Date.now() })
  writePushSubs(list)
  res.json({ ok: true })
})
app.post('/api/push/unsubscribe', (req, res) => {
  const b = req.body || {}
  writePushSubs(readPushSubs().filter((x) => !b.endpoint || x.endpoint !== b.endpoint))
  res.json({ ok: true })
})

server.listen(PORT, HOST, () => {
  const localIP = getLocalIP();
  console.log('========================================');
  console.log('语音频道服务器已启动！');
  console.log(`本地访问: https://localhost:${PORT}`);
  console.log(`局域网访问: https://${localIP}:${PORT}`);
  console.log(`外网访问: https://${DOMAIN}:${PORT}`);
  console.log(`持久化频道: ${channels.size} 个`);
  console.log('========================================');
});

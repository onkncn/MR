const express = require('express');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const cors = require('cors');

const pkg = (() => {
  try { return require('./package.json'); } catch (e) { return { version: '3.8.2' }; }
})();

// 加载配置
const configPath = path.join(__dirname, 'config.json');
if (!fs.existsSync(configPath)) {
  console.error('❌ config.json 不存在，请复制 config_example.json 并填写配置：');
  console.error('   cp config_example.json config.json');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

// 全局异常兜底：避免单条非法事件或偶发异步异常直接打崩进程
process.on('uncaughtException', (err) => {
  console.error('[Process] 未捕获异常:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Process] 未处理 Promise 拒绝:', reason);
});

const app = express();

const options = {
  key: fs.readFileSync(path.resolve(__dirname, config.ssl.key)),
  cert: fs.readFileSync(path.resolve(__dirname, config.ssl.cert))
};

const server = https.createServer(options, app);
const io = new Server(server, {
  cors: config.cors,
  // SO4: 50MB 传输上限（保留余量给图片/短视频与 WebRTC SDP）
  maxHttpBufferSize: 50 * 1024 * 1024,
  // v3.11.0: 放宽移动端 PWA 切后台时的心跳容忍窗口（防系统节流定时器误判掉线）
  pingInterval: 25000,
  pingTimeout: 60000
});

// 统一使用 config.cors（而非无限制 app.use(cors())）
app.use(cors(config.cors || {}));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' wss: https:; font-src 'self' data:;"
    );
  }
}));

// ====== 安全工具与限流 ======
const httpRateLimitMap = new Map(); // `${ip}:${bucket}` -> { count, resetAt }

function getRequestIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.ip
    || req.socket?.remoteAddress
    || 'unknown';
}

function checkHttpRate(req, bucket, maxPerMinute) {
  const key = `${getRequestIp(req)}:${bucket}`;
  const now = Date.now();
  let entry = httpRateLimitMap.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 60000 };
    httpRateLimitMap.set(key, entry);
  }
  entry.count++;
  return entry.count <= maxPerMinute;
}

function safeCompareSecret(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// ====== 原子持久化引擎（串行异步写 .tmp + rename，绝不阻塞事件循环或截断文件） ======
const DATA_DIR = path.join(__dirname, 'data');
const CHANNELS_FILE = path.join(DATA_DIR, 'channels.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const PUSH_SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const fileWriteQueues = new Map();

function atomicWriteJsonAsync(filePath, data, pretty = false) {
  const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  const prev = fileWriteQueues.get(filePath) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmpPath, payload, 'utf-8');
      await fsp.rename(tmpPath, filePath);
    } catch (err) {
      try { await fsp.unlink(tmpPath); } catch (_) {}
      throw err;
    }
  });
  fileWriteQueues.set(filePath, next);
  return next;
}

function atomicWriteJsonSync(filePath, data, pretty = false) {
  const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  const tmpPath = `${filePath}.${process.pid}.sync.tmp`;
  fs.writeFileSync(tmpPath, payload, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

// ====== Web Push（内存缓存 + 原子落盘 + 404/410 自动清理 + 频道成员隐私隔离） ======
const MAX_PUSH_SUBS_TOTAL = 500;
const MAX_PUSH_SUBS_PER_USER = 10;
let webPush = null;
try {
  webPush = require('web-push');
} catch (e) {
  console.log('[push] web-push 未安装，推送能力关闭');
}
if (webPush && config.pushVapidPublicKey && config.pushVapidPrivateKey) {
  try {
    const vapidMailto = (config.mail && typeof config.mail.vapidEmail === 'string' && config.mail.vapidEmail.trim())
      || 'mailto:chat@onkn.cn';
    webPush.setVapidDetails(vapidMailto, config.pushVapidPublicKey, config.pushVapidPrivateKey);
  } catch (e) {
    console.log('[push] VAPID 初始化失败: ' + e.message);
    webPush = null;
  }
}

// ====== v3.13.0: Mail 项目自动注册邮箱集成（@onkn.cn · 127.0.0.1:8890/api/mail） ======
const mailConfig = {
  enabled: config.mail ? config.mail.enabled !== false : true,
  apiUrl: process.env.MR_MAIL_API_URL || (config.mail && config.mail.apiUrl) || 'http://127.0.0.1:8890/api/mail',
  domain: (config.mail && config.mail.domain) || config.domain || 'onkn.cn',
  webUrl: (config.mail && config.mail.webUrl) || 'https://onkn.cn:8888/static/mail/',
  timeoutMs: (config.mail && Number(config.mail.timeoutMs)) || 15000
};
const provisionedMailboxes = new Set();      // 已确认开通的邮箱地址缓存（免重复触发 docker exec）
const pendingMailProvisions = new Map();     // addr -> Promise（并发登录去重）

function normalizeMailLocalPart(username) {
  if (!username || typeof username !== 'string') return null;
  const raw = username.trim();
  // 与 mail_api.py _acct() 保持一致：仅合法 ASCII 英文/数字/._- 自动开通，中文或特殊字符跳过
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(raw)) return null;
  const local = raw.toLowerCase();
  if (local === '.' || local === '..' || local.startsWith('-')) return null;
  return local;
}

function buildMailWebUrl(emailAddr) {
  const base = String(mailConfig.webUrl || 'https://onkn.cn:8888/static/mail/').replace(/\?.*$/, '');
  return `${base}?acct=${encodeURIComponent(emailAddr)}`;
}

async function callMailProjectApi(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), mailConfig.timeoutMs);
  try {
    const resp = await fetch(mailConfig.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const text = await resp.text();
    let json = {};
    try { json = JSON.parse(text); } catch (e) {}
    if (!resp.ok || json.error) {
      throw new Error(json.error || `HTTP ${resp.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureUserMailbox(localPart) {
  const addr = `${localPart}@${mailConfig.domain}`;
  const webUrl = buildMailWebUrl(addr);
  if (provisionedMailboxes.has(addr)) {
    return { email: addr, webUrl, created: false, cached: true };
  }
  if (pendingMailProvisions.has(addr)) {
    return pendingMailProvisions.get(addr);
  }
  const job = (async () => {
    try {
      const res = await callMailProjectApi({ op: 'create', acct: addr });
      if (provisionedMailboxes.size >= 5000) provisionedMailboxes.clear();
      provisionedMailboxes.add(addr);
      const created = Boolean(res && res.created);
      if (created) {
        console.log(`[Mail] 已自动开通邮箱: ${addr}`);
      }
      return { email: addr, webUrl, created, cached: false };
    } finally {
      pendingMailProvisions.delete(addr);
    }
  })();
  pendingMailProvisions.set(addr, job);
  return job;
}

function triggerSocketMailProvision(socket, name, skipProvision = false) {
  if (!mailConfig.enabled) return;
  const local = normalizeMailLocalPart(name);
  if (!local) {
    socket.emit('mail-status', { status: 'skipped', reason: 'non-ascii' });
    return;
  }
  if (skipProvision) {
    socket.emit('mail-status', { status: 'skipped', reason: 'test-skip' });
    return;
  }
  if (!checkRate(socket, 'mail-provision', 10)) return;
  const addr = `${local}@${mailConfig.domain}`;
  const webUrl = buildMailWebUrl(addr);
  if (provisionedMailboxes.has(addr)) {
    socket.emit('mail-status', { status: 'ready', email: addr, webUrl, created: false });
    return;
  }
  socket.emit('mail-status', { status: 'provisioning', email: addr, webUrl });
  ensureUserMailbox(local)
    .then((info) => {
      if (socket.connected && socket.username === name) {
        socket.emit('mail-status', {
          status: 'ready',
          email: info.email,
          webUrl: info.webUrl,
          created: Boolean(info.created)
        });
      }
    })
    .catch((err) => {
      console.warn(`[Mail] 自动开通 ${addr} 失败:`, err && err.message ? err.message : err);
      if (socket.connected && socket.username === name) {
        socket.emit('mail-status', {
          status: 'error',
          email: addr,
          webUrl,
          error: (err && err.message) ? String(err.message).slice(0, 120) : '邮箱服务暂不可用'
        });
      }
    });
}

let pushSubsCache = (() => {
  try {
    if (!fs.existsSync(PUSH_SUBS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf-8'));
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x.endpoint === 'string') : [];
  } catch (e) {
    return [];
  }
})();

function persistPushSubsAsync() {
  return atomicWriteJsonAsync(PUSH_SUBS_FILE, pushSubsCache, true).catch((err) => {
    console.error('[push] 保存订阅失败:', err.message);
  });
}

function removeDeadPushEndpoint(endpoint) {
  const before = pushSubsCache.length;
  pushSubsCache = pushSubsCache.filter((x) => x.endpoint !== endpoint);
  if (pushSubsCache.length !== before) {
    persistPushSubsAsync();
  }
}

function dispatchWebPush(sub, payload, ttl) {
  if (!webPush || !sub || !sub.endpoint || !sub.keys) return;
  try {
    webPush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: ttl })
      .catch((err) => {
        const code = err && err.statusCode;
        if (code === 404 || code === 410) {
          removeDeadPushEndpoint(sub.endpoint);
        }
      });
  } catch (_) {}
}

// 仅推送给该频道已知成员（杜绝密码/私密频道消息泄露给频道外陌生人）
function sendChatPush(channelId, channelName, sender, message) {
  if (!webPush || !pushSubsCache.length) return;
  const ch = channels.get(channelId);
  const known = channelKnownMembers.get(channelId);
  const subs = pushSubsCache.filter((x) => {
    if (!x || !x.endpoint || !x.user || x.user === sender) return false;
    if (ch && ch.users && ch.users.has(x.user)) return true;
    if (known && known.has(x.user)) return true;
    return false;
  });
  if (!subs.length) return;
  const body = (message && String(message).startsWith('data:')) ? '[图片/视频]' : String(message || '').slice(0, 80);
  const payload = JSON.stringify({
    title: String(channelName || '会议消息').slice(0, 40),
    body: String(sender || '') + '：' + body
  });
  for (const sub of subs) {
    dispatchWebPush(sub, payload, 60);
  }
}

function sendDirectCallPush(targetUser, caller, channelName = '') {
  if (!webPush || !pushSubsCache.length) return;
  const subs = pushSubsCache.filter((x) => x && x.endpoint && x.user === targetUser);
  if (!subs.length) return;
  const payload = JSON.stringify(channelName
    ? { title: '📞 频道语音邀请', body: `${caller} 拉你加入频道「${channelName}」，点击加入` }
    : { title: '📞 语音呼叫', body: `${caller} 邀请你语音通话，点击接听` });
  for (const sub of subs) {
    dispatchWebPush(sub, payload, 30);
  }
}

// ====== 频道 & 消息加载与持久化 ======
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
  } catch (e) {
    console.error('加载频道数据失败:', e);
  }
  return new Map();
}

function loadMessages() {
  try {
    if (fs.existsSync(MESSAGES_FILE)) {
      const data = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf-8'));
      const m = new Map();
      for (const [id, msgs] of Object.entries(data)) {
        m.set(id, Array.isArray(msgs) ? msgs : []);
      }
      return m;
    }
  } catch (e) {
    console.error('加载消息数据失败:', e);
  }
  return new Map();
}

let channelsDirty = false;
let messagesDirty = false;
let saveTimer = null;

function buildChannelsSnapshot() {
  const obj = {};
  channels.forEach((ch, id) => {
    obj[id] = {
      name: ch.name,
      password: ch.password,
      owner: ch.owner,
      createdAt: ch.createdAt,
      personTime: ch.personTime || 0
    };
  });
  return obj;
}

function buildMessagesSnapshot() {
  const obj = {};
  channelMessages.forEach((msgs, id) => {
    obj[id] = msgs;
  });
  return obj;
}

function debouncedSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    let retry = false;

    if (channelsDirty) {
      channelsDirty = false;
      try {
        await atomicWriteJsonAsync(CHANNELS_FILE, buildChannelsSnapshot(), true);
      } catch (e) {
        console.error('保存频道失败:', e.message || e);
        channelsDirty = true;
        retry = true;
      }
    }

    if (messagesDirty) {
      messagesDirty = false;
      try {
        await atomicWriteJsonAsync(MESSAGES_FILE, buildMessagesSnapshot(), false);
      } catch (e) {
        console.error('保存消息失败:', e.message || e);
        messagesDirty = true;
        retry = true;
      }
    }

    if (retry) setTimeout(debouncedSave, 2000);
  }, 1000);
}

function saveChannels() {
  channelsDirty = true;
  debouncedSave();
}

function saveMessages() {
  messagesDirty = true;
  debouncedSave();
}

function flushPersistenceSync() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (channelsDirty) {
    try {
      atomicWriteJsonSync(CHANNELS_FILE, buildChannelsSnapshot(), true);
      channelsDirty = false;
    } catch (e) {
      console.error('[Shutdown] 频道落盘失败:', e.message);
    }
  }
  if (messagesDirty) {
    try {
      atomicWriteJsonSync(MESSAGES_FILE, buildMessagesSnapshot(), false);
      messagesDirty = false;
    } catch (e) {
      console.error('[Shutdown] 消息落盘失败:', e.message);
    }
  }
}

// ====== 核心内存状态 ======
const channels = loadChannels();
const channelMessages = loadMessages();
const channelKnownMembers = new Map(); // channelId -> Set<username>（用于 Web Push 隐私边界）
const screenShareStatus = new Map();   // channelId -> Map<userId, boolean>
const screenShareSurface = new Map();  // channelId -> Map<userId, 'browser'|'window'|'monitor'|''>
const screenShareOrientation = new Map(); // channelId -> Map<userId, { orientation, angle, isIOS, isMobile, vw, vh, trackW, trackH }>

function sanitizeScreenOrientationMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const orientation = raw.orientation === 'landscape' ? 'landscape' : (raw.orientation === 'portrait' ? 'portrait' : '');
  if (!orientation) return null;
  const rawAngle = Number(raw.angle);
  const normAngle = Number.isFinite(rawAngle) ? (((Math.round(rawAngle / 90) * 90) % 360) + 360) % 360 : 0;
  const clampDim = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 16384 ? Math.round(n) : 0;
  };
  return {
    orientation,
    angle: normAngle,
    isIOS: !!raw.isIOS,
    isMobile: !!raw.isMobile,
    vw: clampDim(raw.vw),
    vh: clampDim(raw.vh),
    trackW: clampDim(raw.trackW),
    trackH: clampDim(raw.trackH)
  };
}
const remoteControlSessions = new Map(); // channelId -> Map<sharerName, controllerName>
const remoteControlPending = new Map();  // channelId -> Map<sharerName, { controller, timer }>
const inviteTokens = new Map();        // token -> { channelId, createdAt, maxUses, uses, expiresIn }
const mutedUsers = new Map();          // channelId -> Set<userId>
const joinTimers = new Map();          // channelId -> Map<userId, joinTimestamp>
const deleteTimers = new Map();        // channelId -> timeout handle
const channelDeleteAt = new Map();     // channelId -> epoch ms（保留倒计时给刷新/新登录用户）
const typingUsers = new Map();         // channelId -> Map<userId, timeout>
const userIps = new Map();             // username -> ip
const userSockets = new Map();         // username -> Set<socketId>
const activeUsernames = new Set();     // username
const rateLimitMap = new Map();        // `${socket.id}:${event}` -> { count, resetAt }
const pendingDirectCalls = new Map();  // callId -> { id, mode, caller, callee, channelId, channelName, createdAt, timer }
const pullJoinGrants = new Map();      // `${username}:${channelId}` -> expiresAt
const scheduledMessageTimers = new Map(); // schedId -> { id, channelId, user, timer }

const MAX_MESSAGES = 200;
const MAX_CHANNEL_MESSAGES_BYTES = 25 * 1024 * 1024; // 单频道消息内存上限 25MB（防 base64 大图 OOM）
const MAX_TEXT_MESSAGE_LENGTH = 5000;
const MAX_SCHEDULED_PER_USER = 20;
const MAX_SCHEDULED_GLOBAL = 200;
const MAX_REACTIONS_PER_MESSAGE = 30;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ====== 频道序列化 & 自动删除统一辅助 ======
function serializeChannel(channelId) {
  const ch = channels.get(channelId);
  if (!ch) return null;
  const payload = {
    id: channelId,
    name: ch.name,
    users: Array.from(ch.users),
    hasPassword: !!ch.password,
    owner: ch.owner,
    personTime: ch.personTime || 0,
    pendingDelete: deleteTimers.has(channelId)
  };
  const delAt = channelDeleteAt.get(channelId);
  if (payload.pendingDelete && delAt) {
    payload.deleteAt = delAt;
  }
  return payload;
}

function calcDeleteDelay(personTimeSeconds) {
  const BASE_DELAY = 10 * 60 * 1000;     // 10 分钟基础
  const MAX_DELAY = 24 * 60 * 60 * 1000; // 24 小时上限
  const delay = BASE_DELAY + personTimeSeconds * 0.2 * 1000;
  return Math.min(Math.round(delay), MAX_DELAY);
}

function cancelChannelAutoDelete(channelId, notify = false) {
  if (deleteTimers.has(channelId)) {
    clearTimeout(deleteTimers.get(channelId));
    deleteTimers.delete(channelId);
    channelDeleteAt.delete(channelId);
    if (notify) io.emit('channel-delete-cancelled', channelId);
    return true;
  }
  channelDeleteAt.delete(channelId);
  return false;
}

function scheduleChannelAutoDelete(channelId, channel, logPrefix = '频道空闲') {
  cancelChannelAutoDelete(channelId, false);
  const delay = calcDeleteDelay(channel.personTime || 0);
  const deleteAt = Date.now() + delay;
  console.log(`${logPrefix}: ${channel.name} (${channelId}) → ${Math.round(delay / 1000 / 60)} 分钟后删除`);
  const timer = setTimeout(() => {
    deleteTimers.delete(channelId);
    channelDeleteAt.delete(channelId);
    const ch = channels.get(channelId);
    if (ch && ch.users.size === 0) {
      deleteChannel(channelId, ch);
    }
  }, delay);
  deleteTimers.set(channelId, timer);
  channelDeleteAt.set(channelId, deleteAt);
  return deleteAt;
}

// 启动时为空频道恢复删除计时器
for (const [channelId, channel] of channels) {
  if (channel.users.size === 0) {
    scheduleChannelAutoDelete(channelId, channel, '恢复空闲频道删除计时');
  }
}

// ====== 异步密码哈希与验证（不阻塞事件循环） ======
function hashPasswordAsync(plainPassword) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(plainPassword, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(salt + ':' + derivedKey.toString('hex'));
    });
  });
}

function verifyPasswordAsync(plainPassword, stored) {
  return new Promise((resolve) => {
    if (typeof plainPassword !== 'string' || typeof stored !== 'string') return resolve(false);
    // 向后兼容：无冒号即为明文密码
    if (stored.indexOf(':') === -1) {
      return resolve(safeCompareSecret(plainPassword, stored));
    }
    const [salt, hash] = stored.split(':');
    if (!salt || !hash) return resolve(false);
    crypto.scrypt(plainPassword, salt, 64, (err, derivedKey) => {
      if (err) return resolve(false);
      const hashBuf = Buffer.from(hash, 'hex');
      if (derivedKey.length !== hashBuf.length) return resolve(false);
      resolve(crypto.timingSafeEqual(derivedKey, hashBuf));
    });
  });
}

// ====== 通用业务辅助函数 ======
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

function findSocketByUsername(username, requiredChannelId = null) {
  const socketIds = userSockets.get(username);
  if (!socketIds) return null;
  for (const id of socketIds) {
    const s = io.sockets.sockets.get(id);
    if (!s || s.username !== username || !s.currentChannel) continue;
    if (requiredChannelId && s.currentChannel !== requiredChannelId) continue;
    return s;
  }
  return null;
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

function cancelPendingCallsForChannel(channelId, reason, message) {
  for (const [callId, call] of pendingDirectCalls) {
    if (call.mode !== 'pull' || call.channelId !== channelId) continue;
    clearTimeout(call.timer);
    pendingDirectCalls.delete(callId);
    emitToUser(call.caller, 'direct-call-ended', { callId, reason, message });
    emitToUser(call.callee, 'direct-call-ended', { callId, reason, message });
  }
}

function estimateMessageBytes(msg) {
  if (!msg || typeof msg.message !== 'string') return 128;
  return Buffer.byteLength(msg.message, 'utf8') + 256;
}

function appendChannelMessage(channelId, msg) {
  if (!channelMessages.has(channelId)) channelMessages.set(channelId, []);
  const msgs = channelMessages.get(channelId);
  msgs.push(msg);
  if (msgs.length > MAX_MESSAGES) {
    msgs.splice(0, msgs.length - MAX_MESSAGES);
  }
  // 字节预算控制：防止大 base64 媒体无限堆内存（至少保留最新 1 条）
  let totalBytes = 0;
  for (let i = 0; i < msgs.length; i++) totalBytes += estimateMessageBytes(msgs[i]);
  while (totalBytes > MAX_CHANNEL_MESSAGES_BYTES && msgs.length > 1) {
    const dropped = msgs.shift();
    totalBytes -= estimateMessageBytes(dropped);
  }
  saveMessages();
}

function sanitizeChatPayload(data, username) {
  if (!data || typeof data !== 'object') return null;
  if (typeof data.message !== 'string' || data.message.length === 0) return null;

  const rawType = typeof data.type === 'string' ? data.type : 'text';
  const type = (rawType === 'image' || rawType === 'video') ? rawType : 'text';
  let message = data.message;

  if (type === 'image' || type === 'video') {
    if (!/^data:(image|video)\//i.test(message)) return null;
  } else {
    message = message.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    if (message.length === 0 || message.length > MAX_TEXT_MESSAGE_LENGTH) return null;
  }

  const nowTime = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const msg = {
    user: username,
    type,
    message,
    time: (typeof data.time === 'string' && data.time.trim().length > 0 && data.time.length <= 32)
      ? data.time.trim()
      : nowTime
  };
  if (typeof data.tts === 'boolean') msg.tts = data.tts;
  if (typeof data.fileName === 'string' && data.fileName.length > 0) {
    msg.fileName = data.fileName.slice(0, 255);
  }
  return msg;
}

function relaySignaling(socket, eventName, data) {
  if (!socket.currentChannel || !socket.userId) return;
  if (!data || typeof data !== 'object') return;
  const payload = Object.assign({}, data, { from: socket.userId });
  if (typeof payload.to === 'string' && payload.to.length > 0) {
    // 仅允许转发给同一频道内的目标用户，防止跨频道串信令
    const target = findSocketByUsername(payload.to, socket.currentChannel);
    if (target) {
      target.emit(eventName, payload);
    }
    return;
  }
  socket.to(socket.currentChannel).emit(eventName, payload);
}

function clearUserChannelEphemeralState(channelId, userId, reason) {
  if (screenShareStatus.has(channelId)) {
    const m = screenShareStatus.get(channelId);
    m.delete(userId);
    if (m.size === 0) screenShareStatus.delete(channelId);
  }
  if (screenShareSurface.has(channelId)) {
    const m = screenShareSurface.get(channelId);
    m.delete(userId);
    if (m.size === 0) screenShareSurface.delete(channelId);
  }
  if (screenShareOrientation.has(channelId)) {
    const m = screenShareOrientation.get(channelId);
    m.delete(userId);
    if (m.size === 0) screenShareOrientation.delete(channelId);
  }
  if (mutedUsers.has(channelId)) {
    const s = mutedUsers.get(channelId);
    s.delete(userId);
    if (s.size === 0) mutedUsers.delete(channelId);
  }
  // RC (v2.67): 共享者或控制者任一方离开/被踢都结束远程控制会话
  const rcSessions = remoteControlSessions.get(channelId);
  if (rcSessions) {
    for (const sharerName of Array.from(rcSessions.keys())) {
      if (sharerName === userId || rcSessions.get(sharerName) === userId) {
        endRemoteControl(channelId, sharerName, reason);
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
      io.to(channelId).emit('typing-users', Array.from(typeMap.keys()));
    }
    if (typeMap.size === 0) typingUsers.delete(channelId);
  }
}

// 定期清理过期缓存（每 5 分钟：速率限制、免密拉人授权、过期邀请令牌）
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(key);
  }
  for (const [key, entry] of httpRateLimitMap) {
    if (now > entry.resetAt) httpRateLimitMap.delete(key);
  }
  for (const [key, exp] of pullJoinGrants) {
    if (now > exp) pullJoinGrants.delete(key);
  }
  for (const [token, invite] of inviteTokens) {
    if (now - invite.createdAt > invite.expiresIn) {
      inviteTokens.delete(token);
    }
  }
}, 5 * 60 * 1000);
cleanupInterval.unref();

// ====== HTTP API 路由 ======
app.get('/api/config', (req, res) => {
  res.json({ iceServers: config.iceServers });
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    version: pkg.version || '3.8.2',
    uptimeSec: Math.round(process.uptime()),
    connections: io.sockets.sockets.size,
    onlineUsers: activeUsernames.size,
    channels: channels.size,
    pendingCalls: pendingDirectCalls.size,
    scheduledMessages: scheduledMessageTimers.size,
    pushSubscriptions: pushSubsCache.length,
    mailAutoReg: mailConfig.enabled,
    memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024)
  });
});

// BUGFIX: N1 清空所有频道/消息/连接（强制使用已配置 nukeSecret + timingSafeEqual + 限流 + 全状态清理）
app.post('/api/nuke', async (req, res) => {
  if (!checkHttpRate(req, 'nuke', 5)) {
    return res.status(429).json({ error: 'too many requests' });
  }
  const expectedSecret = typeof config.nukeSecret === 'string' ? config.nukeSecret.trim() : '';
  if (!expectedSecret) {
    return res.status(503).json({ error: 'nuke endpoint disabled: nukeSecret not configured' });
  }
  const secret = req.body && typeof req.body.secret === 'string' ? req.body.secret : '';
  if (!safeCompareSecret(secret, expectedSecret)) {
    console.warn('[Nuke] 密钥验证失败，来自:', getRequestIp(req));
    return res.status(403).json({ error: 'unauthorized: invalid nukeSecret' });
  }

  console.log('[Nuke] 开始清空所有频道、消息、连接...');

  io.emit('nuked', { reason: '管理员已清空所有频道，即将返回首页' });

  for (const [, socket] of io.sockets.sockets) {
    if (socket.currentChannel) {
      socket.leave(socket.currentChannel);
    }
    socket.currentChannel = null;
  }

  for (const [, timer] of deleteTimers) clearTimeout(timer);
  deleteTimers.clear();
  channelDeleteAt.clear();

  for (const [, call] of pendingDirectCalls) clearTimeout(call.timer);
  pendingDirectCalls.clear();
  pullJoinGrants.clear();
  inviteTokens.clear();

  for (const [, entry] of scheduledMessageTimers) clearTimeout(entry.timer);
  scheduledMessageTimers.clear();

  for (const [, pendMap] of remoteControlPending) {
    for (const [, p] of pendMap) clearTimeout(p.timer);
  }
  remoteControlPending.clear();
  remoteControlSessions.clear();

  for (const [, typeMap] of typingUsers) {
    for (const [, t] of typeMap) clearTimeout(t);
  }
  typingUsers.clear();

  channels.clear();
  channelMessages.clear();
  channelKnownMembers.clear();
  joinTimers.clear();
  screenShareStatus.clear();
  screenShareSurface.clear();
  screenShareOrientation.clear();
  mutedUsers.clear();
  activeUsernames.clear();
  userSockets.clear();
  userIps.clear();

  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  channelsDirty = false;
  messagesDirty = false;

  try {
    await atomicWriteJsonAsync(CHANNELS_FILE, {}, true);
    await atomicWriteJsonAsync(MESSAGES_FILE, {}, false);
    console.log('[Nuke] 数据文件已清空');
  } catch (err) {
    console.error('[Nuke] 文件写入失败:', err.message);
    return res.status(500).json({ error: 'file write failed' });
  }

  io.emit('channel-updated', null);

  const usersCount = io.sockets.sockets.size;
  console.log(`[Nuke] 完成！已清空所有数据，${usersCount} 个连接已通知`);
  res.json({ ok: true, message: `已清空所有频道、消息、连接（${usersCount} 个用户已通知）` });
});

// ---- Web Push 订阅端点（GET 公钥 / 订阅 upsert / 退订）----
app.get('/api/push/vapid-public', (req, res) => {
  res.json({ key: config.pushVapidPublicKey || null });
});

app.post('/api/push/subscribe', async (req, res) => {
  if (!checkHttpRate(req, 'push-sub', 30)) {
    return res.status(429).json({ error: 'too many requests' });
  }
  const b = req.body;
  if (
    !b ||
    typeof b.endpoint !== 'string' ||
    !/^https:\/\//i.test(b.endpoint) ||
    b.endpoint.length > 500 ||
    !b.keys ||
    typeof b.keys.p256dh !== 'string' ||
    typeof b.keys.auth !== 'string' ||
    !b.keys.p256dh ||
    !b.keys.auth ||
    b.keys.p256dh.length > 256 ||
    b.keys.auth.length > 128
  ) {
    return res.status(400).json({ error: 'bad subscription' });
  }

  const user = typeof b.user === 'string' ? b.user.trim().slice(0, 60) : '';
  pushSubsCache = pushSubsCache.filter((x) => x.endpoint !== b.endpoint);

  // 限制单用户订阅上限（淘汰最旧）
  if (user) {
    const userEntries = pushSubsCache.filter((x) => x.user === user);
    if (userEntries.length >= MAX_PUSH_SUBS_PER_USER) {
      userEntries.sort((a, b2) => (a.at || 0) - (b2.at || 0));
      const dropEp = new Set(userEntries.slice(0, userEntries.length - MAX_PUSH_SUBS_PER_USER + 1).map((x) => x.endpoint));
      pushSubsCache = pushSubsCache.filter((x) => !dropEp.has(x.endpoint));
    }
  }

  pushSubsCache.push({
    endpoint: b.endpoint,
    keys: { p256dh: b.keys.p256dh, auth: b.keys.auth },
    user,
    at: Date.now()
  });

  // 全局订阅数上限保护
  if (pushSubsCache.length > MAX_PUSH_SUBS_TOTAL) {
    pushSubsCache.sort((a, b2) => (a.at || 0) - (b2.at || 0));
    pushSubsCache = pushSubsCache.slice(pushSubsCache.length - MAX_PUSH_SUBS_TOTAL);
  }

  await persistPushSubsAsync();
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', async (req, res) => {
  if (!checkHttpRate(req, 'push-unsub', 30)) {
    return res.status(429).json({ error: 'too many requests' });
  }
  const b = req.body;
  if (!b || typeof b.endpoint !== 'string' || !b.endpoint || b.endpoint.length > 500) {
    return res.status(400).json({ error: 'bad endpoint' });
  }
  const before = pushSubsCache.length;
  pushSubsCache = pushSubsCache.filter((x) => x.endpoint !== b.endpoint);
  if (pushSubsCache.length !== before) {
    await persistPushSubsAsync();
  }
  res.json({ ok: true });
});

// ====== Socket.IO ======
io.on('connection', (socket) => {
  console.log('用户连接:', socket.id);

  socket.on('login', (username, opts) => {
    if (!username || typeof username !== 'string') return;
    const name = username.trim();
    if (name.length === 0 || name.length > 20) return;

    // S2: 用户名去重防冒充（同一 socket 允许重登刷新）
    if (activeUsernames.has(name) && socket.username !== name) {
      socket.emit('login-error', '该用户名已在线，请换一个名字');
      return;
    }

    // 同一 socket 改名重登：清理旧用户名索引与旧 IP 记录
    if (socket.username && socket.username !== name) {
      const oldName = socket.username;
      const oldSockets = userSockets.get(oldName);
      if (oldSockets) {
        oldSockets.delete(socket.id);
        if (oldSockets.size === 0) {
          userSockets.delete(oldName);
          activeUsernames.delete(oldName);
          userIps.delete(oldName);
          socket.broadcast.emit('user-offline', { name: oldName });
        }
      }
    }

    socket.username = name;
    activeUsernames.add(name);
    if (!userSockets.has(name)) userSockets.set(name, new Set());
    userSockets.get(name).add(socket.id);

    const clientIp = socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim()
      || socket.handshake.address
      || socket.request.connection?.remoteAddress;
    userIps.set(name, clientIp);

    socket.broadcast.emit('user-online', { name, ip: clientIp });

    const onlineUsers = [];
    for (const [uname, uip] of userIps) {
      onlineUsers.push({ name: uname, ip: uip });
    }
    socket.emit('online-users', onlineUsers);

    const list = [];
    for (const id of channels.keys()) {
      const serialized = serializeChannel(id);
      if (serialized) list.push(serialized);
    }
    socket.emit('channel-list', list);

    // v3.13.0: 异步自动通过 Mail 项目开通同名 @onkn.cn 邮箱（仅合法英文/数字用户名，非阻塞）
    const skipMail = Boolean(
      (opts && typeof opts === 'object' && opts.skipMailProvision) ||
      (socket.handshake && socket.handshake.auth && socket.handshake.auth.skipMailProvision)
    );
    triggerSocketMailProvision(socket, name, skipMail);
  });

  // v3.13.0: 客户端手动重试自动开通邮箱（失败态点击重连）
  socket.on('mail-retry', () => {
    if (!socket.username) return;
    triggerSocketMailProvision(socket, socket.username, false);
  });

  // 创建频道（支持异步密码哈希）
  socket.on('create-channel', async (data) => {
    try {
      if (!socket.username) return;
      if (!checkRate(socket, 'create-channel', 5)) return;
      if (!data) return;
      const name = typeof data === 'string' ? data : (typeof data === 'object' ? data.name : null);
      if (!name || typeof name !== 'string') return;
      const trimmedName = name.trim();
      if (trimmedName.length === 0 || trimmedName.length > 30) return;

      const plainPassword = (typeof data === 'object' && typeof data.password === 'string' && data.password.length > 0)
        ? data.password.slice(0, 128)
        : null;
      const hashedPassword = plainPassword ? await hashPasswordAsync(plainPassword) : null;
      const channelId = generateRoomId();
      channels.set(channelId, {
        id: channelId,
        name: trimmedName,
        users: new Set(),
        password: hashedPassword,
        owner: socket.username,
        createdAt: Date.now(),
        personTime: 0
      });
      saveChannels();
      io.emit('channel-created', serializeChannel(channelId));
    } catch (err) {
      console.error('[create-channel] 异常:', err.message);
    }
  });

  // 加入频道（异步密码校验 + 自动退出旧频道防幽灵用户）
  socket.on('join-channel', async (data) => {
    try {
      if (!socket.username) return;
      if (!checkRate(socket, 'join-channel', 10)) return;
      if (!data) return;
      const channelId = typeof data === 'string' ? data : (typeof data === 'object' ? data.channelId : null);
      if (typeof channelId !== 'string' || !channelId) return;
      const password = (typeof data === 'object' && typeof data.password === 'string') ? data.password : '';
      const userId = socket.username;
      const channel = channels.get(channelId);
      if (!channel) return socket.emit('join-error', '频道不存在');

      // 密码哈希验证（向后兼容明文密码；若持有频道内拉人一次性授权 pullJoinGrants 则豁免密码）
      const grantKey = `${userId}:${channelId}`;
      const grantExp = pullJoinGrants.get(grantKey);
      const hasPullGrant = Boolean(grantExp && grantExp > Date.now());
      if (hasPullGrant) pullJoinGrants.delete(grantKey);
      if (channel.password && !hasPullGrant) {
        const ok = await verifyPasswordAsync(password, channel.password);
        if (!ok) return socket.emit('join-error', '密码错误');
      }

      // 异步密码校验后再次确认 socket 与频道仍存活
      if (!socket.connected || !channels.has(channelId)) return;

      // 切频道防幽灵用户：若仍在其他频道，先完整退出旧频道
      if (socket.currentChannel && socket.currentChannel !== channelId) {
        socket._leaving = false;
        handleLeave(socket);
      }

      // 加入频道时自动取消未接听的直接呼叫
      cancelPendingCallsForUser(userId, 'busy', `${userId} 已加入其他频道`, { skipOwnPullAsCaller: true });

      socket.join(channelId);
      socket.currentChannel = channelId;
      socket.userId = userId;
      socket._leaving = false;
      channel.users.add(userId);
      if (!channelKnownMembers.has(channelId)) channelKnownMembers.set(channelId, new Set());
      channelKnownMembers.get(channelId).add(userId);

      const clientIp = socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim()
        || socket.handshake.address
        || socket.request.connection?.remoteAddress;
      userIps.set(userId, clientIp);

      if (!joinTimers.has(channelId)) joinTimers.set(channelId, new Map());
      joinTimers.get(channelId).set(userId, Date.now());

      // 取消该频道的自动删除计时器
      cancelChannelAutoDelete(channelId, true);

      console.log(`用户 ${userId} 加入频道 ${channel.name} (${channelId})`);

      const channelScreenStatus = screenShareStatus.get(channelId) || new Map();
      const channelScreenOrientations = screenShareOrientation.get(channelId) || new Map();
      const channelMuted = mutedUsers.get(channelId) || new Set();
      const roomUsers = Array.from(channel.users)
        .filter((u) => u !== userId)
        .map((u) => ({
          name: u,
          screenSharing: channelScreenStatus.get(u) || false,
          screenOrientationMeta: channelScreenOrientations.get(u) || null,
          muted: channelMuted.has(u),
          ip: userIps.get(u) || ''
        }));
      socket.emit('room-users', roomUsers);
      socket.to(channelId).emit('user-connected', { name: userId, ip: userIps.get(userId) || '' });

      io.emit('channel-updated', serializeChannel(channelId));
      socket.to(channelId).emit('user-joined-notification', { user: userId, channel: channel.name });

      const history = channelMessages.get(channelId) || [];
      socket.emit('chat-history', history);
    } catch (err) {
      console.error('[join-channel] 异常:', err.message);
      socket.emit('join-error', '加入频道失败，请重试');
    }
  });

  // ====== 直接语音呼叫（双方均不在频道中 → 接听后自动新建频道拉入双方） ======
  socket.on('direct-call-request', (data) => {
    if (!socket.username) return;
    if (!checkRate(socket, 'direct-call', 10)) {
      return socket.emit('direct-call-error', '呼叫过于频繁，请稍后再试');
    }
    const caller = socket.username;
    const targetUser = (data && typeof data === 'object' && typeof data.targetUser === 'string')
      ? data.targetUser.trim()
      : '';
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

  // ====== 在频道里拉人（邀请在线用户直接加入当前频道，支持免密直进） ======
  socket.on('channel-pull-request', (data) => {
    if (!socket.username) return;
    if (!checkRate(socket, 'direct-call', 10)) {
      return socket.emit('direct-call-error', '拉人过于频繁，请稍后再试');
    }
    const caller = socket.username;
    const targetUser = (data && typeof data === 'object' && typeof data.targetUser === 'string')
      ? data.targetUser.trim()
      : '';
    const channelId = (data && typeof data === 'object' && typeof data.channelId === 'string' && data.channelId)
      ? data.channelId
      : socket.currentChannel;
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
    const callId = (data && typeof data === 'object' && typeof data.callId === 'string') ? data.callId : null;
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
    const callId = (data && typeof data === 'object' && typeof data.callId === 'string') ? data.callId : null;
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
    const callId = (data && typeof data === 'object' && typeof data.callId === 'string') ? data.callId : null;
    const call = callId ? pendingDirectCalls.get(callId) : findPendingCallForUser(socket.username);
    if (!call || call.callee !== socket.username) {
      return socket.emit('direct-call-error', '呼叫已失效或已取消');
    }
    clearTimeout(call.timer);
    pendingDirectCalls.delete(call.id);

    // 分支 A：频道内拉人（mode === 'pull'）
    if (call.mode === 'pull') {
      const targetChannel = channels.get(call.channelId);
      if (!targetChannel) {
        emitToUser(call.caller, 'direct-call-ended', { callId: call.id, reason: 'error', message: '频道已不存在' });
        return socket.emit('direct-call-error', '目标频道已不存在');
      }
      pullJoinGrants.set(`${call.callee}:${call.channelId}`, Date.now() + 30000);
      const channelPayload = serializeChannel(call.channelId);
      console.log(`[ChannelPull] ${call.callee} 接受 ${call.caller} 邀请加入频道 ${targetChannel.name} (${call.channelId})`);
      emitToUser(call.caller, 'direct-call-ended', { callId: call.id, reason: 'accepted', message: `${call.callee} 已接受邀请，正在加入频道` });
      emitToUser(call.callee, 'direct-call-accepted', { callId: call.id, mode: 'pull', channel: channelPayload, autoOpenMic: true, bypassPassword: true });
      return;
    }

    // 分支 B：双方空闲呼叫（mode === 'create'）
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

    const channelPayload = serializeChannel(channelId);
    io.emit('channel-created', channelPayload);

    console.log(`[DirectCall] ${call.callee} 接听 ${call.caller}，自动创建频道 ${channelName} (${channelId})`);
    emitToUser(call.caller, 'direct-call-accepted', { callId: call.id, mode: 'create', channel: channelPayload, autoOpenMic: true });
    emitToUser(call.callee, 'direct-call-accepted', { callId: call.id, mode: 'create', channel: channelPayload, autoOpenMic: true });
  });

  // 生成邀请链接
  socket.on('create-invite', (data) => {
    if (!socket.username || !data || typeof data !== 'object') return;
    if (!checkRate(socket, 'create-invite', 20)) return;
    const { channelId, maxUses, expiresIn } = data;
    if (typeof channelId !== 'string') return;
    const channel = channels.get(channelId);
    if (!channel) return;
    if (socket.currentChannel !== channelId && channel.owner !== socket.username) return;

    const safeMaxUses = (typeof maxUses === 'number' && maxUses >= 0 && maxUses <= 1000) ? Math.floor(maxUses) : 0;
    const safeExpiresIn = (typeof expiresIn === 'number' && expiresIn >= 60000 && expiresIn <= 30 * 86400000)
      ? Math.floor(expiresIn)
      : 86400000;

    const token = crypto.randomBytes(8).toString('hex');
    inviteTokens.set(token, {
      channelId,
      createdAt: Date.now(),
      maxUses: safeMaxUses,
      uses: 0,
      expiresIn: safeExpiresIn
    });
    socket.emit('invite-created', { token, channelId });
  });

  // 通过邀请链接加入
  socket.on('join-by-invite', (token) => {
    if (typeof token !== 'string' || !token) return;
    if (!checkRate(socket, 'join-by-invite', 20)) return;
    const invite = inviteTokens.get(token);
    if (!invite) return socket.emit('join-error', '邀请链接无效或已过期');

    if (invite.maxUses > 0 && invite.uses >= invite.maxUses) {
      return socket.emit('join-error', '邀请链接已达使用次数上限');
    }
    if (Date.now() - invite.createdAt > invite.expiresIn) {
      inviteTokens.delete(token);
      return socket.emit('join-error', '邀请链接已过期');
    }

    const channel = channels.get(invite.channelId);
    if (!channel) return socket.emit('join-error', '频道不存在');

    invite.uses++;
    socket.emit('invite-valid', { channelId: invite.channelId, channelName: channel.name, hasPassword: !!channel.password });
  });

  // 房主踢人（完整清理共享/远控/静音/输入状态 + 通知房主 + 空频道自动删除计时）
  socket.on('kick-user', (data) => {
    if (!socket.username || !data || typeof data !== 'object') return;
    const { channelId, targetUser } = data;
    if (typeof channelId !== 'string' || typeof targetUser !== 'string') return;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;
    if (targetUser === socket.username) return;

    const targetSids = userSockets.get(targetUser);
    let kicked = false;
    if (targetSids) {
      for (const sid of targetSids) {
        const s = io.sockets.sockets.get(sid);
        if (s && s.currentChannel === channelId) {
          s.emit('kicked', { channel: channel.name });
          s.leave(channelId);
          s.currentChannel = null;
          kicked = true;
        }
      }
    }
    if (kicked) {
      channel.users.delete(targetUser);
      if (joinTimers.has(channelId)) {
        const tm = joinTimers.get(channelId);
        if (tm.has(targetUser)) {
          const duration = (Date.now() - tm.get(targetUser)) / 1000;
          channel.personTime = (channel.personTime || 0) + duration;
          tm.delete(targetUser);
          saveChannels();
        }
        if (tm.size === 0) joinTimers.delete(channelId);
      }
      cancelPendingCallsForUser(targetUser, 'cancelled', `${targetUser} 已离开频道`, { onlyPullFromChannelId: channelId });
      clearUserChannelEphemeralState(channelId, targetUser, 'kicked');
      // 通知频道内所有人（含房主自己）清理该用户 WebRTC 连接
      io.to(channelId).emit('user-disconnected', targetUser);

      if (channel.users.size === 0) {
        scheduleChannelAutoDelete(channelId, channel, '频道踢人后空闲');
      }
    }
    io.emit('channel-updated', serializeChannel(channelId));
  });

  // 房主静音他人
  socket.on('mute-user', (data) => {
    if (!socket.username || !data || typeof data !== 'object') return;
    const { channelId, targetUser } = data;
    if (typeof channelId !== 'string' || typeof targetUser !== 'string') return;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;

    if (!mutedUsers.has(channelId)) mutedUsers.set(channelId, new Set());
    mutedUsers.get(channelId).add(targetUser);

    io.to(channelId).emit('user-muted', { user: targetUser, muted: true });
  });

  socket.on('unmute-user', (data) => {
    if (!socket.username || !data || typeof data !== 'object') return;
    const { channelId, targetUser } = data;
    if (typeof channelId !== 'string' || typeof targetUser !== 'string') return;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;

    if (mutedUsers.has(channelId)) {
      const s = mutedUsers.get(channelId);
      s.delete(targetUser);
      if (s.size === 0) mutedUsers.delete(channelId);
    }
    io.to(channelId).emit('user-muted', { user: targetUser, muted: false });
  });

  // 音量/说话状态广播
  socket.on('speaking-status', (data) => {
    if (!socket.currentChannel || !socket.userId || !data || typeof data !== 'object') return;
    socket.to(socket.currentChannel).emit('speaking-status', { user: socket.userId, speaking: !!data.speaking });
  });

  // SO1: 重连后通知频道内其他用户重发 offer
  socket.on('reconnect', () => {
    if (socket.currentChannel && socket.userId) {
      console.log(`用户 ${socket.userId} 重连到频道 ${socket.currentChannel}`);
      socket.to(socket.currentChannel).emit('user-reconnected', socket.userId);
    }
  });

  // WebRTC 信令单播转发（统一封装 + 同频道隔离校验）
  socket.on('offer', (data) => relaySignaling(socket, 'offer', data));
  socket.on('answer', (data) => relaySignaling(socket, 'answer', data));
  socket.on('ice-candidate', (data) => relaySignaling(socket, 'ice-candidate', data));

  socket.on('audio-status', (data) => {
    if (!socket.currentChannel || !socket.userId || !data || typeof data !== 'object') return;
    socket.to(socket.currentChannel).emit('audio-status', { user: socket.userId, enabled: !!data.enabled });
  });

  socket.on('screen-share-status', (data) => {
    if (!socket.currentChannel || !socket.userId || !data || typeof data !== 'object') return;
    const channelId = socket.currentChannel;
    const sharing = !!data.sharing;
    const orientationMeta = sharing ? sanitizeScreenOrientationMeta(data.orientationMeta) : null;
    if (sharing) {
      if (!screenShareStatus.has(channelId)) screenShareStatus.set(channelId, new Map());
      screenShareStatus.get(channelId).set(socket.userId, true);
      if (!screenShareSurface.has(channelId)) screenShareSurface.set(channelId, new Map());
      screenShareSurface.get(channelId).set(socket.userId, typeof data.surface === 'string' ? data.surface : '');
      if (orientationMeta) {
        if (!screenShareOrientation.has(channelId)) screenShareOrientation.set(channelId, new Map());
        screenShareOrientation.get(channelId).set(socket.userId, orientationMeta);
      }
    } else {
      if (screenShareStatus.has(channelId)) {
        const m = screenShareStatus.get(channelId);
        m.delete(socket.userId);
        if (m.size === 0) screenShareStatus.delete(channelId);
      }
      if (screenShareSurface.has(channelId)) {
        const m = screenShareSurface.get(channelId);
        m.delete(socket.userId);
        if (m.size === 0) screenShareSurface.delete(channelId);
      }
      if (screenShareOrientation.has(channelId)) {
        const m = screenShareOrientation.get(channelId);
        m.delete(socket.userId);
        if (m.size === 0) screenShareOrientation.delete(channelId);
      }
      if (remoteControlSessions.has(channelId) && remoteControlSessions.get(channelId).has(socket.username)) {
        endRemoteControl(channelId, socket.username, 'share-stopped');
      }
    }
    socket.to(channelId).emit('screen-share-status', { user: socket.userId, sharing, orientationMeta });
  });

  // v3.12.0: 共享屏幕方向/尺寸元数据动态更新（解决 iOS / iPhone Duo 横屏共享方向同步）
  socket.on('screen-share-orientation', (data) => {
    if (!socket.currentChannel || !socket.userId || !data || typeof data !== 'object') return;
    if (!checkRate(socket, 'screen-orientation', 20)) return;
    const channelId = socket.currentChannel;
    const chScreen = screenShareStatus.get(channelId);
    if (!chScreen || !chScreen.get(socket.userId)) return;
    const orientationMeta = sanitizeScreenOrientationMeta(data.orientationMeta || data);
    if (!orientationMeta) return;
    if (!screenShareOrientation.has(channelId)) screenShareOrientation.set(channelId, new Map());
    screenShareOrientation.get(channelId).set(socket.userId, orientationMeta);
    socket.to(channelId).emit('screen-share-orientation', { user: socket.userId, orientationMeta });
  });

  // ====== RC (v2.67): 远程控制 ======
  socket.on('remote-control-request', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data !== 'object' || typeof data.to !== 'string') return;
    if (!checkRate(socket, 'rc-request', 10)) return;
    const channelId = socket.currentChannel;
    const sharer = data.to;
    const controller = socket.username;
    if (sharer === controller) return;
    const channel = channels.get(channelId);
    if (!channel || !channel.users.has(sharer)) return;

    const chScreen = screenShareStatus.get(channelId);
    const isSharing = chScreen && chScreen.get(sharer);
    if (!isSharing) return socket.emit('remote-control-denied', { sharer, reason: 'not-sharing' });

    const surface = (screenShareSurface.get(channelId) || new Map()).get(sharer) || '';
    if (surface === 'monitor' || surface === 'window') {
      return socket.emit('remote-control-denied', { sharer, reason: 'surface' });
    }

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

    const sharerSocket = findSocketByUsername(sharer, channelId);
    if (!sharerSocket) {
      return socket.emit('remote-control-denied', { sharer, reason: 'not-sharing' });
    }

    const timer = setTimeout(() => {
      const p = remoteControlPending.get(channelId);
      if (p && p.has(sharer)) {
        p.delete(sharer);
        if (p.size === 0) remoteControlPending.delete(channelId);
        const ctlSocket = findSocketByUsername(controller, channelId);
        if (ctlSocket) ctlSocket.emit('remote-control-denied', { sharer, reason: 'timeout' });
        const shSocket = findSocketByUsername(sharer, channelId);
        if (shSocket) shSocket.emit('remote-control-request-cancelled', { from: controller });
      }
    }, 20000);
    if (!remoteControlPending.has(channelId)) remoteControlPending.set(channelId, new Map());
    remoteControlPending.get(channelId).set(sharer, { controller, timer });

    sharerSocket.emit('remote-control-request', { from: controller });
  });

  socket.on('remote-control-cancel-request', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data !== 'object' || typeof data.to !== 'string') return;
    const channelId = socket.currentChannel;
    const pendings = remoteControlPending.get(channelId);
    const p = pendings && pendings.get(data.to);
    if (!p || p.controller !== socket.username) return;
    clearTimeout(p.timer);
    pendings.delete(data.to);
    if (pendings.size === 0) remoteControlPending.delete(channelId);
    const shSocket = findSocketByUsername(data.to, channelId);
    if (shSocket) shSocket.emit('remote-control-request-cancelled', { from: socket.username });
  });

  socket.on('remote-control-response', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data !== 'object' || typeof data.to !== 'string') return;
    const channelId = socket.currentChannel;
    const sharer = socket.username;
    const controller = data.to;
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
    if (!data.accepted || !stillSharing || (already && already !== controller)) {
      if (data.accepted && !stillSharing) {
        const ctlSocket = findSocketByUsername(controller, channelId);
        if (ctlSocket) ctlSocket.emit('remote-control-denied', { sharer, reason: 'not-sharing' });
      } else if (!data.accepted && p) {
        const ctlSocket = findSocketByUsername(controller, channelId);
        if (ctlSocket) ctlSocket.emit('remote-control-denied', { sharer, reason: 'declined' });
      }
      return;
    }
    if (already === controller) return;

    if (!remoteControlSessions.has(channelId)) remoteControlSessions.set(channelId, new Map());
    remoteControlSessions.get(channelId).set(sharer, controller);
    console.log(`[RC] ${controller} 开始远程控制 ${sharer} 的屏幕 (频道 ${channelId})`);
    const ctlSocket = findSocketByUsername(controller, channelId);
    if (ctlSocket) ctlSocket.emit('remote-control-started', { sharer, controller });
  });

  socket.on('remote-control-stop', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data !== 'object' || typeof data.to !== 'string') return;
    const channelId = socket.currentChannel;
    const sessions = remoteControlSessions.get(channelId);
    if (!sessions) return;
    const ctlForTo = sessions.get(data.to);
    if (ctlForTo === socket.username || data.to === socket.username) {
      endRemoteControl(channelId, data.to, 'manual');
      return;
    }
    if (sessions.has(socket.username)) {
      endRemoteControl(channelId, socket.username, 'manual');
    }
  });

  socket.on('remote-control-event', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!data || typeof data !== 'object' || typeof data.to !== 'string' || !data.ev || typeof data.ev !== 'object') return;
    if (!checkRate(socket, 'rc-event', 300)) return;
    const channelId = socket.currentChannel;
    const sessions = remoteControlSessions.get(channelId);
    if (!sessions || sessions.get(data.to) !== socket.username) return;
    const sharerSocket = findSocketByUsername(data.to, channelId);
    if (!sharerSocket) return;

    const ev = data.ev;
    const allowedTypes = ['move', 'down', 'up', 'click', 'wheel', 'keydown', 'keyup'];
    if (typeof ev.type !== 'string' || !allowedTypes.includes(ev.type)) return;
    if (typeof ev.x === 'number' && (ev.x < -0.05 || ev.x > 1.05)) return;
    if (typeof ev.y === 'number' && (ev.y < -0.05 || ev.y > 1.05)) return;
    if (typeof ev.key === 'string' && ev.key.length > 32) return;
    sharerSocket.emit('remote-control-event', Object.assign({ sharer: data.to, controller: socket.username }, ev));
  });

  // ====== 聊天消息（严格白名单字段 + 字节上限 + 隐私推送） ======
  socket.on('chat-message', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!checkRate(socket, 'chat-message', 30)) return;
    const sanitized = sanitizeChatPayload(data, socket.username);
    if (!sanitized) return;

    const channelId = socket.currentChannel;
    const msgId = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    const msg = Object.assign(sanitized, { id: msgId, reactions: {} });

    appendChannelMessage(channelId, msg);
    io.to(channelId).emit('chat-message', msg);

    try {
      const chObj = channels.get(channelId);
      sendChatPush(channelId, chObj && chObj.name ? chObj.name : channelId, socket.username, msg.message);
    } catch (_) {}
  });

  // 定时发送（补齐速率限制 + 定时数量上限 + 频道删除自动清理）
  socket.on('schedule-message', (data) => {
    if (!socket.username || !socket.currentChannel) return;
    if (!checkRate(socket, 'schedule-message', 10)) return;
    if (!data || typeof data !== 'object') return;
    if (typeof data.delayMs !== 'number' || !Number.isFinite(data.delayMs) || data.delayMs < 1000 || data.delayMs > 86400000) return;

    const sanitized = sanitizeChatPayload(data, socket.username);
    if (!sanitized) return;

    if (scheduledMessageTimers.size >= MAX_SCHEDULED_GLOBAL) return;
    let userCount = 0;
    for (const entry of scheduledMessageTimers.values()) {
      if (entry.user === socket.username) userCount++;
    }
    if (userCount >= MAX_SCHEDULED_PER_USER) return;

    const channelId = socket.currentChannel;
    const channel = channels.get(channelId);
    if (!channel) return;

    const schedId = 'sched_' + crypto.randomBytes(6).toString('hex');
    const delayMs = Math.round(data.delayMs);
    const senderName = socket.username;
    const timer = setTimeout(() => {
      scheduledMessageTimers.delete(schedId);
      if (!channels.has(channelId)) return;
      const msgId = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
      const nowTime = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const msg = Object.assign({}, sanitized, { id: msgId, time: nowTime, reactions: {} });
      appendChannelMessage(channelId, msg);
      io.to(channelId).emit('chat-message', msg);
      try {
        const chObj = channels.get(channelId);
        sendChatPush(channelId, chObj && chObj.name ? chObj.name : channelId, senderName, msg.message);
      } catch (_) {}
    }, delayMs);

    scheduledMessageTimers.set(schedId, { id: schedId, channelId, user: senderName, timer });
    socket.emit('schedule-confirmed', { at: Date.now() + delayMs, channelId });
  });

  // 消息撤回
  socket.on('delete-message', (msgId) => {
    if (!socket.currentChannel || typeof msgId !== 'string' || !msgId) return;
    const channel = channels.get(socket.currentChannel);
    const msgs = channelMessages.get(socket.currentChannel);
    if (!msgs) return;
    const idx = msgs.findIndex((m) => m.id === msgId);
    if (idx >= 0 && (msgs[idx].user === socket.username || (channel && channel.owner === socket.username))) {
      msgs.splice(idx, 1);
      saveMessages();
      io.to(socket.currentChannel).emit('message-deleted', msgId);
    }
  });

  // 输入中指示器
  socket.on('typing-status', (data) => {
    if (!socket.currentChannel || !socket.username || !data || typeof data !== 'object') return;
    const channelId = socket.currentChannel;
    if (!typingUsers.has(channelId)) typingUsers.set(channelId, new Map());
    const map = typingUsers.get(channelId);
    if (data.typing) {
      if (map.has(socket.username)) clearTimeout(map.get(socket.username));
      const uname = socket.username;
      const timer = setTimeout(() => {
        map.delete(uname);
        socket.to(channelId).emit('typing-users', Array.from(map.keys()));
        if (map.size === 0) typingUsers.delete(channelId);
      }, 3000);
      map.set(uname, timer);
    } else {
      if (map.has(socket.username)) clearTimeout(map.get(socket.username));
      map.delete(socket.username);
      if (map.size === 0) typingUsers.delete(channelId);
    }
    socket.to(channelId).emit('typing-users', Array.from(map.keys()));
  });

  // 表情回复（防原型污染 + 长度校验 + 单消息表情上限 + 速率限制）
  socket.on('add-reaction', (data) => {
    if (!socket.currentChannel || !socket.username) return;
    if (!checkRate(socket, 'add-reaction', 60)) return;
    if (!data || typeof data !== 'object') return;
    const { msgId, emoji } = data;
    if (typeof msgId !== 'string' || !msgId) return;
    if (typeof emoji !== 'string' || emoji.length === 0 || emoji.length > 16) return;
    if (FORBIDDEN_KEYS.has(emoji)) return;

    const msgs = channelMessages.get(socket.currentChannel);
    if (!msgs) return;
    const msg = msgs.find((m) => m.id === msgId);
    if (!msg) return;
    if (!msg.reactions || typeof msg.reactions !== 'object') msg.reactions = {};

    const hasEmoji = Object.prototype.hasOwnProperty.call(msg.reactions, emoji);
    if (!hasEmoji) {
      if (Object.keys(msg.reactions).length >= MAX_REACTIONS_PER_MESSAGE) return;
      msg.reactions[emoji] = [];
    }
    const users = msg.reactions[emoji];
    const userIdx = users.indexOf(socket.username);
    if (userIdx >= 0) {
      users.splice(userIdx, 1);
      if (users.length === 0) delete msg.reactions[emoji];
    } else {
      users.push(socket.username);
    }
    saveMessages();
    io.to(socket.currentChannel).emit('reaction-updated', { msgId, reactions: msg.reactions });
  });

  socket.on('leave-channel', () => {
    handleLeave(socket);
  });

  socket.on('rename-channel', (channelId, newName) => {
    if (!socket.username || typeof channelId !== 'string') return;
    if (!checkRate(socket, 'rename-channel', 10)) {
      socket.emit('rename-channel-error', '操作过于频繁，请稍后再试');
      return;
    }
    const channel = channels.get(channelId);
    if (!channel) {
      socket.emit('rename-channel-error', '频道不存在');
      return;
    }
    // 房主或当前在频道内的成员均可重命名；频道外非房主拒绝并返回明确提示
    const isOwner = channel.owner === socket.username;
    const isMember = Boolean(channel.users && channel.users.has(socket.username));
    if (!isOwner && !isMember) {
      socket.emit('rename-channel-error', '仅频道房主或频道内成员可重命名');
      return;
    }
    if (!newName || typeof newName !== 'string') {
      socket.emit('rename-channel-error', '请输入新频道名称');
      return;
    }
    const trimmedNewName = newName.trim();
    if (trimmedNewName.length === 0) {
      socket.emit('rename-channel-error', '请输入新频道名称');
      return;
    }
    if (trimmedNewName.length > 30) {
      socket.emit('rename-channel-error', '频道名称不能超过 30 个字符');
      return;
    }
    channel.name = trimmedNewName;
    saveChannels();
    io.emit('channel-updated', serializeChannel(channelId));
    socket.emit('rename-channel-ok', { channelId, name: trimmedNewName });
  });

  socket.on('delete-channel', (channelId) => {
    if (!socket.username || typeof channelId !== 'string') return;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;
    deleteChannel(channelId, channel);
  });

  socket.on('cancel-channel-delete', (channelId) => {
    if (!socket.username || typeof channelId !== 'string') return;
    const channel = channels.get(channelId);
    if (!channel || channel.owner !== socket.username) return;
    if (cancelChannelAutoDelete(channelId, true)) {
      console.log(`用户 ${socket.username} 取消频道 ${channel.name} (${channelId}) 的自动删除`);
      io.emit('channel-updated', serializeChannel(channelId));
    }
  });

  socket.on('disconnect', () => {
    if (socket.username) {
      const sockets = userSockets.get(socket.username);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          userSockets.delete(socket.username);
          activeUsernames.delete(socket.username);
          socket.broadcast.emit('user-offline', { name: socket.username });
          userIps.delete(socket.username);
          cancelPendingCallsForUser(socket.username, 'offline', `${socket.username} 已离线`);
        }
      }
    }
    const prefix = socket.id + ':';
    for (const [key] of rateLimitMap) {
      if (key.startsWith(prefix)) rateLimitMap.delete(key);
    }
    handleLeave(socket);
  });

  socket.on('error', (err) => {
    console.error('Socket 错误 [' + (socket.username || socket.id) + ']:', err.message);
  });
});

io.engine.on('connection_error', (err) => {
  console.error('连接错误:', err.code, err.message, err.context);
});

// ====== 频道删除 / 远控结束 / 离开频道 ======
function deleteChannel(channelId, channel) {
  console.log(`频道 ${channel.name} (${channelId}) 被删除`);
  io.to(channelId).emit('channel-removed', { reason: 'deleted' });

  // 强制清理该频道内所有 socket 状态
  for (const [, s] of io.sockets.sockets) {
    if (s.currentChannel === channelId) {
      s.leave(channelId);
      s.currentChannel = null;
    }
  }

  cancelPendingCallsForChannel(channelId, 'cancelled', `频道「${channel.name}」已被删除`);
  cancelChannelAutoDelete(channelId, false);

  // 清理该频道的所有定时消息定时器
  for (const [schedId, entry] of scheduledMessageTimers) {
    if (entry.channelId === channelId) {
      clearTimeout(entry.timer);
      scheduledMessageTimers.delete(schedId);
    }
  }

  // 结束所有远程控制会话与待处理请求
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

  // 清理输入中定时器（修复原直接 delete 导致的定时器泄漏）
  const delTypings = typingUsers.get(channelId);
  if (delTypings) {
    for (const [, t] of delTypings) clearTimeout(t);
  }
  typingUsers.delete(channelId);

  channels.delete(channelId);
  channelKnownMembers.delete(channelId);
  joinTimers.delete(channelId);
  screenShareStatus.delete(channelId);
  screenShareSurface.delete(channelId);
  screenShareOrientation.delete(channelId);
  mutedUsers.delete(channelId);
  channelMessages.delete(channelId);

  saveChannels();
  saveMessages();
  io.emit('channel-deleted', channelId);
}

function endRemoteControl(channelId, sharer, reason) {
  const sessions = remoteControlSessions.get(channelId);
  if (!sessions || !sessions.has(sharer)) return;
  const controller = sessions.get(sharer);
  sessions.delete(sharer);
  if (sessions.size === 0) remoteControlSessions.delete(channelId);

  const pendings = remoteControlPending.get(channelId);
  if (pendings && pendings.has(sharer)) {
    clearTimeout(pendings.get(sharer).timer);
    pendings.delete(sharer);
    if (pendings.size === 0) remoteControlPending.delete(channelId);
  }

  const payload = { sharer, controller, reason };
  const sharerSocket = findSocketByUsername(sharer, channelId);
  if (sharerSocket) sharerSocket.emit('remote-control-ended', payload);
  const controllerSocket = findSocketByUsername(controller, channelId);
  if (controllerSocket) controllerSocket.emit('remote-control-ended', payload);
  console.log(`[RC] ${controller} 对 ${sharer} 的控制已结束 (${reason})`);
}

function handleLeave(socket) {
  if (socket._leaving) return;
  socket._leaving = true;
  if (socket.currentChannel && socket.userId) {
    const channelId = socket.currentChannel;
    const userId = socket.userId;
    const channel = channels.get(channelId);

    cancelPendingCallsForUser(userId, 'cancelled', `${userId} 已离开频道，邀请已取消`, { onlyPullFromChannelId: channelId });

    if (channel) {
      // 检查是否有同一用户的其他标签页 socket 仍在频道中
      let hasOtherSocket = false;
      const userSids = userSockets.get(userId);
      if (userSids) {
        for (const sid of userSids) {
          if (sid === socket.id) continue;
          const s = io.sockets.sockets.get(sid);
          if (s && s.currentChannel === channelId) {
            hasOtherSocket = true;
            break;
          }
        }
      }

      if (hasOtherSocket) {
        console.log(`用户 ${userId} 离开频道 ${channel.name} (${channelId})，但其他标签页仍在`);
        socket.leave(channelId);
        socket.currentChannel = null;
        return;
      }

      // 累计人时
      const timers = joinTimers.get(channelId);
      if (timers && timers.has(userId)) {
        const joinTime = timers.get(userId);
        const duration = (Date.now() - joinTime) / 1000;
        channel.personTime = (channel.personTime || 0) + duration;
        timers.delete(userId);
        if (timers.size === 0) joinTimers.delete(channelId);
        saveChannels();
      }

      console.log(`用户 ${userId} 离开频道 ${channel.name} (${channelId})`);
      socket.leave(channelId);
      socket.to(channelId).emit('user-disconnected', userId);
      socket.to(channelId).emit('user-left-notification', { user: userId, channel: channel.name });

      channel.users.delete(userId);
      clearUserChannelEphemeralState(channelId, userId, 'leave');

      if (channel.users.size === 0) {
        scheduleChannelAutoDelete(channelId, channel, `频道空闲 (累计人时: ${Math.round(channel.personTime || 0)}s)`);
      }
      io.emit('channel-updated', serializeChannel(channelId));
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

const PORT = Number(process.env.MR_PORT) || config.port || 6800;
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

// 优雅退出：收到 SIGTERM/SIGINT 时强制同步落盘防抖数据并关闭服务
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] 收到 ${signal}，正在刷盘并关闭服务...`);
  flushPersistenceSync();
  clearInterval(cleanupInterval);
  try { io.close(); } catch (_) {}
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  const localIP = getLocalIP();
  console.log('========================================');
  console.log(`语音频道服务器已启动！(v${pkg.version || '3.8.2'})`);
  console.log(`本地访问: https://localhost:${PORT}`);
  console.log(`局域网访问: https://${localIP}:${PORT}`);
  console.log(`外网访问: https://${DOMAIN}:${PORT}`);
  console.log(`持久化频道: ${channels.size} 个`);
  console.log('========================================');
});

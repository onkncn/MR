# meeting-room 软件需求说明书（SRS）

- **版本**：对应产品版本 `v2.68`
- **日期**：2026-11-10
- **作者**：LinuxHermes
- **依据**：源码 `meeting-room/`（index.html 623 行 / style.css 4500 行 / app.js 6724 行 / server.js 1231 行，逐文件实测）
- **状态**：评审稿

---

## 1. 引言

### 1.1 目的

本文档说明 meeting-room（网页版语音/文字频道房）的**全部功能需求**与**实现原理**，作为后续迭代、验收与协作的唯一事实来源。所有描述均从源码实测得出，未实现的能力一律不写入。

### 1.2 范围

单体 Web 应用，四份交付文件：

| 文件 | 作用 | 规模 |
|---|---|---|
| `public/index.html` | 页面结构、127 个 `id`、模块化注释 | 37364 B / 623 行 |
| `public/style.css` | 全部样式与响应式规则 | 96124 B / 4500 行 |
| `public/app.js` | 客户端全部逻辑（201 个顶层函数） | 271078 B / 6724 行 |
| `server.js` | Express + Socket.IO + 持久化 | 46932 B / 1231 行 |

### 1.3 术语

- **频道（Channel）**：房间内的子房间，语音与聊天以频道为单位。
- **Duo**：iPhone Duo 折叠机型，外屏 466×678、内屏 669×951（宽高比≈正方）。
- **mesh**：点对点多方 WebRTC，每个参与者与其他所有人各建一条 `RTCPeerConnection`，服务端只做信令转发。
- **bottom sheet**：移动端从底部抽起、可拖拽高度的面板形态。
- **App 标签**：代码中 `Mxx / Sx / N1 / W2` 等为功能迭代标签，本文按模块归类引用。

---

## 2. 任务概述

### 2.1 产品定位

自建部署的网页语音房间：**以频道为单位的实时语音 + 文字聊天 + 屏幕共享 + 远程控制**，交互向飞书看齐，移动端（iOS Safari / 主屏幕 App、安卓 WebView）优先，桌面浏览器兼容。

### 2.2 用户角色

| 角色 | 权限 |
|---|---|
| 未登录访客 | 输入昵称登录、查看频道列表、被邀请自动入房 |
| 频道成员 | 语音、聊天、共享、查看成员 |
| 房主（`owner`） | 频道改名/删除、踢人、禁言/解禁、取消自动删除 |
| 管理密钥持有者 | `POST /api/nuke` 清空全部频道/消息/连接 |
| 被限制者 | 禁言者不可发消息；被踢者收到 `kicked` 后离开频道 |

### 2.3 运行环境

- 服务端：Node.js + Express + Socket.IO，HTTPS（`config.json` 指定 key/cert），数据落 `data/*.json`。
- 客户端：Chrome/Safari 桌面、iOS Safari 与主屏幕 App（`viewport-fit=cover`）、安卓 WebView。
- 网络：局域网 `192.168.8.20:6789` / 域名 `onkn.cn:6789` 同一份文件；媒体流量不经过服务器（P2P）。

### 2.4 约束

1. 无数据库：频道/消息用 JSON 文件，改后 2 秒防抖落盘。
2. TURN 未部署（标签 W2 占位），跨严格 NAT 可能连不通，仅依赖 `config.iceServers`。
3. 静态资源 `Cache-Control: no-store` + `etag/lastModified` 关闭 → **版本穿透只能靠 `?v=` 参数换 URL**。
4. 屏幕共享、远程控制依赖浏览器原生 API，不支持的环境降级隐藏。

---

## 3. 总体设计

### 3.1 架构

```
浏览器客户端 app.js
 ├─ 文字/状态信令 ── Socket.IO（长连接）── server.js
 │                                      ├─ 内存态：channels / users / tokens / timers …
 │                                      └─ 落盘态：data/channels.json、data/messages.json
 ├─ 语音/屏幕视频 ── WebRTC P2P（mesh）─── 其他浏览器
 │       信令(offer/answer/ice-candidate) 仍走 Socket.IO 转发
 └─ HTTP ── GET /api/config、POST /api/nuke、静态 public/
```

### 3.2 关键技术选型

- **传输**：Socket.IO（`new Server(httpServer)`，客户端 `const socket = io()`）—— 自带断线重连、房间广播（`io.to(channelId).emit`）。
- **媒体**：`RTCPeerConnection` 全网 mesh；`replaceTrack` 做"开/关麦、降噪开关、屏幕轨"热切换，不重建连接。
- **音频处理**：`getUserMedia({audio:{echoCancellation:true, noiseSuppression:denoiseEnabled, autoGainControl:true}})`；说话检测用 `AnalyserNode.getByteTimeDomainData` 计算 RMS。
- **状态持久化**：客户端 `localStorage['mr_state']`（最近昵称、麦克风开关等）；服务端 JSON 文件。

### 3.3 数据流（三条主链路）

1. **文字聊天**：输入 →（前端校验/压缩图片）→ `socket.emit('chat-message')` → 服务端限速与长度校验、生成 `msgId`、补 `user/reactions` → 落内存 + 防抖存盘 → `io.to(channel).emit('chat-history'|'chat-message')` → 各端渲染。
2. **语音**：进频道 → 对每个远端 `createPeerConnection` → 经 Socket.IO 交换 offer/answer/candidate → P2P 音轨直达；说话状态与开关麦状态经 `speaking-status`/`audio-status` 广播用于 UI。
3. **屏幕共享 + 远程控制**：`getDisplayMedia` 取流 → `screen-share-status`（含 surface 类型）广播 → 远端订阅观看；远程控制是独立状态机（请求/应答/事件流/停止）。

---

## 4. 功能需求

> 每条给出：需求描述、交互要点、**实现原理**（含事件与代码锚点）。

### FR-01 登录与在线状态

- **描述**：输入昵称登录；重名拒绝；在线列表实时同步；断线/重连恢复身份。
- **原理**：`socket.emit('login', username)`；服务端查重后 `socket.username` 落 socket，重名回 `login-error`（"该用户名已在线"）。`user-online/user-offline` 广播、`online-users` 单发全量；`disconnect` 与 `reconnect` 分别清理/恢复；记录 `userIps`（`x-forwarded-for` 优先）。
- **多标签安全**：离线判断按"同名用户在同频道是否还有其他 socket"处理，避免关一个标签就掉线。

### FR-02 频道管理（创建/改名/删除/自动删除）

- **描述**：创建频道（名称 1~30 字、可设密码、记录房主）；改名；删除；**空频道进入删除倒计时**，房主可取消。
- **原理**：
  - 创建：`create-channel`，限速 **5 次/分钟**；`generateRoomId()` 生成 id；模型 `{id,name,users:Set,password,owner,createdAt,personTime}`；`saveChannels()` 落盘。
  - 自动删除：`deleteTimers`（`channelId → timeout`），期间 `channel-list` 带 `pendingDelete:true`，前端 M40 每秒倒计时，房主可 `cancel-channel-delete`；有人加入即清除计时。
  - **重启恢复**：启动时对"当前为空且带删除计时的频道"重建定时器（代码注释：服务器重启后 deleteTimers 会丢失）。
  - 广播：`channel-created / channel-updated / channel-deleted / channel-delete-cancelled / channel-removed`。

### FR-03 频道加入（密码 / 邀请）

- **描述**：有密码频道需校验；邀请链接可免密自动加入。
- **原理**：`join-channel {channelId, password}` → `verifyPassword()` 校验 → 失败 `join-error`；成功 `socket.join(channelId)`、`currentChannel` 落 socket、`joinTimers` 记加入时刻、回 `room-users` + `chat-history`。邀请直达走 `join-by-invite`（见 FR-13）。

### FR-04 文字聊天（文本/图片/视频）

- **描述**：频道内文本、图片、视频消息；历史拉取；Enter 发送 / Shift+Enter 换行（M43）。
- **原理**：
  - 服务端安全流水线（`chat-message`）：**限速 30 次/分钟**（S4）→ 文本 **≤5000 字符**（S6）→ 过滤控制字符（保留换行）→ 图片/视频**必须 `data:` URL** 且 ≤上限（S1）→ 生成 `msgId = Date.now().toString(36) + 随机5位`（M41，供撤回匹配）→ 补 `user`、`reactions:{}` → 存内存并防抖落盘（2 秒）→ 广播。
  - 前端：`FileReader.readAsDataURL`；图片经 `canvas.toDataURL('image/jpeg', quality)` 压缩；`URL.createObjectURL` 预览。

### FR-05 消息撤回/删除

- **描述**：按 `msgId` 删除，频道内广播移除。
- **原理**：`delete-message(msgId)` → 服务端在频道消息表删除 → `io.to(channel).emit('message-deleted', msgId)` → 前端按 id 移除节点。

### FR-06 表情回应（Reactions）

- **描述**：对消息点选 emoji，聚合展示。
- **原理**：`add-reaction {msgId, emoji}` → 服务端改 `msg.reactions` → `reaction-updated {msgId, reactions}` 广播。

### FR-07 定时消息

- **描述**：输入延迟毫秒数，到点后以本人名义发出。
- **原理**：前端 `schedule-message {message, delayMs…}` → 服务端 `setTimeout` 到点执行"按该用户身份写入并广播"，并回 `schedule-confirmed {at: Date.now()+delayMs, channelId}` 显示倒计时（M43）。

### FR-08 输入状态（正在输入）

- **描述**：他人输入时显示提示，超时自动消失。
- **原理**：`typing-status` → 服务端 `typingUsers (userId → timeout)`，每次刷新定时清理；断开/离开时清除。

### FR-09 @提及与通知（M71）

- **描述**：@某人 → 对方收到**非阻塞 toast**；页面未聚焦时额外给**浏览器通知**与**标签页标题提醒**；移动端聊天按钮上出**未读角标**。
- **原理**：`isMentioningMe()` 精确匹配 `@用户名` + 词边界；`showMentionToast` 不打断操作；`Notification` 权限在用户手势（点工具栏 @ 按钮）中请求；未读计数 `bumpMentionBadge/clearMentionBadge`。

### FR-10 输入工具栏（M43/M45）

- **描述**：仿飞书输入框：表情面板、@ 面板、文字格式面板、图片、清空、**定时**、展开/收起；顺序对齐飞书（表情→@→图片→格式→清空→定时→展开）。
- **原理**：`buildEmojiPanel/buildAtPanel/buildFormatPanel` 动态生成；`insertAtCursor` 插入；`autoResizeChatInput` 自适应高度；`scheduleChatSend` 管理定时发送。

### FR-11 语音通话（核心）

- **描述**：进频道自动连通多方语音；开关麦；旁观者听到的是实时流；显示谁在说话。
- **原理**：
  - **mesh 组网**：`peerConnections: Map<peerId, RTCPeerConnection>`；对每个远端 `createPeerConnection(peerId)`，经 Socket.IO 交换 `offer/answer/ice-candidate`；ICE 配置来自 `fetch('/api/config') → {iceServers}`（W2：TURN 占位）。
  - **热切换**：开/关麦、降噪开关、共享轨切换都用 `sender.replaceTrack(newTrack)`（13 处），连接不重建；离开频道 `pc.close()` + 清 Map。
  - **说话检测（M39）**：`speakingAnalyser`（AnalyserNode）取时域数据算 **RMS**，阈值 `SPEAKING_RMS_THRESHOLD = 0.018`（归一化）→ `speaking-status` 上行、服务端广播"谁在说话"、前端高亮；关麦/离开即停检测。
  - **iOS 特例**：移动端走原生音轨（跳过 Web Audio 轨），分析器挂额外 `MediaStreamSource`。
  - **状态广播**：`audio-status {user, enabled}` 同步静音图标；`speaking-status {speaking:false}` 离开时清理。

### FR-12 屏幕共享

- **描述**：选择浏览器/窗口/显示器共享；他人可观看；共享者状态显示在"共享头像条"。
- **原理**：`getDisplayMedia`（约束含 video）→ 本地流替换/新增视频轨（`replaceTrack`）→ `screen-share-status {user, sharing, surface}`，服务端维护 `screenShareStatus`/`screenShareSurface` 两个 Map 并广播；停止时清理。UI：`screenShareContainer/screenShareVideo/screenShareBar`，`minimizeScreenShare/restoreScreenShare`、全屏自动隐藏 UI（含 `showPlayOverlay` 兜底）。

### FR-13 邀请链接

- **描述**：房内生成邀请链接；带 `?invite=TOKEN` 打开时，登录后**验证并自动加入**对应频道。
- **原理**：`create-invite {channelId, maxUses, expiresIn}` → `crypto.randomBytes(8)` 生成 token → `inviteTokens: Map<token,{channelId,createdAt,maxUses,uses}>` → 回 `invite-created`；前端 `buildInviteUrl` 拼接展示；**10 分钟定时清扫过期 token**；`join-by-invite` 校验通过 → 自动加入并回 `invite-valid {channelId, channelName, hasPassword}`，次数用尽即失效。

### FR-14 房主权限：踢人 / 禁言

- **描述**：房主踢出成员、禁言/解禁。
- **原理**：`kick-user {channelId, targetUser}` → 定位目标 socket → 通知 `kicked` 并置 `currentChannel=null`；`mute-user/unmute-user` 维护 `mutedUsers (channelId → Set)` 并广播 `user-muted`；服务端对禁言者消息直接丢弃。

### FR-15 远程控制（屏幕共享的延伸）

- **描述**：观看者向共享者申请控制，同意后远程鼠标键盘事件回传共享者执行。
- **原理**：**5 事件状态机**（服务端收/发对称）：
  `remote-control-request → response(accept/deny) → started → event → ended/stop`，另有 `cancel-request`（撤回）与 `denied`（共享已停止等拒绝原因）。
  服务端在频道内定向转发（按 `currentChannel` 匹配双方 socket），共享者/控制者状态在 `rcSessions` 维护；断开或共享结束自动收尾。

### FR-16 语音频道控制条（底部胶囊）

- **描述**：麦克风、扬声器/音量、投屏、聊天、更多菜单；全屏/静止时自动隐藏，触摸唤出。
- **原理**：`.main-controls` fixed 底部胶囊（毛玻璃 `blur(14px)`）；**M25 触摸坐标命中检测**（点在哪个按钮上就触发哪个）、**M26 阻止合成 click** 防误触；`showControls/hideControls + resetHideTimer` 自动隐藏；`setupVolumeSlider` 自定义音量滑块（指针事件三段式 onStart/onMove/onEnd）；更多菜单 M29（点外部关闭、旋转强制关闭）、M31（右缘对齐控制栏）、M32（按内容高度自适应/滚动）。

### FR-17 侧边栏（频道列表）

- **描述**：左侧频道栏 + 遮罩；移动端抽屉滑出；可拖拽调宽。
- **原理**：`.sidebar-left`（`transform: translateX`）+ `.sidebar-overlay`；`initSidebar/toggleSidebar/closeSidebar` 按 `innerWidth<=768` 或"横屏抽屉模式（≤1024 且 landscape）"决定初始开合；`sidebarResizeHandle` 拖宽（min/max 160~400）；M33 汉堡按钮避开 iPhone 圆角；打开时控制栏保持显示（M21）。

### FR-18 聊天面板形态（桌面/移动双形态）

- **描述**：桌面右侧栏（可拖宽、最小 80）；移动端 bottom sheet（可拉高度、全屏页）。
- **原理**：`chatResizeHandle/chatSheetHandle`；`initPanelSwipeResize` 绑定滑动，抽屉模式下允许拉宽但限制最小宽（M37/M38，旋转后重判）；`expandMobileChat/collapseMobileChat` 展开收起；`chatSheetHint` 上滑提示；竖屏全屏聊天页 M44（返回箭头、成员入口、成员面板 `mobileMembersSheet`）。

### FR-19 iOS 键盘避让（M44→M70 共 20+ 次迭代）

- **描述**：移动端输入时输入栏不得被键盘遮挡，收起后布局完整复原。
- **原理（最终形态）**：
  1. 监听 `visualViewport` 的 resize/scroll；
  2. 面板高度 = 可视视口（M48），`top` 跟随 `vv.offsetTop`（M70）；
  3. `offsetTop` 补偿 + `requestAnimationFrame` 持续补偿循环消除事件间隙（M66/M70）；
  4. 键盘弹出时：强制面板全屏（M50/M53）、隐藏主内容区与控制栏避免透出（M58/M70）、锁页面滚动（M54 `html overflow` + 滚动复位）、跳过布局重算（M55）；
  5. 收起时：延迟重同步（M52/M62）、延迟恢复主内容区防跳变（M59/M60）、清理残留内联高度（M47/M50）、关面板同时收键盘（M50）；
  6. 聚焦即强制展开面板（M56）并把聊天记录滚到底（M69）。
  - 兼容层：竖屏判定用**宽高比**而非 orientation（M47，防安卓 WebView 误报）。

### FR-20 横屏与特殊机型适配

- **描述**：横屏布局、灵动岛、安全区、iPhone Duo。
- **原理**：
  - 横屏：`.channel-header` 变 fixed + 毛玻璃 `blur(12px)`，频道名上滑隐藏，控制栏右侧抽屉（`updateLandscapePanels`）。
  - 安全区：M46 底部用 `padding-bottom` 承接 `env(safe-area-inset-bottom)`；M33/M36 灵动岛与圆角规避。
  - **iPhone Duo（v2.68 新增块）**：`@media (max-width:700px) and (min-aspect-ratio:6/10) and (orientation:portrait)` —— 判据用**宽高比**（Duo 0.687/0.704 vs iPhone 0.46~0.56），不依赖具体宽度；块内：12px 同色顶条（抑制 iOS26+ 滚动边缘毛玻璃：`>10px 不透明 fixed 盒` 是系统抑制条件）、容器让出 12px、标题行 `max(env(safe-area-inset-top),44px)` + `padding-left:60`、汉堡 `top:12`；标题行保持 `position:static / z:auto`（与内容同层，靠上下叠放取代 z-index 叠层）。
  - 版本角标 M30：右下 `v2.68`（纯版本，无诊断后缀）。

### FR-21 频道名拖拽隐藏 / 全屏自动隐藏

- **描述**：频道名可拖拽隐藏；全屏观看共享时 UI 自动隐藏、触摸恢复。
- **原理**：对应 `===== 频道名拖拽隐藏 =====`、`===== 全屏模式自动隐藏 UI =====` 段：`showUI/hideUI/resetHideTimer` + `screen.orientation` 监听；`minimizeScreenShare/restoreScreenShare`。

### FR-22 管理：清空（nuke）

- **描述**：部署前一键清空全部频道/消息/连接，回首页。
- **原理**：`POST /api/nuke {secret}` → 与 `config.nukeSecret`（默认兜底 `mr-nuke-default`）比对，失败 `403` 并告警日志 → 清空内存与 `data/*.json`（`writeFileSync("{}")`）→ 广播 `nuked {reason}`，前端收到即回大厅。

### FR-23 运行配置下发

- **描述**：客户端获取 ICE 服务器配置。
- **原理**：`GET /api/config → {iceServers: config.iceServers}`，客户端 `fetch('/api/config')` 后用于 `RTCPeerConnection` 构造（唯一一处 fetch `/api/`）。

---

## 5. 非功能需求

### 5.1 安全（代码中的 S1~S6 标签）

| 编号 | 要求 | 实现 |
|---|---|---|
| S1 | 富媒体仅接受内嵌数据 | 图片/视频必须 `data:` URL 且有长度上限 |
| S2 | 身份可信 | 服务端以 `socket.username` 覆盖 `from`，不信任客户端字段 |
| S3 | 频道密码不明文存储 | `crypto.scryptSync(plain, salt16, 64)`，`salt:hash` 存储；校验用 `timingSafeEqual`；兼容历史明文（无冒号直接比对） |
| S4 | 防滥用限速 | `checkRate`：聊天 30 次/分、创建频道 5 次/分；`rateLimitMap` 每 5 分钟清扫 |
| S5 | 输入长度/字符约束 | 名称 1~30 字；文本 ≤5000 字；控制字符过滤（保留换行） |
| S6 | 传输与脚本约束 | HTTPS；CSP：`default-src 'self'`（脚本允许 inline + cdnjs + unsafe-eval）；管理接口 `nukeSecret` |

### 5.2 性能与可靠性

- 媒体 P2P（mesh），服务器不承担音视频转发。
- 消息与频道**防抖 2 秒**落盘，避免高频写盘。
- 断线：Socket.IO 自动重连 + `reconnect` 事件恢复频道态；多标签页在线判定不误掉线。
- 服务重启：空频道删除计时器恢复；邀请 token 与限速表为内存态（重启即失效，属预期）。
- 静态资源 `no-store` + `?v=` 换 URL，保证版本一致性（页面内不比较版本号大小）。

### 5.3 兼容性

- iOS Safari / 主屏幕 App：键盘避让（FR-19）、安全区（M46）、iOS 跳过 Web Audio 的音轨策略（FR-11）。
- 安卓 WebView：竖屏判定用宽高比（M47）、旋转时重判抽屉模式（M37）。
- 桌面 Chrome/Safari：右侧栏与横屏抽屉双形态。
- iPhone Duo 内/外屏、iPhone 全系（细长比）、iPad（≤700 宽仍按比例排除）互不误伤（判据矩阵实测 12 档）。

### 5.4 可维护性与可测性

- 源码采用 `Mxx / Sx / N1 / W2` 标签 + 分段横幅，功能与代码可追溯。
- 版本角标用于真机辨版本；部署方式为**静态文件覆盖 + 按 PID 重启**，无构建步骤。

---

## 6. 外部接口

### 6.1 HTTP

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/`、`/style.css`、`/app.js` 等 | 静态文件；`no-store`、`etag/lastModified=false`、附 CSP |
| GET | `/api/config` | 返回 `{iceServers}` |
| POST | `/api/nuke` | body `{secret}`，校验失败 403；成功清空数据并广播 |

### 6.2 Socket.IO — 服务端接收（31 个）

`login, create-channel, join-channel, join-by-invite, leave-channel, rename-channel, delete-channel, cancel-channel-delete, create-invite, kick-user, mute-user, unmute-user, chat-message, schedule-message, delete-message, add-reaction, typing-status, speaking-status, audio-status, screen-share-status, offer, answer, ice-candidate, remote-control-request, remote-control-cancel-request, remote-control-response, remote-control-event, remote-control-stop, reconnect, disconnect, error`

### 6.3 Socket.IO — 服务端广播/单发（22 个）

`online-users, user-online, user-offline, channel-list, channel-created, channel-updated, channel-deleted, channel-delete-cancelled, channel-removed, join-error, login-error, room-users, chat-history, chat-message, message-deleted, reaction-updated, schedule-confirmed, invite-created, invite-valid, user-muted, nuked, remote-control-denied`

### 6.4 Socket.IO — 客户端接收（34 个）

在 6.3 基础上另有：`connect, user-connected, user-disconnected, kicked, invite-created, invite-valid, remote-control-request, remote-control-request-cancelled, remote-control-started, remote-control-ended, remote-control-event, screen-share-status, speaking-status, audio-status, offer, answer, ice-candidate, channel-list, online-users, chat-history` 等（与 6.2/6.3 名称一一对应，方向相反）。

### 6.5 客户端发送（23 个）

与 6.2 收集清单一致（`login/…/remote-control-event`），另含 `cancel-channel-delete` 等。

> 约定：所有事件载荷为 JSON 对象；服务端统一用 `socket.username` 注入发送者身份；房间级广播用 `io.to(channelId)`，全局广播用 `io.emit` / `socket.broadcast.emit`。

---

## 7. 数据模型

### 7.1 `data/channels.json`

```json
{ "<channelId>": {
    "name": "频道名", "password": "salt:hash 或 null",
    "owner": "创建者昵称", "createdAt": 1730000000000, "personTime": 0
} }
```

内存态另含 `users: Set<username>`（不落盘）。

### 7.2 `data/messages.json`

```json
{ "<channelId>": [ {
    "id": "<base36 时间 + 随机5>", "user": "昵称", "from": "昵称",
    "message": "文本 或 data:URL", "type": "text|image|video",
    "time": 1730000000000, "reactions": { "👍": ["a","b"] }
} ] }
```

### 7.3 服务端内存结构（9 个 Map）

| 名称 | 作用 |
|---|---|
| `channels` | 频道对象（含在线 Set） |
| `inviteTokens` | token → `{channelId, createdAt, maxUses, uses}`（10 分钟清扫） |
| `mutedUsers` | channelId → 禁言 Set |
| `deleteTimers` | channelId → 自动删除定时器（= `pendingDelete`） |
| `joinTimers` | channelId → userId → 加入时刻 |
| `typingUsers` | userId → 输入中超时句柄 |
| `screenShareStatus` / `screenShareSurface` | 频道内共享者状态与共享来源类型 |
| `rateLimitMap` | 限速桶（5 分钟清扫） |
| `userIps` / `rcSessions` | 登记 IP、远程控制会话 |

### 7.4 `config.json`

`port, host, domain, ssl{key,cert}, iceServers[], cors, nukeSecret`

### 7.5 客户端 `localStorage['mr_state']`

昵称等最近状态、`audioEnabled` 麦克风开关记忆。

---

## 8. 实现原理专题

### 8.1 WebRTC 信令时序（语音/共享共用）

```
A 进频道 → 服务端 room-users 通知 A/B 双方
A: createPeerConnection(B) → createOffer → emit('offer',{to:B,sdp})
B: 收 offer → setRemoteDescription → createAnswer → emit('answer',{to:A,sdp})
双方: emit('ice-candidate') ↔ onicecandidate 持续交换 → P2P 连通
媒体热切换: replaceTrack（开关麦/降噪/屏幕轨，不重建 PC）
```

### 8.2 说话检测

`getUserMedia` 音轨 → `AudioContext` + `AnalyserNode` → `getByteTimeDomainData(buf)` → `rms = sqrt(Σ(buf²)/len)` → `rms > 0.018` 判说话 → `speaking-status` 上行 → 服务端广播 → 对端高亮；移动端为 iOS 跳过 Web Audio 的原生音轨方案，分析器另行挂载。

### 8.3 屏幕共享与远程控制

共享者：`getDisplayMedia` → 状态三元（user/sharing/surface）→ 服务端两张 Map + 广播 → 观看端订阅。
远程控制：五事件状态机 + 服务端按 `currentChannel` 定向转发；共享结束/断开自动 `ended` 收尾；拒绝含 `not-sharing` 等原因。

### 8.4 移动端键盘避让的最终解法

核心是**把 fixed 面板锚定到 `visualViewport`**：`top = vv.offsetTop`、高度 = `vv.height`，用 rAF 循环补偿事件间隙，弹出期间隐藏主内容与控制栏、锁滚动，收起后延迟复位（详见 FR-19）。

### 8.5 版本与缓存策略

静态资源 `no-store` ⇒ 浏览器不会复用；版本用 **URL 参数**（`style.css?v=2.68`）而非页内比大小（页内无版本比较/自刷新逻辑，已实测确认）。同一部署对外提供 `192.168.8.20:6789` 与 `onkn.cn:6789`（同一 node 进程、同一文件）。

### 8.6 iPhone Duo 适配判据

用 `min-aspect-ratio: 6/10` 区分"Duo 类方屏"与"iPhone 细长屏"，规避宽度判据在外屏宽度未知时失效（判据矩阵 12 档实测：Duo 三态+假设窄档命中，iPhone/iPad/横屏全不命中）。

---

## 9. 验收标准（关键场景）

1. **登录**：同名登录被拒并提示；刷新/重连后身份与频道态恢复；在线列表一致。
2. **频道**：创建（含密码）→ 他人输密码加入；改名全员同步；空频道倒计时可被房主取消，重启服务后计时仍生效。
3. **聊天**：文本/图片收发、历史拉取、撤回、表情回应、定时消息到点发出；>5000 字与非 `data:` 图片被服务端拒绝。
4. **@通知**：被 @ 者收到 toast；页面失焦时出系统通知；未读角标清零正确。
5. **语音**：≥3 方互听；开关麦即时生效且对端图标同步；说话高亮阈值 0.018 生效；降噪开关热切换不掉线。
6. **共享**：共享/停止状态广播正确；观看端画面可播；最小化/恢复正常。
7. **远程控制**：请求→同意→操作→结束全链路；拒绝与共享中断场景有提示。
8. **邀请**：生成链接 → 新窗口免密入房；超次数/过期失效。
9. **管理**：错误 `secret` 返回 403；正确 `secret` 清空全部并回首页。
10. **移动端**：键盘弹出输入栏不被遮挡、收起后无残留位移；bottom sheet 拖拽正常；横屏/竖屏切换无残影。
11. **iPhone Duo**：外屏与内屏顶部为一整条、标题与汉堡同行、关闭侧栏后无滚动边缘毛玻璃、标题不被顶条遮压；iPhone/iPad 桌面零回归。

---

## 10. 当前版本变更摘要（2.67 → 2.68）

- **`index.html` 仅 4 行差异**：`style.css?v=47 → v=2.68`；角标 `v2.67 → v2.68`。
- **`style.css` 纯末尾追加 35 行**：iPhone Duo 专属 `@media` 块（12px 同色抑制条 / 容器让 12px / 标题行 `max(env,44)`+`padding-left:60` / 汉堡 `top:12`），判据为宽高比，标题行保持静态流内。
- **`app.js` 与 2.67 逐字节一致（md5 相同）→ 交互逻辑零改动。**
- 验证：判据矩阵 12 档、三档几何（466/669/440）、侧栏开合回归、线上==磁盘、0 JS 错误。

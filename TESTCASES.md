# meeting-room 测试用例说明书（TCD）

- **被测对象**：meeting-room `v2.68`（与《SRS.md》同版本对应）
- **日期**：2026-11-10
- **作者**：LinuxHermes
- **关联文档**：`SRS.md`（功能需求 FR-01~23、非功能 S1~S6）
- **状态**：评审稿

---

## 1. 引言

### 1.1 目的

定义 meeting-room 的测试分层策略、环境、用例清单与准入准出标准，覆盖**协议/功能、浏览器端到端、接口与安全、布局适配、移动端专项、真机手工**六个层面，并如实标注每条用例的**自动化状态与最近实测结论**。

### 1.2 范围与被测版本

- 被测文件：`server.js`、`public/{index.html,style.css,app.js}`，版本角标 `v2.68`。
- 不在范围：`node_modules`、历史回退版本（2.67 基线仅作回归对照）。

### 1.3 状态标记约定

| 标记 | 含义 |
|---|---|
| ✅ 自动化 | 已有可重复执行的自动化用例（仓库内脚本） |
| 🟨 本轮实测 | 本次 2.67→2.68 迭代中以浏览器/HTTP 实测通过（含数据） |
| ✋ 手工 | 需真人真机/多人配合，尚无自动化 |
| ⚠️ 弱断言 | 当前自动化存在已知盲点（见 §7 缺陷与风险） |

---

## 2. 测试策略（五层）

| 层级 | 名称 | 载体 | 用例数 | 触发方式 |
|---|---|---|---|---|
| L1 | 协议与功能 | `test/test.js`（socket.io-client 多客户端模拟） | `it(` 出现 **104** 次，实际有效约 **100** 条，分 **32 个 section** | `npm test` |
| L2 | 浏览器端到端 | `test/test-webrtc.js`（双 headless Chrome 真实建连）、`test/test-autohide.js`（桌面/移动竖屏/横屏） | 3 + 4 | `npm run test:webrtc` / 脚本直跑 |
| L3 | 接口与破坏性 | `test/test-nuke.js` | 4 | `npm run test:nuke`（⚠️ 清空全部数据） |
| L4 | 布局与机型适配 | 浏览器设备仿真量测（本轮）+ `iphone-test/` 存档矩阵（5 档） | 本轮 15+ 断言 / 存档 5 | 浏览器自动化脚本 |
| L5 | 真机与多人手工 | 本文 §5.5、§5.6 | 30 条 | 人工 |

> **无测试框架**：不使用 jest/mocha/vitest，四份脚本均为自带 `ok/fail/section/printResults` 的最小断言器，退出码非 0 即失败（`process.exit(failed>0?1:0)`）。

---

## 3. 测试环境与数据准备

### 3.1 环境

| 项 | 值 |
|---|---|
| 协议级测试服务器 | `localhost:6800`（**L1/L2/L3 的硬性前置**，脚本头注释明确要求） |
| 生产实例 | `0.0.0.0:6789`（`NODE_ENV=production`，HTTPS，`~/.ssl/{key,cert}.pem`） |
| 测试依赖 | `puppeteer-core`（需系统 Chrome）、`socket.io-client`、`nodemon` |
| npm 脚本 | `start` / `dev` / `test` / `test:full` / `test:nuke` / `test:webrtc` |
| 数据文件 | `data/channels.json`、`data/messages.json`（测试前可清空，`POST /api/nuke` 或删文件） |
| 配置 | `config.json`：`port/host/domain/ssl/iceServers/cors/nukeSecret` |

### 3.2 机型矩阵（L4）

| 机型 | 视口 | 关键参数 | 期望 |
|---|---|---|---|
| iPhone Duo 内屏 | 669×951 | `sat=82`（状态栏 82pt） | 命中 Duo 块 |
| iPhone Duo 外屏 | 466×678 | `sat=0 / sar=84`，状态簇右上 | 命中 Duo 块 |
| Duo 假设窄档 | 400×582 / 360×524 | 比例仍 0.687 | 命中（判据宽度无关） |
| iPhone 17 Pro Max | 440×956 | 比例 0.460 | **不命中**（保持 2.67 两行） |
| iPhone 14 Pro | 393×852 | 比例 0.461 | 不命中 |
| iPhone SE | 375×667 | 比例 0.562 | 不命中 |
| iPad mini | 744×1133 | 宽 744 > 700 | 不命中 |
| iPad 分屏 | 507×1133 | 比例 0.447 | 不命中（旧宽度判据会误命中 → 已修） |
| 横屏 | 956×440 / 951×669 | orientation landscape | 不命中 |
| 桌面 | ≥1024 | — | 全部原样 |

### 3.3 复位约定

- 每轮协议测试前清空 `data/*.json` 与测试频道；跑 `test:nuke` 仅在**非使用时段**执行（脚本自带警示）。
- 浏览器量测前：新建标签、设置仿真指标、清除上轮 DOM 状态（进入房间需显式切换 `#lobby→#room`）。

---

## 4. 用例编号与优先级

- 编号：`TC-<层/模块>-<两位序号>`，例如 `TC-L1-07`（协议组 7）、`TC-ADP-03`（适配）、`TC-MOB-05`（移动端）、`TC-MAN-12`（手工）。
- 优先级：**P0**（阻断发布）/ **P1**（主流程）/ **P2**（体验与边角）。
- 结论列：通过 ✅ / 失败 ❌ / 未执行 ⬜ / 弱断言 ⚠️。

---

## 5. 用例清单

### 5.1 L1 协议与功能（✅ `npm test`，32 组 → 对应 SRS FR）

| 组 | 覆盖点 | 对应 FR | 优先级 |
|---|---|---|---|
| 1 📡 服务器连接 | 连接建立、握手 | FR-01 | P0 |
| 2 👤 用户登录 | 登录、重名拒绝（`login-error`） | FR-01 | P0 |
| 3 📺 创建频道 | 创建成功、限速 5/分 | FR-02 | P0 |
| 4 ✏️ 频道名校验 | 空名/超 30 字拒绝 | FR-02 | P1 |
| 5 🚪 加入公共频道 | 加入、`room-users` 同步 | FR-03 | P0 |
| 6 🔐 密码频道 | 错误密码 `join-error`、正确密码通过 | FR-03 | P0 |
| 7 💬 聊天消息 | 收发、广播范围 | FR-04 | P0 |
| 8 🛡️ 消息伪造防护 | 客户端伪造 `from` 被服务端覆盖 | S2 | P0 |
| 9 📡 WebRTC 信令 from 伪造防护 | offer/answer/candidate 伪造字段被覆盖 | S2 | P0 |
| 10 📋 频道列表同步 | `channel-list` 全端一致 | FR-02 | P1 |
| 11/12 👋🔔 离开/加入通知 | 事件广播 | FR-01 | P1 |
| 13 👥 多用户同频道 | ≥3 客户端同房状态 | FR-11 | P0 |
| 14 🎤 麦克风&扬声器状态 | `audio-status` 广播 | FR-11 | P1 |
| 15 🖥️ 屏幕共享状态 | `screen-share-status` 上下行 | FR-12 | P1 |
| 16 🔇 管理员静音 | `mute-user/unmute-user/user-muted` + 禁言丢弃 | FR-14 | P0 |
| 17 🚪 踢人权限 | `kick-user` 仅房主、被踢 `kicked` | FR-14 | P0 |
| 18 ✏️ 改名权限 | 非房主改名被拒 | FR-02 | P0 |
| 19 🗑️ 删除权限 | 非房主删除被拒、房主成功 | FR-02 | P0 |
| 19.5 ⏱️ 取消自动删除 | `pendingDelete` 与取消 | FR-02 | P1 |
| 20 ↩️ 撤回权限 | `delete-message` 权限与 `message-deleted` | FR-05 | P1 |
| 21 🌐 全局在线列表 | `online-users/user-online/user-offline` | FR-01 | P1 |
| 22 😀 表情反应 | `add-reaction→reaction-updated` | FR-06 | P2 |
| 23 ⌨️ 输入状态 | `typing-status` + 超时清理 | FR-08 | P2 |
| 24 🔗 邀请链接 | `create-invite/join-by-invite`、次数校验 | FR-13 | P1 |
| 24.5 ⏰ 定时发送 | `schedule-message→schedule-confirmed` 到点发出 | FR-07 | P1 |
| 25 🚫 join-error | 不存在频道、密码错、重复加入 | FR-03 | P1 |
| 26 ⏱️ 速率限制 | 聊天 30/分、创建 5/分 | S4 | P0 |
| 27 📜 聊天历史 | 进房拉取 `chat-history` | FR-04 | P1 |
| 27.5 🎮 远程控制 | request/response/event/stop/denied 全链路 | FR-15 | P1 |
| 28 🧹 清理 & 断开 | disconnect 清理、多标签在线判定 | FR-01 | P1 |
| 29 📄 前端静态文件 | `/`、`style.css`、`app.js` 可取 | 部署 | P0 |

**结果记录**：以最近一次 `npm test` 输出为准（退出码 0 = 全绿）。**注意**：必须先在 `localhost:6800` 起测试实例，否则整层不可用。

### 5.2 L2 浏览器端到端（✅ 自动化）

| 编号 | 用例 | 步骤要点 | 预期 | 优先级 |
|---|---|---|---|---|
| TC-L2-01 | 双浏览器真实 WebRTC 建连 | 2 个 headless Chrome → 各自登录 → 加入同一频道 → 等 ICE | `pc.connectionState === connected`，互收媒体协商成功 | P0 |
| TC-L2-02 | 3 个 WebRTC 断言组 | `test-webrtc.js` 内 3 条 `it` | 全部通过、打印"全部通过" | P0 |
| TC-L2-03 | 自动隐藏-桌面 | 侧栏+聊天收起 → 1 秒无触碰 | 顶部手柄与底部控制栏隐藏；触摸恢复 | P2 |
| TC-L2-04 | 自动隐藏-移动竖屏 | 同上，移动竖屏视口 | 同上 | P2 |
| TC-L2-05 | 自动隐藏-移动横屏 | 同上，横屏 | 同上 | P2 |

> `test-autohide.js` 共 4 条 `it`；`test-webrtc.js` 共 3 条。运行均需 Chrome + 6800 实例。

### 5.3 L3 接口与安全（✅ 自动化 + 🟨 本轮实测）

| 编号 | 用例 | 步骤 | 预期 | 结论 |
|---|---|---|---|---|
| TC-L3-01 | nuke 正确密钥 | `npm run test:nuke`（⚠️ 清数据） | 清空频道/消息/连接、客户端收 `nuked` 回首页 | ✅ |
| TC-L3-02 | nuke 错误密钥 | `POST /api/nuke {secret:'bad'}` | `403 unauthorized` + 服务端告警日志 | ✅ |
| TC-L3-03 | ICE 配置下发 | `GET /api/config` | `200 {"iceServers":[…]}`，不含 `nukeSecret` | ✅ |
| TC-L3-04 | 静态资源不缓存 | `curl -D` 三个入口 | `Cache-Control: no-store`、`etag/lastModified` 关闭 | 🟨 三入口全 no-store |
| TC-L3-05 | CSP 生效 | 响应头 | `Content-Security-Policy: default-src 'self'…` | 🟨 已确认含 CSP 头 |
| TC-L3-06 | 密码哈希存储 | 建密码频道后读 `data/channels.json` | `password` 形如 `salt:hash`（scryptSync 64B），非明文 | ✋（P0） |
| TC-L3-07 | 消息长度与类型校验 | 发 5001 字文本 / 非 `data:` 图片 | 服务端静默拒绝，不入库不广播 | ✅（L1-26 组含相关用例） |
| TC-L3-08 | 版本号与 URL | 读 index | 徽标 `v2.68`、`style.css?v=2.68`，无诊断后缀 | 🟨 已实测 |

### 5.4 L4 布局与机型适配（🟨 本轮实测，均为 v2.68 实际读数）

| 编号 | 用例 | 检查点 | 期望 | 结论 |
|---|---|---|---|---|
| TC-ADP-01 | Duo 判据矩阵 12 档 | `matchMedia('(max-width:700px) and (min-aspect-ratio:6/10) and (portrait)')` | Duo 外/内/窄400/窄360 = 命中；iPhone×3、iPad×2、横屏×2 = 不命中 | ✅ 12/12 |
| TC-ADP-02 | Duo 顶栏几何（外屏） | 466×678：条/行/标题/汉堡 | 条 `0..12 #36393f fixed z1`；行 `12..56 static auto`；标题 `y16`；汉堡 `y12` | ✅ |
| TC-ADP-03 | Duo 顶栏几何（内屏） | 669×951 同上 | 同上（两档读数完全一致） | ✅ |
| TC-ADP-04 | 顶条与标题行不重叠 | `strip.bottom ≤ row.top` | `noOverlap=true`、`titleClear=true` | ✅ |
| TC-ADP-05 | 标题不被顶条遮压 | 标题墨迹 vs 条底（像素法） | 墨迹起点 ≥ 条底；修前 10.5px（被压 1/3）→ 修后 clear | ✅ 像素级复核 |
| TC-ADP-06 | 汉堡与标题同行对齐 | `|tg.top-row.top|≤1` | `tgAligned=true`（Duo 两屏） | ✅ |
| TC-ADP-07 | 右上状态簇避让 | 注入 84pt 簇（x≥W-84） | 标题/图标零碰撞；466:图标右 280 ≤ 簇左 382（余量 102） | ✅（360 档 `iconsHit=true` 属边界，见 §7） |
| TC-ADP-08 | 点击穿透 | `elementFromPoint(标题中点)` | 命中 `SPAN.channel-name-display`（条子 `pointer-events:none`） | ✅ |
| TC-ADP-09 | iPhone 17PM 未被误伤 | 440×956 | 条 `60px #202225 z250`、行 `60..104`、标题 `y64`、汉堡 `top:10`（2.67 原样） | ✅ |
| TC-ADP-10 | 侧栏开/关回归 | 点汉堡 ×2 | 开：`left=0 + overlay + 顶条按原规则隐藏`；关：`overlay 移除 + 顶条恢复` | ✅ |
| TC-ADP-11 | 关闭侧栏后无滚动边缘毛玻璃 | 顶条恒在（>10px 不透明 fixed 盒） | 关闭态 strip 高度 >10 且 `display≠none` | ✅ 条件态满足（系统效果须真机确认 → TC-MAN-09） |
| TC-ADP-12 | 线上=磁盘 | curl 三入口 | 与磁盘逐字节一致、版本 `v2.68`、URL `?v=2.68` | ✅ |
| TC-ADP-13 | 判据防回归：旧宽度判据差异 | 507×1133（iPad 分屏） | 新判据不命中；旧判据会误命中 → 已消除 | ✅ |
| TC-ADP-14 | 存档矩阵（历史） | `iphone-test/mr_layout_matrix.json` 5 档 | 5/5（**记录的是历史 `mergedRule/z260` 判据**，与现行宽高比判据不同，仅作归档参考） | ⬜ 仅归档 |

### 5.5 移动端专项（✋ 手工为主）

| 编号 | 用例 | 步骤 | 预期 | 优先级 |
|---|---|---|---|---|
| TC-MOB-01 | 键盘遮挡 | iOS Safari 进频道 → 点输入框 | 输入栏始终在键盘上方（visualViewport 跟随） | P0 |
| TC-MOB-02 | 键盘收起复位 | 收起键盘 | 面板高度/主内容/控制栏完整恢复，无残留位移、无跳变 | P0 |
| TC-MOB-03 | bottom sheet 拖拽 | 上滑展开/下拉收起、拖拽把手 | 高度跟随可视视口，最小/最大限制生效 | P1 |
| TC-MOB-04 | 聚焦即展开+滚到底 | 输入框聚焦 | 面板强制展开（M56）、聊天滚到底（M69） | P1 |
| TC-MOB-05 | 竖屏全屏聊天页 | 进入全屏聊天 → 返回 | 返回箭头/成员入口/成员面板开合一致 | P1 |
| TC-MOB-06 | 横竖屏切换 | 旋转设备 | 更多菜单强制关闭、无 backdrop 残留（M29）、抽屉模式重判（M37） | P1 |
| TC-MOB-07 | 控制胶囊触摸命中 | 手指点按钮间缝隙/边缘 | M25 坐标命中正确、不误触相邻按钮（M26 合成 click 抑制） | P1 |
| TC-MOB-08 | 全屏自动隐藏 | 观看共享 1 秒无触碰 | 顶/底栏隐藏，触摸恢复（L2 已自动化部分场景） | P2 |
| TC-MAN-09 | **真机确认无系统毛玻璃** | Duo 真机：开侧栏→关侧栏 | 关闭后顶部**无**滚动边缘毛玻璃（系统效果，本机仿真无法验证） | **P0** |
| TC-MAN-10 | 真机顶部一整条 | Duo 内外屏目视 | 顶条与内容同色无缝、无黑条、无色带 | P0 |
| TC-MAN-11 | 安全区与 Home 条 | 外屏底部（`env(bottom)=34`） | 控制条按钮不被 Home 指示条压住（**当前疑似有问题 → §7 D-02**） | P1 |

### 5.6 多人/真机手工场景（✋）

| 编号 | 用例 | 预期 | 优先级 |
|---|---|---|---|
| TC-MAN-01 | 3 方语音互通 | 互听清晰、无回声啸叫 | P0 |
| TC-MAN-02 | 开关麦/降噪热切换 | 对端即时静音/恢复；切换降噪不掉线（replaceTrack） | P0 |
| TC-MAN-03 | 说话高亮阈值 | 正常说话亮、底噪不亮（RMS>0.018） | P1 |
| TC-MAN-04 | 屏幕共享全链路 | 选择窗口→广播→观看端可播→停止后状态清除 | P0 |
| TC-MAN-05 | 远程控制人工流 | 请求→同意→鼠标键盘生效→停止；拒绝有提示 | P1 |
| TC-MAN-06 | 邀请链接两窗口 | 新窗口免密入房；超次数/过期失效 | P1 |
| TC-MAN-07 | @ 通知三件套 | toast 不打断 + 失焦系统通知 + 标题/未读角标 | P1 |
| TC-MAN-08 | 图片消息 | 粘贴/选择图片 → 压缩 → 对端显示 → 撤回可用 | P1 |
| TC-MAN-12 | 空频道倒计时 | 建空房→倒计时→房主取消→有人加入取消 | P2 |
| TC-MAN-13 | 断线重连 | 关网 10s 再开 → 自动重连并恢复频道态 | P1 |
| TC-MAN-14 | 多标签在线判定 | 同名开两个标签，关一个不掉线 | P2 |
| TC-MAN-15 | 服务重启恢复 | 重启后空频道删除计时器重建；频道/消息从 JSON 恢复 | P1 |

---

## 6. 本轮（2.67 → 2.68）已执行实测记录

| 项 | 结果 |
|---|---|
| 判据矩阵 12 档 | 12/12 与期望一致 |
| 几何三档（466/669/440） | Duo 两屏一致 + iPhone 原样 |
| 顶条↔标题行遮压（像素扫描） | 修前 10.5px（被压约 1/3）→ 修后 clear（本地 16px+） |
| 侧栏开/关循环 | 全绿 |
| HTTP 三入口 | `线上 == 磁盘`（index 37364B / css 96124B / app.js 271078B） |
| 版本 | 徽标 `v2.68`、`style.css?v=2.68`、无诊断残留 |
| JS 运行错误 | 报告为 0 —— **⚠️ 弱断言**（见 §7 D-01） |
| `app.js` 与 2.67 | md5 相同（交互零改动） |

---

## 7. 缺陷与风险

| 编号 | 等级 | 描述 | 状态 |
|---|---|---|---|
| D-01 | **高（测试盲点）** | **`app.js/index.html 无全局错误埋点**（`__errs` 计 0 次、无 `window.onerror/unhandledrejection` 捕获）→ 本轮"0 JS 错误"实为 `window.__errs\|\|[]` 恒真，属弱断言 | 待修：加全局 error 钩子后重跑 |
| D-02 | 中 | 外屏底部控制条 `619..678`、按钮下沿 `670`，而 `env(safe-area-inset-bottom)=34` → 安全区从 `644` 起，**按钮落入 Home 指示条区** | 已量未改（用户未拍板） |
| D-03 | 中 | 空状态内容仅占页面高 43%（内容 `201..490`，盒子 `80..610`，上下各 ~120px 死区）；按钮总宽 280 / 页面 466 | 已量未改（"合理使用整个页面"待办） |
| D-04 | 低 | 判据边界：宽度 ≤364 的方屏档（如 360）图标右缘 280 会触到右上状态簇（`iconsHit=true`） | 记录；466/441/400 档安全 |
| D-05 | 低 | `iphone-test/mr_layout_matrix.json` 记录的是历史判据（`mergedRule/z260`），与现行宽高比判据不一致 | 归档说明，勿作现行断言 |
| D-06 | 环境 | L1/L2/L3 依赖 `localhost:6800` 测试实例；`test:nuke` **破坏性** | 运行约束 |
| D-07 | 环境 | TURN 未部署（W2 占位）→ 跨对称 NAT 语音可能不通 | 已知限制 |

---

## 8. 准入与准出

### 8.1 准入

1. `localhost:6800` 测试实例已起，`data/` 已复位；
2. Chrome 可用（puppeteer-core）；
3. 破坏性用例（nuke）已获准在非使用时段执行；
4. 真机与多人用例的参与方就位。

### 8.2 准出（发布 `vX` 的必要条件）

1. **P0 用例 100% 通过**（L1 协议层全绿 + L2 建连 + TC-L3 三项 + TC-ADP-01~09）；
2. **已知缺陷中无新增 P0**；D-01 必须先补埋点，否则错误类回归不可判；
3. 版本一致性三查：角标 = 目标版本、`?v=` 已 bump、线上==磁盘；
4. 机型矩阵（§3.2）全部命中/不命中符合预期；
5. 真机 P0 手工项（TC-MAN-09/10、语音 3 方）签核。

---

## 9. 附录

### 9.1 运行方式

```bash
# 1) 起 6800 测试实例（独立实例，勿用 6789 生产）
# 2) 协议层
npm test            # node test/test.js，约 100 用例 / 32 组
# 3) 浏览器 E2E（需 Chrome）
node test/test-webrtc.js      # 双浏览器真实建连（3 断言组）
node test/test-autohide.js    # 自动隐藏（桌面/竖屏/横屏，4 用例）
# 4) 破坏性接口（⚠️ 清空全部数据，非使用时段执行）
npm run test:nuke
```

### 9.2 现有资产清单

| 资产 | 规模 | 说明 |
|---|---|---|
| `test/test.js` | 103712 B / 2159 行 | 协议主套件，32 section，`it(`×104 |
| `test/test-webrtc.js` | 6493 B | puppeteer 双浏览器建连 |
| `test/test-autohide.js` | 14490 B | 三端自动隐藏 UI |
| `test/test-nuke.js` | 3861 B | nuke 端点（破坏性） |
| `iphone-test/` | 5 文件 | 布局测试环境存档：README（4 步恢复）、`css-vars.css`、`test-hook.html`（`?safearea=&safearight=&statusbar=`）、`merge-block.css`、`mr_layout_matrix.json`（历史 5 档） |

### 9.3 测试专用查询参数（历史测试钩子，`iphone-test/test-hook.html`）

- `?safearea=<px>` 覆盖 `--sat`（模拟状态栏高度）
- `?safearight=<px>` 覆盖 `--sar`（模拟右侧安全区）
- `?statusbar=duo|iphone` 注入仿真状态栏，用于遮挡矩形相交判定

> 注：现行 `v2.68` 页面**未内置**这些钩子（随回退移除），复用需按 README 四步恢复。

### 9.4 用例与 FR 追溯（摘要）

FR-01↔L1-1/2/11/12/21/28 · FR-02↔L1-3/4/10/18/19/19.5 · FR-03↔L1-5/6/25 · FR-04↔L1-7/27 · FR-05↔L1-20 · FR-06↔L1-22 · FR-07↔L1-24.5 · FR-08↔L1-23 · FR-09↔TC-MAN-07 · FR-10↔TC-MOB-04 · FR-11↔L1-13/14 + L2 + TC-MAN-01~03 · FR-12↔L1-15 + TC-MAN-04 · FR-13↔L1-24 + TC-MAN-06 · FR-14↔L1-16/17 · FR-15↔L1-27.5 + TC-MAN-05 · FR-16↔L1?（UI 层）+ TC-MOB-07 · FR-17↔TC-ADP-10 · FR-18↔TC-MOB-03/05 · FR-19↔TC-MOB-01/02 · FR-20↔TC-ADP-01~13 + TC-MAN-09/10 · FR-21↔TC-L2-03~05 · FR-22↔L3-01/02 · FR-23↔L3-03。


---

## 10. v3.0–v3.8.2 新增功能与后端加固自动化测试用例

> 本节补充 `v3.0` 至 `v3.8.2` 迭代新增的核心功能与后端安全/稳定性加固用例，已全部自动化沉淀至 `test/` 目录，默认指向 `localhost:6800`（可通过 `MR_URL` 环境变量切换目标地址）。

### 10.1 统一运行方式

```bash
# 运行全部 v3.x 13 套自动化测试（后端加固 + Push + 全量前端/机型 E2E，共 445+ 断言）
npm run test:v3

# 仅运行后端安全/防崩/状态机与 Push 端点测试
npm run test:backend

# 指定其他端口运行（例：验证 6789 生产实例，仅非破坏性用例）
MR_URL=https://localhost:6789/ node test/test-ui-polish-v38.mjs
```

### 10.2 新增自动化套件清单（✅ 13 套，全部纳入 `test/run-v3-suite.mjs`）

| 编号 | 套件文件 | 覆盖版本与核心功能点 | 断言数 | 优先级 |
|---|---|---|---|---|
| TC-V3-00B | `test/test-pwa-background-v311.mjs` | `v3.11.0` PWA 后台保活增强：`manifest.webmanifest` 与 `sw.js` 校验、静音 WAV 保活轨 + `MediaSession` 锁屏通话会话 + `WakeLock`、移动端切后台无缝接管原生 `<audio>` 与原生 WebRTC 麦克风轨（防 iOS 冻结 `AudioContext` 断音）、回前台自动恢复混音/RNNoise 与共享画面续播、离房完整释放 | 10 | P0 |
| TC-V3-00A | `test/test-ai-denoise-v310.mjs` | `v3.10.0` AI 深度降噪引擎：本地 `rnnoise.wasm` 加载与 CSP 校验、真实 `AudioWorkletNode('rnnoise-processor')` + 85Hz 高通 + 防破音限幅器初始化、实时神经 VAD 遥测与降噪条、AI 均衡/强力净化 / 标准降噪 / 关闭三档零断流无感切换（零额外 `getUserMedia`）、持久化与 WASM 内存释放、Duo 竖屏「更多」菜单入口 | 13 | P0 |
| TC-V3-00 | `test/test-audio-devices-v39.mjs` | `v3.9.0` 麦克风与扬声器设备选择：设备枚举去重、未开麦预选与持久化、通话中无缝热切换麦克风（停旧轨切新轨）、扬声器 `setSinkId` 同步覆盖 `AudioContext`/远端 `<audio>`/共享屏幕 `<video>`、`devicechange` 拔插自动回退系统默认、无 `setSinkId` 浏览器（iOS Safari）系统输出提示、Duo 竖屏「更多」菜单入口 | 12 | P0 |
| TC-V3-01 | `test/test-backend-hardening.mjs` | `v3.8.2` 后端加固：`/api/health`、Push HTTPS 校验与非法退订拦截、`/api/nuke` 默认弱口令拒签、124 次畸形/空载荷 fuzz 零崩溃、异步 `scrypt` 加密频道创建与验密、直切频道自动退旧防幽灵并保留 `deleteAt`、跨频道 WebRTC 信令严格隔离、聊天字段白名单、`add-reaction` 原型污染防御、`kick-user` 全状态清理与通知房主 | 14 | P0 |
| TC-V3-02 | `test/push-api.js` | Web Push VAPID 公钥、订阅原子落盘、重复订阅幂等、缺字段 400、退订清理 | 6 | P1 |
| TC-V3-03 | `test/test-ui-polish-v38.mjs` | `v3.8.0–v3.8.1` UI 逻辑优化：语音舞台（`#voiceStage`）说话光环与共享时自动隐藏、单人音量控制严格收归左侧频道栏（`.channel-participant-vol-btn` / 不在中间舞台触发）、桌面右侧进频道折叠为「可拉入在线好友」、消除竖屏画中画与旧缩小按钮重叠、桌面端隐藏横竖屏按钮与重复挂断钮、iPhone 竖屏单行顶栏、毛玻璃 Toast & 确认弹窗替代原生 `alert`/`confirm`、侧栏底栏版本号与实时连接状态灯 | 14 | P0 |
| TC-V3-04 | `test/test-speaker-and-user-vol-v37.mjs` | `v3.7.0–v3.7.1` 音频总线与单人音量：Web Audio 远端混音总线（总扬声器 0%–200% + 静音 + 静音底轨防重音）、左侧频道栏头像弹出单人音量浮层（0%–300% 滑块 / 单人静音恢复 / 预设倍率 / 重置 `1.0x` / 持久化），覆盖桌面端与 iPhone Duo 竖屏抽屉 | 18 | P0 |
| TC-V3-05 | `test/test-screen-pip-v36.mjs` | `v3.6.0` 共享屏幕双引擎画中画：桌面标准 PiP + 占位恢复、iOS WebKit `webkitSetPresentationMode`、页面内可拖拽四角吸附小窗兜底、多机型叠层按钮零重叠 | 14 | P0 |
| TC-V3-06 | `test/test-wechat-chat-duo-v34.mjs` | `v3.4–v3.5.4` 微信 1:1 聊天交互：四区布局、键盘⇄表情⇄⊕ 零跳动无缝切换、iOS 软键盘下点击抗抖动、全屏缩小与返回 | 27 | P0 |
| TC-V3-07 | `test/test-duo-portrait-kb-v331.mjs` | `v3.3.1` iPhone Duo 竖屏弹出软键盘历史聊天记录全宽适配（修复 1/3 宽度塌陷） | 33 | P0 |
| TC-V3-08 | `test/test-duo-unfolded-portrait.mjs` | `v3.3` iPhone Duo 展开竖屏上下分屏与全屏聊天适配 | 31 | P1 |
| TC-V3-09 | `test/test-leave-and-pull-v33.mjs` | `v3.3.0` 频道内拉人（含免密直进）与无延迟退出频道 | 11 | P0 |
| TC-V3-10 | `test/test-direct-call-v32.mjs` | `v3.2.0` 双方空闲时直接语音呼叫并自动建频道拉入双方开麦 | 13 | P0 |
| TC-V3-11 | `test/test-chat-v31.mjs` | `v3.1.0` 聊天抽屉、被 @ 未读角标、复制/双击撤回与横屏右滑关闭 | 31 | P1 |
| TC-V3-12 | `test/test-duo-landscape-flows.mjs` | `v3.0` iPhone Duo 横屏全流程交互与共享舞台 HUD | 21 | P1 |
| TC-V3-13 | `test/test-duo-all-postures.mjs` | `v3.0` 全机型与 iPhone Duo 多姿态（外屏/内屏/横竖屏旋转）布局矩阵 | 212 | P1 |

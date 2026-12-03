# Web 端同步观影方案 v2

> 基于 v1 修订。核心变化：新增**媒体网关层**统一解决 CORS / HTTPS 混合内容 / WebDAV 凭证分发三个致命问题；明确 MKV 等非原生格式走 **ffmpeg 转封装（remux）** 而非 WASM 内核；补齐用户鉴权、房间权限、完整事件字段表、前后端目录结构、播放器与 SFU 选型对比。

---

## 一、定位

浏览器打开链接即用，不装客户端。核心目标：**多人房间同步播放 WebDAV 视频、文字聊天、语音通话**。

硬性边界（修订）：

- 后端**不转码视频**、不做长连接中继。
- 后端**允许**：签名 URL 鉴权、流式透传（不落盘、不缓存整文件）、按需 remux（视频流 copy，仅音频必要时转 AAC）。
- 片源始终在 WebDAV，后端不存储视频文件（remux 产生的临时分片除外，设 TTL 自动清理）。

---

## 二、整体架构

```
浏览器前端（Vue 3 + TS）
 ├─ 播放器：<video>（MP4 直出）/ hls.js（remux 后的 HLS）
 ├─ 媒体访问：只走网关签名 URL，前端不持有 WebDAV 凭证
 ├─ 房间同步：Socket.IO 事件 + 服务器时间基准
 ├─ 文字聊天：同一 Socket.IO 连接，按 type 区分
 └─ 语音：LiveKit SDK（云端起步，可自托管）
        │ HTTPS（Caddy 自动 TLS）
后端（Node.js + Fastify + Socket.IO）
 ├─ API 网关：匿名账号、房间 CRUD、JWT
 ├─ 媒体网关：签名 URL 校验 → 流式透传 / remux 会话管理
 ├─ 实时服务：房间命名空间、事件广播、心跳、主控迁移
 ├─ 消息服务：聊天持久化、离线补发
 ├─ 语音信令：签发 LiveKit token（不自建 SDP 交换）
 └─ 存储：SQLite（房间、成员、消息、WebDAV 配置加密存储）
        │
WebDAV 片源服务器（HTTP 或 HTTPS 均可，仅后端访问）
ffmpeg（remux 子进程，按需启停）
```

**与 v1 的关键差异**：浏览器不再直接访问 WebDAV。由此 CORS 头、HTTPS 混合内容、凭证分发三个问题一并消失。代价是视频流量经过后端，6 人以内可接受（带宽估算见第七节）。

---

## 三、三个必须先打穿的坑

### 1. CORS 与混合内容

- v1 方案浏览器直接拉 WebDAV：页面在 HTTPS 下（`getUserMedia` 强制要求安全上下文），WebDAV 若是 HTTP → 混合内容阻断；WebDAV 不带 CORS 头 → `<video>` 与 PROPFIND 均失败。
- **v2 对策**：浏览器只访问同源网关 `/m/:token`，WebDAV 由后端访问，上述两项不再是问题。WebDAV 可以是局域网 HTTP、NAS、Alist、任意实现。

### 2. WebDAV 凭证分发

- v1 "凭证不展示给其他成员"与"人人要能拉流"矛盾。
- **v2 对策**：WebDAV 配置归属于**用户账号**，AES-GCM 加密后存服务端（密钥来自环境变量）。房间片源由**加载者**的 WebDAV 提供，其他成员只拿到 2 小时有效的签名 URL（`HMAC-SHA256(roomId, sourceId, exp)`），URL 绑定房间，离开房间即失效。好友不需要也不应持有任何 WebDAV 凭证。

### 3. MKV / HEVC / 多音轨 / 内挂字幕

- 现实：私有片源大概率 MKV + HEVC/多音轨 + ASS/PGS 字幕。原生 `<video>` 对 MKV 容器内的 H.264 能播，但**无法切换音轨与内挂字幕**；AC3/DTS/FLAC 音轨 Chrome 不支持。
- WASM 内核（libmpv/ffmpeg.wasm）：10–20 MB 体积、软解 1080p 勉强、4K 不可行、移动端发热。**v2 放弃 WASM 路线。**
- **v2 对策**：按需 remux 为 HLS/fMP4，这是 Jellyfin/Emby 的成熟做法：
  - 视频：`-c:v copy`（零 CPU）。
  - 音频：源为 AAC/MP3/Opus 则 copy；AC3/DTS/FLAC 转 AAC（`-c:a aac -b:a 192k`，单核可跑多路）。
  - 字幕：SRT/ASS 转 WebVTT（`-c:s webvtt`，仅文本重编码，PGS 图形字幕放弃或 OCR 另议）。
  - 输出：`-f hls -hls_time 4 -hls_list_size 0 -hls_segment_type fmp4`，写到内存盘临时目录。
  - 会话生命周期：首个播放请求触发 ffmpeg，房间内无人观看 10 分钟后终止并清理分片。
  - HEVC 注意：Chrome 107+ 在有硬件解码时支持 HEVC fMP4；Safari 原生支持。兼容性不满足的成员在加入时提示。

### 4. Range 请求

- 直出 MP4 透传时 seek 依赖 WebDAV 支持 `Range`。网关透传 `Range` / `Accept-Ranges` / `206` 响应。阶段 0 必测。

---

## 四、用户与房间鉴权（v1 缺失）

### 用户

- 首次访问自动创建匿名账号：服务端生成 `userId`，JWT 放 httpOnly Cookie（30 天），前端 localStorage 存备份用于跨设备恢复（可选）。
- 用户可设置昵称、头像颜色；无密码、无手机号。
- 后续可扩展 OAuth（GitHub / Google）绑定匿名账号。

### 房间

| 项 | 规则 |
|---|---|
| 房间号 | 6 位数字 + 2 位字母，服务端生成，拒绝自定义 |
| 加入方式 | 房间号 + 可选密码（房主设置） |
| 房主审批 | 开关，默认关；开启后加入需房主点击同意 |
| 主控权 | 默认房主；可转交；房主断线 15 秒后按加入顺序自动迁移 |
| 房间有效期 | 最后一人离开 24 小时后归档，聊天记录保留 30 天 |
| 权限矩阵 | 播控：主控 / 全员（房主设置）；聊天：全员；改片源：主控 / 全员 |

### 安全基线

- 消息长度 ≤ 2000 字，频率 ≤ 5 条/10 秒。
- 签名 URL 过期 2 小时，绑定 roomId，网关校验成员身份。
- WebDAV 凭证不明文返回前端；修改时需重新输入。

---

## 五、前端模块设计

### 1. 播放器

**分层策略**

| 源格式 | 路径 | 说明 |
|---|---|---|
| MP4 (H.264 + AAC) | 原生 `<video>` 直连网关透传 | 最稳，零开销 |
| WebM (VP9/AV1 + Opus) | 原生 `<video>` 直连透传 | 同上 |
| MKV / HEVC / 多音轨 / 内挂字幕 | remux → HLS → hls.js | 支持 `hls.audioTrack` / `hls.subtitleTrack` 切换 |
| 已是 HLS | hls.js 直连透传 | — |

**统一状态**：`playing`、`position`、`duration`、`buffering`、`bufferedAhead`、`rate`、`audioTrack`、`subtitleTrack`、`decoder`（hard/soft，`MediaCapabilities.decodingInfo` 探测）。

**硬解说明**：网页不能指定解码后端，由浏览器与驱动调度；4K 高码率卡顿先看 `decoder` 探测结果与 `bufferedAhead`，不要先怀疑 JS。

### 2. WebDAV 浏览（后端代理）

- 前端 → `GET /api/webdav/list?path=` → 后端 PROPFIND（Depth:1）→ 返回精简文件列表（名称、大小、修改时间、是否视频）。
- 后端对目录列表做 60 秒缓存，带 ETag。
- 视频点击 → `POST /api/rooms/:id/media` → 返回 `{ sourceId, mode: "proxy" | "remux", url }`。
- 本地文件：Chrome/Edge File System Access API 作为**可选**补充，仅本机播放，不进入房间同步。

### 3. 房间同步

**角色**：主控（发起事件）、跟随者（接收并对齐）、服务器（时间基准 + 快照）。

**时钟同步**：客户端每 30 秒发 `ping{t0}`，服务器回 `pong{serverTime}`，客户端算 `offset = serverTime − (t0 + t2) / 2`。所有对齐用服务器时间轴。

**完整事件字段表**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `type` | string | ✓ | `play` `pause` `seek` `rate` `buffer` `media` `chat` `system` `heartbeat` `snapshot` |
| `eventId` | string | ✓ | UUID，服务端按 roomId 去重 |
| `roomId` | string | ✓ | — |
| `userId` | string | ✓ | 发送者 |
| `seq` | int | ✓ | 房间内单调递增，服务端分配；跟随端丢弃 `seq` 小于本地的事件 |
| `serverTime` | int | ✓ | 服务端接收时间，毫秒 |
| `clientTime` | int | — | 发送端时间，用于 RTT 估算 |
| `position` | number | 按类型 | 秒，`play/pause/seek/heartbeat/snapshot` 必带 |
| `rate` | number | — | 倍速，默认 1 |
| `buffering` | bool | — | `buffer` 事件必带 |
| `bufferedAhead` | number | — | 秒 |
| `media` | object | — | `media` 事件：`{sourceId, title, duration, mode}` |
| `text` | string | — | `chat` 事件 |
| `target` | object | — | `system` 事件：`{userId, action}` |

**同步规则**

1. 每个事件携带 `position + serverTime + rate`，跟随端计算目标进度 `target = position + (now − serverTime) × rate`。
2. 漂移 `|diff| < 0.5s` 忽略；`0.5–2s` 用 `playbackRate = 1 ± 0.1` 平滑追平后恢复 1；`> 2s` 直接 `currentTime = target`。
3. 主控每 5 秒心跳一次全量状态；服务器每 15 秒检查心跳，超时触发主控迁移。
4. 断线重连：先 `snapshot{media, state, position, baseServerTime, rate, host, members, seq}`，再恢复；不从片头重来。
5. 缓冲策略（房主可选）：**自由**（各自缓冲）或 **等待最慢者**（任一成员缓冲超 3 秒则主控自动暂停，全员恢复后继续）。
6. 标签页 `visibilitychange` 回前台时强制重新拉快照对齐一次，抵消后台节流。

### 4. 文字聊天

- 字段：`messageId`、`roomId`、`userId`、`username`、`text`、`timestamp`、`messageType`（`text` / `system` / `media`）。
- `media` 类型：谁在什么时间切换了片源，可点击回看。
- 历史持久化；上线后按 `lastMessageId` 补发。
- 复用 Socket.IO `/room` 命名空间，按 `type` 分发。

### 5. 语音

- **起步：LiveKit Cloud**（免费额度足够 6 人常驻），后端只签发 token，`roomName = roomId`。省掉 Coturn 与 SFU 运维。
- 迁移路径：自托管 LiveKit（单二进制，Docker 一键）→ 仍不够再评估 mediasoup。
- 语音轨道与播放器完全解耦；网络差时 LiveKit 自动降码率保语音。
- 功能：静音、说话人高亮、成员语音状态、入房默认静音（可配置）。

---

## 六、后端方案

| 模块 | 选型 | 说明 |
|---|---|---|
| HTTP | Fastify | 签名 URL 校验、流式透传性能好 |
| 实时 | Socket.IO | 自带房间、重连、ack |
| 数据库 | SQLite + Drizzle | 起步；多实例时换 PostgreSQL |
| remux | ffmpeg 子进程 | 按需启动，空闲 10 分钟终止 |
| 语音 | LiveKit Cloud | token 由后端签发 |
| 反向代理 | Caddy | 自动 HTTPS，必需 |
| 部署 | Docker Compose | `app` + `caddy` + 挂载 `/tmp/remux`（tmpfs） |

**后端模块拆分**

```
server/
 ├─ api/            # Fastify 路由：auth、rooms、webdav、media
 ├─ realtime/       # Socket.IO 命名空间、事件校验、seq 分配
 ├─ media/
 │   ├─ webdav.ts   # PROPFIND 客户端 + 列表缓存
 │   ├─ sign.ts     # HMAC 签名 URL 签发与校验
 │   ├─ proxy.ts    # Range 透传，stream pipe，超时与断开清理
 │   └─ remux.ts    # ffmpeg 会话池、HLS 输出、TTL 回收
 ├─ presence/       # 心跳、主控迁移、成员在线态
 ├─ chat/           # 消息持久化、补发
 ├─ voice/          # LiveKit token
 ├─ store/          # Drizzle schema + 查询
 └─ config/         # 环境变量、密钥
```

**数据库表**

| 表 | 字段 |
|---|---|
| `users` | id, nickname, created_at |
| `webdav_configs` | id, user_id, url, username, password_enc, iv, created_at |
| `rooms` | id, code, owner_id, password_hash, join_policy, control_policy, buffer_policy, created_at, last_active_at |
| `room_members` | room_id, user_id, nickname, joined_at, last_heartbeat |
| `room_state` | room_id, media_json, state, position, base_server_time, rate, seq |
| `messages` | id, room_id, user_id, type, text, created_at |
| `media_sessions` | id, room_id, source_id, mode, hls_dir, pid, last_access_at |

---

## 七、页面与功能清单

### 页面

1. **首页**：创建房间、输入房间号加入、"我的 WebDAV"配置入口。
2. **观影房间页**：播放器主区（16:9 自适应）+ 右侧成员/聊天面板（可折叠）+ 底部语音条。
3. **WebDAV 浏览**（房间内模态）：目录树、返回上一级、视频高亮、点击即切源。
4. **设置**：昵称、WebDAV 管理、字幕/音轨偏好、入房默认静音、房间策略（房主）。

### 房间内功能

- 播放 / 暂停 / 进度拖动 / 倍速 0.5–2 / 音量。
- 音轨、字幕切换（remux 模式下）。
- 成员在线状态、主控标识、说话人高亮。
- 文字聊天、系统提示、切片源记录。
- 语音通话、静音。
- 缓冲状态：谁在缓冲、缓冲到哪。
- 解码能力提示：片源 HEVC 而成员浏览器不支持时，入房前提示。

### 带宽估算（经网关）

| 片源 | 码率 | 6 人同时 | 备注 |
|---|---|---|---|
| 1080p | 8 Mbps | 48 Mbps | 2C2G 云主机可承受 |
| 4K | 25 Mbps | 150 Mbps | 需高带宽节点，或改"直连模式" |

**直连模式（可选开关）**：若房主 WebDAV 本身支持 HTTPS + CORS + Range，可让网关只签名、不透传，成员直接拉 WebDAV（房主分发只读子账号）。保留为高级选项，默认关闭。

---

## 八、开发阶段

### 阶段 0：基础设施验证（新增，1–2 天）

- Caddy HTTPS 跑通；`getUserMedia` 可用。
- 网关 Range 透传：MP4 seek 正常。
- 用**真实 MKV 片源**跑 remux：验证视频 copy、音频转 AAC、字幕转 VTT，hls.js 切轨正常。
- Chrome / Safari / Edge 各测 HEVC 探测结果。
- **任一不过，回到第三节调整，不进入阶段 1。**

### 阶段 1：单机播放器

- 匿名账号、WebDAV 配置、目录浏览。
- `<video>` / hls.js 播放网关 URL；播放、暂停、进度、缓冲、音轨字幕切换。

### 阶段 2：房间同步闭环

- 创建/加入/审批、成员列表、权限矩阵。
- 两台浏览器同步 play / pause / seek / rate / buffer。
- 时钟同步、漂移校正、心跳、主控迁移、断线快照恢复。

### 阶段 3：文字聊天

- 收发、历史、补发、系统消息、切片源记录。

### 阶段 4：语音

- LiveKit token、入房、静音、说话人状态。

### 阶段 5：打磨

- remux 会话池预热（房主点播即启动，不等首位观看者）。
- 目录缓存、错误重连、移动端布局、PWA 安装提示。

---

## 九、前端目录结构（Vue 3 + Vite + TS + Pinia）

```
web/
 ├─ public/
 ├─ src/
 │   ├─ api/            # http.ts（fetch 封装 + 错误处理）、rooms.ts、webdav.ts
 │   ├─ stores/         # room.ts、player.ts、chat.ts、voice.ts、webdav.ts、user.ts
 │   ├─ lib/
 │   │   ├─ clock.ts    # 服务器时钟偏移
 │   │   ├─ sync.ts     # target 计算、漂移校正、playbackRate 调整
 │   │   ├─ codec.ts    # MediaCapabilities 探测
 │   │   └─ hls.ts      # hls.js 封装
 │   ├─ voice/          # livekit.ts（连接、静音、说话人事件）
 │   ├─ composables/    # useSocket、useVisibilityResync
 │   ├─ components/
 │   │   ├─ player/     # VideoStage、Controls、TrackMenu、BufferBadge
 │   │   ├─ room/       # MemberList、HostBadge、RoomSettings
 │   │   ├─ chat/       # ChatPanel、MessageItem
 │   │   ├─ webdav/     # FileBrowser、PathBreadcrumb
 │   │   └─ voice/      # VoiceBar、SpeakingIndicator
 │   ├─ pages/          # Home.vue、Room.vue、Settings.vue
 │   ├─ router/
 │   └─ main.ts
 ├─ .env
 └─ vite.config.ts
```

React 同样适用，`stores` 换 Zustand、`composables` 换 hooks，其余一致。

---

## 十、选型对比

### 播放器内核

| 方案 | 体积 | 解码 | 音轨/字幕切换 | 4K | 结论 |
|---|---|---|---|---|---|
| 原生 `<video>` | 0 | 硬解 | 不支持内挂切换 | ✓ | MP4/WebM 直出首选 |
| hls.js | ~400 KB | 硬解（MSE） | ✓（多 rendition） | ✓ | remux 后首选 |
| mpegts.js | ~500 KB | 硬解 | 有限 | ✓ | 仅 TS/FLV 直播场景，不用 |
| ffmpeg.wasm / libmpv wasm | 10–20 MB | 软解 | ✓ | ✗ | **放弃** |
| VLC.js / 外挂 | 不适用 | 软解 | ✓ | ✗ | **放弃** |

### 语音 SFU

| 方案 | 形态 | 运维 | SDK | 结论 |
|---|---|---|---|---|
| WebRTC P2P + Coturn | 自建 | 需维护 TURN，NAT 失败率不可控 | 手写 | 不作为默认 |
| LiveKit Cloud | SaaS | 零 | JS/移动端成熟 | **起步首选** |
| LiveKit 自托管 | 单二进制 | Docker 一键 | 同上 | 人数/成本触发时迁移 |
| mediasoup | 库 | 需自己写信令与房间层 | 弱 | 团队有经验才选 |
| Janus | C 服务 | 插件式，配置复杂 | 一般 | 不选 |

---

## 十一、风险与对策

| 风险 | 对策 |
|---|---|
| 进度漂移 | 服务器时间基准；<0.5s 忽略，0.5–2s 变速追平，>2s 硬跳；5s 心跳 |
| 浏览器不支持编码/封装 | 入房前 `MediaCapabilities` 探测并提示；MKV 走 remux |
| 网关带宽成本 | 1080p 6 人 ≈ 48 Mbps；4K 建议房主开直连模式 |
| remux 音频转码占 CPU | 仅音频转 AAC，单核可跑 3–5 路；会话池限并发 |
| NAT 穿透 / 语音不通 | LiveKit Cloud 托管，不自建 TURN |
| WebDAV 目录慢 | 列表 60s 缓存 + ETag |
| 后台标签节流 | 心跳走 Socket.IO 不受影响；回前台强制快照对齐 |
| 主控断线 | 15s 心跳超时自动迁移，快照保留 |
| 凭证泄露 | WebDAV 凭证 AES-GCM 加密存储，签名 URL 绑定房间 2h 过期 |
| 房间号被撞 | 8 位含字母，加入需密码可选 |
| 片源版权 | 仅私有好友，不做公开分享 |

---

## 十二、最小技术选型总结

- **前端**：Vue 3 + Vite + TS + Pinia；播放器 `<video>` + hls.js；不用 WASM。
- **后端**：Node.js + Fastify + Socket.IO + SQLite + Drizzle；ffmpeg 子进程按需 remux。
- **语音**：LiveKit Cloud。
- **部署**：Docker Compose（app + Caddy），tmpfs 存 HLS 分片。
- **片源**：WebDAV 仅后端可见，前端只拿签名 URL。

---

## 十三、与 v1 的决策差异

| 项 | v1 | v2 | 原因 |
|---|---|---|---|
| 浏览器访问 WebDAV | 直连 | 经网关签名 URL | CORS / 混合内容 / 凭证分发 |
| MKV 兜底 | WASM 内核 | ffmpeg remux → HLS | 性能、音轨字幕切换 |
| 后端边界 | 不中转任何流 | 允许流式透传 + remux | 现实片源形态 |
| 用户系统 | 无 | 匿名账号 + JWT | 主控迁移、凭证归属需要 |
| 房间权限 | 无 | 密码 / 审批 / 权限矩阵 | 防撞房、防陌生人 |
| 语音起步 | P2P + Coturn | LiveKit Cloud | 零运维 |
| 事件字段 | 示例级 | 完整表 + seq 幂等 | 实现需要 |
| 阶段 0 | 无 | 基础设施验证 | 先打穿致命坑 |

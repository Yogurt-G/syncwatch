# 同映 · 好友同步观影（Web 端）

和好友一起同步看电影：同步播放/暂停/拖动、文字聊天、语音通话、外挂字幕、弹幕。片源放在你自己的 WebDAV（Alist / OpenList / 群晖 / Nextcloud），后端只做网关转发与按需转封装，不经第三方网盘。

## 功能

- **单房间模式**：打开网址即进入，人人可播放/暂停/拖动/换片；「邀请好友」就是把网址发出去。片源由服务端 `.env` 的 `WEBDAV_*` 统一指定，前端没有也不需要 WebDAV 设置。
- **同步播放**：按服务器时钟虚拟播放，没人在线也会继续走；误差 <1.5s 不干预，1.5–4s 变速追平，>4s 才跳帧。
- **格式**：MP4/MOV 探测编码，浏览器能解的直出；MKV / HEVC / 多音轨 / 内嵌字幕走 ffmpeg 边封装边播（HLS，多音轨 + WebVTT 字幕轨），浏览器解不了的编码可一键转码 720p。
- **Safari 原生 HLS**：Mac/iPad 自动用系统播放器（AVFoundation 硬解），字幕列表自动补 `X-TIMESTAMP-MAP`，切音轨带音频自检；音轨全房间同步切换（后进来的人自动跟到当前音轨）。
- **外挂字幕**：从网盘选 srt/ass/vtt，浏览器自绘，可调提前/延后 0.5s。
- **弹幕**：从网盘选弹弹play 导出的 `.xml`，支持滚动/顶部/底部/逆向、轨道防重叠、开关。
- **角色座位**：4 个预设角色（呆瓜🤪 / 冰箱太毒🧊 / q+1➕ / 马德堡🐴），后进者可顶替。
- **语音**（可选）：接入 LiveKit，需要 HTTPS。

## 架构

```
浏览器 (Vue 3 + hls.js / Safari 原生 HLS + Socket.IO)
   │  /api  /socket.io        控制事件、聊天、信令
   │  /m/<签名token>          媒体流（MP4 直通 Range 透传；MKV → ffmpeg remux 成 HLS 多音轨+字幕）
   │  /s/ /d/                 外挂字幕（转 VTT）、弹幕（JSON）
   ▼
nginx :80  ──▶  Node 22 / Fastify :3000  ──▶  WebDAV（凭证 AES-GCM 加密存 SQLite）
                  ├ SQLite（用户/房间/状态/消息/会话）
                  └ LiveKit（可选语音，需 HTTPS）
```

| 目录 | 说明 |
|---|---|
| `server/` | Fastify + Socket.IO + better-sqlite3 + ffmpeg remux（TypeScript） |
| `web/` | Vue 3 + Vite + Pinia + vue-router + hls.js + livekit-client |
| `deploy/nginx/` `deploy/systemd/` | 裸机部署的 nginx 站点配置与 systemd 单元 |
| `deploy/deploy.sh` | 服务器端一键部署/更新脚本 |
| `deploy/caddy/`, `docker-compose.yml` | Docker 版部署（备用，未经充分验证） |

## 本地开发

```bash
# 后端（需要 ffmpeg/ffprobe 在 PATH）
cd server && npm i && cp .env.example .env && npm run dev   # http://localhost:3000
# 前端
cd web && npm i && npm run dev                                # http://localhost:5173（已代理 /api /m /s /d /socket.io）
# 集成测试（含 MKV→HLS 双音轨+字幕 remux）
cd server && npm test
```

## 服务器部署

要求：任意 Linux 服务器（脚本按 Ubuntu 22.04/24.04 编写），Node 22，ffmpeg，nginx，2 核 / 2G 内存起步。

```bash
# 本机：同步代码（首次先在服务器建好 /opt/syncwatch/server/.env）
rsync -az --exclude node_modules --exclude dist --exclude data --exclude .env \
  server web deploy root@你的服务器:/opt/syncwatch/
ssh root@你的服务器 'bash /opt/syncwatch/deploy/deploy.sh'
```

`deploy.sh` 会构建前后端、安装 systemd + nginx、重启并等待 `/health` 就绪。

常用运维：

```bash
systemctl status syncwatch          # 后端状态
journalctl -u syncwatch -f          # 实时日志（remux 日志前缀 [remux]）
systemctl restart syncwatch         # 重启（改 server/.env 后需要）
vim /opt/syncwatch/server/.env      # 配置
```

## 配置项（`server/.env`）

| 变量 | 说明 |
|---|---|
| `PORT` | 服务端口，默认 3000 |
| `PUBLIC_URL` | 站点公网地址，生成链接用；有域名后改成 `https://域名` |
| `SECRET_KEY` | 会话签名 + WebDAV 凭证加密主密钥，**必须显式设置且勿更换**（换了旧凭证解不开） |
| `DATA_DIR` | SQLite 与 remux 临时分片目录 |
| `FFMPEG_BIN` / `FFPROBE_BIN` | ffmpeg 路径。带字幕的 MKV 转封装建议 ffmpeg ≥ 7（6.1 在 `var_stream_map` + 字幕组时段错误） |
| `WEBDAV_URL` / `WEBDAV_USERNAME` / `WEBDAV_PASSWORD` | 全局片源（单房间模式）。留空则退回「每个用户在前端自己配 WebDAV」的多房间模式 |
| `REMUX_IDLE_SEC` | 转封装会话空闲回收时间，默认 600 |
| `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | 语音，可选，需 HTTPS |

## HTTPS / 语音

浏览器在 HTTP 页面禁止麦克风，所以语音需要 HTTPS：

1. 域名 A 记录指向服务器，防火墙放行 80/443。
2. `apt-get install -y certbot python3-certbot-nginx && certbot --nginx -d 你的域名`。
3. `server/.env` 把 `PUBLIC_URL` 改为 `https://你的域名`，`systemctl restart syncwatch`。
4. 在 https://cloud.livekit.io 免费建项目，把 URL / API Key / Secret 填进 `.env` 后重启。

## 已知限制

- 转封装是边转边播：MKV 点播后进度条长度随 ffmpeg 处理进度增长（约 20× 实时）；拖到尚未转出的位置会停住，等几秒再播放即可。
- `-c:v copy` 的分片长度受源文件关键帧间隔限制（GOP 10s 就是 10s 一片），后进入的人起播前要下完起点那一整片。
- 内嵌字幕只支持文本字幕（srt/ass/subrip）；蓝光 PGS 图形字幕无法转成文字，请用外挂字幕或转码烧录。
- 带宽：视频经服务器中转，服务器出网带宽即上限（1080p 约 2–4 GB/小时/人）。
- 1.6G 内存机器同时 2–3 个转封装会话为宜；实时转码 720p 同一时间只能跑一路。
- 浏览器硬解能力决定 HEVC / 4K 是否流畅；Safari 最佳，Windows 端 HEVC 10bit HDR 多数解不了，用「转码 720p 重试」。

## License

MIT

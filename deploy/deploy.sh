#!/usr/bin/env bash
# 同映 一键部署/更新脚本（在服务器上执行：bash deploy/deploy.sh）
# 首次运行会：建用户、装 systemd + nginx、生成 .env；之后运行只更新代码并重启。
set -euo pipefail
ROOT=/opt/syncwatch
cd "$ROOT"

if [ ! -f server/.env ]; then
  echo "==> 生成 server/.env"
  SECRET=$(openssl rand -hex 32)
  # 公网地址：先问公网 IP 服务，失败则退回本机网卡地址
  IP=$(curl -s --max-time 5 ifconfig.me || hostname -I | awk '{print $1}')
  cat > server/.env <<EOF
PORT=3000
PUBLIC_URL=http://${IP}
DATA_DIR=./data
SECRET_KEY=${SECRET}
REMUX_IDLE_SEC=600
# LiveKit 语音（可选，HTTPS 站点才可用麦克风）
LIVEKIT_URL=
LIVEKIT_API_KEY=
LIVEKIT_API_SECRET=
EOF
  chmod 600 server/.env
fi

# 后端代码指纹：没变就不重编、不重启，避免把正在进行的转封装会话杀掉（只更新前端时走这条路）
SERVER_SUM=$(cd "$ROOT" && find server/src server/package.json server/tsconfig.json -type f 2>/dev/null | sort | xargs sha256sum | sha256sum | cut -c1-16)
PREV_SUM=$(cat "$ROOT/.server.sum" 2>/dev/null || echo "")
SERVER_CHANGED=0
[ "$SERVER_SUM" != "$PREV_SUM" ] && SERVER_CHANGED=1

echo "==> 构建"
if [ "$SERVER_CHANGED" = 1 ]; then cd "$ROOT/server" && npm run build; else echo "后端代码未变，跳过 server 构建与重启"; fi
cd "$ROOT/web" && npm run build
cd "$ROOT"

echo "==> 安装 systemd / nginx"
id syncwatch >/dev/null 2>&1 || useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin syncwatch
# rsync/scp 可能带来 700 的目录（mac 默认 umask），服务用户与 nginx 需要可读
chmod 755 "$ROOT" "$ROOT/server" "$ROOT/web"
chmod -R o+rX "$ROOT/server/dist" "$ROOT/server/node_modules" "$ROOT/web/dist"
mkdir -p server/data && chown -R syncwatch:syncwatch server/data server/.env && chmod 700 server/data
cp deploy/systemd/syncwatch.service /etc/systemd/system/syncwatch.service
cp deploy/nginx/syncwatch.conf /etc/nginx/sites-available/syncwatch.conf
ln -sf /etc/nginx/sites-available/syncwatch.conf /etc/nginx/sites-enabled/syncwatch.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl daemon-reload
systemctl enable --now syncwatch
if [ "$SERVER_CHANGED" = 1 ]; then
  systemctl restart syncwatch
  echo "$SERVER_SUM" > "$ROOT/.server.sum"
fi
systemctl enable --now nginx
systemctl reload nginx

echo "==> 等待后端就绪"
for i in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:3000/health >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:3000/health && echo
echo "==> 完成。打开 $(grep PUBLIC_URL server/.env | cut -d= -f2) 访问。"

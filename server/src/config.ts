import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

// 极简 .env 加载（不覆盖已有环境变量）
function loadEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnv(path.resolve(process.cwd(), '.env'));

const port = Number(process.env.PORT || 3000);
const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR || './data');
const remuxDir = path.join(dataDir, 'remux');
fs.mkdirSync(remuxDir, { recursive: true });

let secretKey = process.env.SECRET_KEY || '';
let ephemeralSecret = false;
if (!secretKey) {
  secretKey = crypto.randomBytes(32).toString('hex');
  ephemeralSecret = true;
}

function binAvailable(bin: string): boolean {
  const r = spawnSync(bin, ['-version'], { stdio: 'ignore' });
  return r.status === 0;
}

const ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg';
const ffprobeBin = process.env.FFPROBE_BIN || 'ffprobe';

export const config = {
  port,
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:5173`).replace(/\/$/, ''),

  // 全局 WebDAV（单房间模式）：配置后所有用户共用，无需在前端设置
  globalWebdav: process.env.WEBDAV_URL
    ? { url: process.env.WEBDAV_URL.trim().replace(/\/+$/, ''), username: process.env.WEBDAV_USERNAME || '', password: process.env.WEBDAV_PASSWORD || '' }
    : null,
  dataDir,
  remuxDir,
  secretKey,
  ephemeralSecret,
  ffmpegBin,
  ffprobeBin,
  ffmpegAvailable: binAvailable(ffmpegBin) && binAvailable(ffprobeBin),
  remuxIdleSec: Number(process.env.REMUX_IDLE_SEC || 600),
  mediaTokenTtlSec: 2 * 60 * 60,
  webdavCacheSec: 60,
  hostTimeoutMs: 15_000,
  heartbeatIntervalMs: 5_000,
  sessionCookie: 'sw_sid',
  sessionTtlDays: 30,
  livekit: {
    url: process.env.LIVEKIT_URL || '',
    apiKey: process.env.LIVEKIT_API_KEY || '',
    apiSecret: process.env.LIVEKIT_API_SECRET || '',
  },
};

export type Config = typeof config;

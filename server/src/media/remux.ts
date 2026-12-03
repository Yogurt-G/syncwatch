import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { randomId } from '../crypto';
import { AppError } from '../types';
import { authHeader, buildUrl, type WebdavCredentials } from '../webdav';

export interface RemuxSession {
  sourceId: string;
  dir: string;
  masterName: string;
  proc?: ChildProcess;
  startedAt: number;
  lastAccess: number;
  ready: boolean;
  error?: string;
  audioTracks: number;
  subtitleTracks: number;
  /** 视频实时转码为 H.264 720p（源编码浏览器不支持） */
  videoTranscode: boolean;
  duration?: number;
  /** 所属房间，用于拉流中断时向房间广播提示 */
  roomId?: string;
  /** ffmpeg 已退出且判定为异常结束 */
  failed?: boolean;
  /** ffmpeg 正常跑完，播放列表已写 ENDLIST（可安全地当点播用） */
  done?: boolean;
  /** 首个媒体分片的最小 PTS（90kHz），用于给字幕列表补 X-TIMESTAMP-MAP；缓存避免重复 ffprobe */
  subMpegTs?: number;
}

/** 拉流异常结束时通知房间（在 routes 里注册） */
type FailListener = (session: RemuxSession, message: string) => void;
let failListener: FailListener | undefined;
export function onRemuxFailed(fn: FailListener) {
  failListener = fn;
}

/** 转封装正常完成时通知房间（iOS 原生播放器要等到 ENDLIST 才能切过去） */
type DoneListener = (session: RemuxSession) => void;
let doneListener: DoneListener | undefined;
export function onRemuxDone(fn: DoneListener) {
  doneListener = fn;
}

/** 统计播放列表里已生成的时长（秒） */
function playlistDuration(file: string): number {
  try {
    const m3u8 = fs.readFileSync(file, 'utf8');
    let total = 0;
    for (const m of m3u8.matchAll(/#EXTINF:([\d.]+)/g)) total += Number(m[1]);
    return total;
  } catch {
    return 0;
  }
}

const sessions = new Map<string, RemuxSession>();
const COPY_AUDIO = new Set(['aac', 'mp3', 'opus']);
const TEXT_SUBS = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'srt', 'text']);

interface ProbeStream {
  index: number;
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  bit_rate?: string;
  pix_fmt?: string;
  tags?: { language?: string; title?: string };
}

export interface ProbeResult {
  streams: ProbeStream[];
  format: { duration?: string; bit_rate?: string };
}

export function runProbe(c: WebdavCredentials, p: string): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-headers', `Authorization: ${authHeader(c)}\r\n`, '-show_streams', '-show_format', '-of', 'json', buildUrl(c, p)];
    const proc = spawn(config.ffprobeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new AppError(504, 'ffprobe 超时'));
    }, 60_000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new AppError(502, `ffprobe 失败：${err.trim().slice(0, 200) || code}`));
      try {
        resolve(JSON.parse(out) as ProbeResult);
      } catch {
        reject(new AppError(502, 'ffprobe 输出解析失败'));
      }
    });
    proc.on('error', (e) => reject(new AppError(503, `无法执行 ffprobe：${e.message}`)));
  });
}

function videoCodecString(name: string, transcoded: boolean): string {
  if (transcoded) return 'avc1.64001f';
  switch (name) {
    case 'h264': return 'avc1.640028';
    case 'hevc': return 'hvc1.1.6.L93.B0';
    case 'vp9': return 'vp09.00.10.08';
    case 'av1': return 'av01.0.08M.08';
    default: return 'avc1.640028';
  }
}

/** 浏览器 MSE 能直接解码的视频编码；其余（MPEG-2 / VC-1 / MPEG-4 / FLV1 …）必须转码 */
const BROWSER_DECODABLE = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
/** 转码目标高度与参数：本机 2 核实测 veryfast 仅 ≈1× 实时会卡，ultrafast ≈1.9× 可用 */
const TRANSCODE_HEIGHT = 720;
const TRANSCODE_BITRATE = 5_000_000;
const TRANSCODE_ARGS = [
  '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
  '-vf', `scale=-2:min(ih\\,${TRANSCODE_HEIGHT})`,
  '-g', '48', '-keyint_min', '48', '-sc_threshold', '0',
];

function audioCodecString(name: string, transcoded: boolean): string {
  if (transcoded) return 'mp4a.40.2';
  switch (name) {
    case 'aac': return 'mp4a.40.2';
    case 'mp3': return 'mp4a.40.34';
    case 'opus': return 'opus';
    default: return 'mp4a.40.2';
  }
}

interface Plan {
  args: string[];
  masterName: string;
  /** 需要我们自己写 master.m3u8（多音轨 / 字幕） */
  customMaster: boolean;
  probe: ProbeResult;
  audio: ProbeStream[];
  subs: ProbeStream[];
  audioTranscoded: boolean[];
  /** 视频是否实时转码为 H.264（源编码浏览器解不了，或用户强制） */
  videoTranscode: boolean;
}

function buildPlan(c: WebdavCredentials, srcPath: string, dir: string, probe: ProbeResult, forceTranscode: boolean): Plan {
  const video = probe.streams.find((s) => s.codec_type === 'video');
  if (!video) throw new AppError(400, '文件中没有视频流');
  const audio = probe.streams.filter((s) => s.codec_type === 'audio');
  // 只封装一条文本字幕（hls muxer 每个变体只支持一条字幕轨，多映射会让 ffmpeg 崩溃），按语言优先级挑：中文 > 英文 > 其它
  const subRank = (s: ProbeStream): number => {
    const tag = `${s.tags?.language || ''} ${s.tags?.title || ''}`.toLowerCase();
    if (/zh|chi|zho|中文|简体|繁体|chs|cht|sc|tc/.test(tag) && !/spa|spanish|esp/.test(tag)) return 0;
    if (/en[gi]|eng|english|英/.test(tag)) return 1;
    return 2;
  };
  const subs = probe.streams
    .filter((s) => s.codec_type === 'subtitle' && TEXT_SUBS.has(s.codec_name))
    .sort((a, b) => subRank(a) - subRank(b) || a.index - b.index)
    .slice(0, 1);
  const videoTranscode = forceTranscode || !BROWSER_DECODABLE.has(video.codec_name);

  // 上游（OpenList→网盘）偶发断流：自动重连、30s 无数据判定超时，避免 ffmpeg 静默退出
  const inputOpts = ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4', '-rw_timeout', '30000000'];
  const args: string[] = ['-nostdin', '-loglevel', 'error', ...inputOpts, '-headers', `Authorization: ${authHeader(c)}\r\n`, '-i', buildUrl(c, srcPath), '-map', `0:${video.index}`];
  if (videoTranscode) args.push(...TRANSCODE_ARGS);
  else args.push('-c:v', 'copy');

  const audioTranscoded: boolean[] = [];
  audio.forEach((a, i) => {
    args.push('-map', `0:${a.index}`);
    if (COPY_AUDIO.has(a.codec_name)) {
      audioTranscoded.push(false);
      args.push(`-c:a:${i}`, 'copy');
    } else {
      audioTranscoded.push(true);
      args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, '192k', `-ac:a:${i}`, '2');
    }
  });
  subs.forEach((s, i) => args.push('-map', `0:${s.index}`, `-c:s:${i}`, 'webvtt'));

  const hls = ['-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_segment_type', 'mpegts', '-hls_playlist_type', 'event'];

  // 单音轨且无字幕：直接输出含音轨的 master.m3u8
  if (audio.length <= 1 && subs.length === 0) {
    args.push(...hls, '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'), path.join(dir, 'master.m3u8'));
    return { args, masterName: 'master.m3u8', customMaster: false, probe, audio, subs, audioTranscoded, videoTranscode };
  }

  // 多音轨 / 字幕：主变体 = 视频(+字幕)，每条音轨独立变体；master 由我们生成
  // 注意 var_stream_map 以空格分组，name/language 不能含空格或中文
  const groups = [`v:0${subs.length ? ',s:0' : ''},name:main`];
  audio.forEach((_a, i) => groups.push(`a:${i},name:audio${i}`));
  args.push(...hls, '-var_stream_map', groups.join(' '), '-master_pl_name', 'ff_master.m3u8', '-hls_segment_filename', path.join(dir, '%v_%05d.ts'), path.join(dir, '%v.m3u8'));
  return { args, masterName: 'master.m3u8', customMaster: true, probe, audio, subs, audioTranscoded, videoTranscode };
}

/** 根据 ffprobe 结果生成带 EXT-X-MEDIA 的 master.m3u8 */
function writeMaster(session: RemuxSession, plan: Plan) {
  const video = plan.probe.streams.find((s) => s.codec_type === 'video')!;
  const vBitrate = plan.videoTranscode ? TRANSCODE_BITRATE : Number(video.bit_rate || 0) || Number(plan.probe.format.bit_rate || 0) || 4_000_000;
  const aBitrate = plan.audio.map((a, i) => (plan.audioTranscoded[i] ? 192_000 : Number(a.bit_rate || 0) || 128_000));
  const bandwidth = Math.round((vBitrate + Math.max(0, ...aBitrate)) * 1.1);
  const codecs = [videoCodecString(video.codec_name, plan.videoTranscode), ...plan.audio.map((a, i) => audioCodecString(a.codec_name, plan.audioTranscoded[i]))];

  const lines = ['#EXTM3U', '#EXT-X-VERSION:6'];
  plan.audio.forEach((a, i) => {
    const name = (a.tags?.title || `音轨 ${i + 1}`).replace(/"/g, "'");
    const lang = (a.tags?.language || 'und').slice(0, 3).replace(/[^a-zA-Z]/g, '') || 'und';
    lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${name}",LANGUAGE="${lang}"${i === 0 ? ',DEFAULT=YES,AUTOSELECT=YES' : ''},URI="audio${i}.m3u8"`);
  });
  plan.subs.forEach((_s, i) => {
    if (i > 0) return; // 多字幕轨时只暴露第一条（ffmpeg 把全部字幕混进同一 vtt 列表）
    const lang = (_s.tags?.language || 'und').slice(0, 3).replace(/[^a-zA-Z]/g, '') || 'und';
    lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="字幕 1",LANGUAGE="${lang}",DEFAULT=YES,AUTOSELECT=YES,URI="main_vtt.m3u8"`);
  });
  let res = '';
  if (video.width && video.height) {
    const h = plan.videoTranscode ? Math.min(video.height, TRANSCODE_HEIGHT) : video.height;
    const w = Math.round((video.width * h) / video.height / 2) * 2;
    res = `,RESOLUTION=${w}x${h}`;
  }
  const audioAttr = plan.audio.length ? ',AUDIO="audio"' : '';
  const subsAttr = plan.subs.length ? ',SUBTITLES="subs"' : '';
  lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},AVERAGE-BANDWIDTH=${Math.round(bandwidth / 1.1)}${res},CODECS="${codecs.join(',')}"${audioAttr}${subsAttr}`);
  lines.push(plan.customMaster ? 'main.m3u8' : 'master.m3u8');
  fs.writeFileSync(path.join(session.dir, 'master.m3u8'), lines.join('\n') + '\n');
}

function waitFor(cond: () => boolean, session: RemuxSession): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (session.error) return reject(new AppError(502, `ffmpeg 失败：${session.error}`));
      if (cond()) return resolve();
      if (Date.now() - started > 90_000) return reject(new AppError(504, 'ffmpeg 启动超时'));
      setTimeout(tick, 400);
    };
    tick();
  });
}

export function getSession(sourceId: string): RemuxSession | undefined {
  const hit = sessions.get(sourceId);
  if (hit) return hit;
  // 服务重启后内存会话丢失：磁盘上已写完 ENDLIST 的目录直接复用，正在看的片不用重选
  if (!/^[\w-]{6,32}$/.test(sourceId)) return undefined;
  const dir = path.join(config.remuxDir, sourceId);
  const master = path.join(dir, 'master.m3u8');
  let text = '';
  try {
    text = fs.readFileSync(master, 'utf8');
  } catch {
    return undefined;
  }
  if (!text.includes('#EXT-X-ENDLIST')) return undefined;
  const count = (type: string) => (text.match(new RegExp(`#EXT-X-MEDIA:TYPE=${type}`, 'g')) || []).length;
  const session: RemuxSession = {
    sourceId,
    dir,
    masterName: 'master.m3u8',
    startedAt: Date.now(),
    lastAccess: Date.now(),
    ready: true,
    done: true,
    audioTracks: count('AUDIO'),
    subtitleTracks: count('SUBTITLES'),
    videoTranscode: false,
  };
  sessions.set(sourceId, session);
  return session;
}

export function touchSession(sourceId: string) {
  const s = sessions.get(sourceId);
  if (s) s.lastAccess = Date.now();
}

export async function ensureRemux(c: WebdavCredentials, srcPath: string, opts: { transcode?: boolean; roomId?: string } = {}): Promise<RemuxSession> {
  if (!config.ffmpegAvailable) {
    throw new AppError(503, `服务器未安装 ffmpeg（${config.ffmpegBin}），无法转封装。请安装后重启，或在切源时选择"直出"。`);
  }
  const probe = await runProbe(c, srcPath);
  const duration = probe.format.duration ? Number(probe.format.duration) : undefined;
  const willTranscode = !!opts.transcode || !BROWSER_DECODABLE.has(probe.streams.find((s) => s.codec_type === 'video')?.codec_name ?? '');
  if (willTranscode) {
    // 2 核机器跑一路转码已接近满载，同时只允许一路
    for (const s of sessions.values()) {
      if (s.videoTranscode && s.proc) throw new AppError(503, '服务器正在转码另一部影片（这台机器只能同时跑一路），等它结束或换一部 H.264 的片子');
    }
  }

  const sourceId = randomId(12);
  const dir = path.join(config.remuxDir, sourceId);
  fs.mkdirSync(dir, { recursive: true });

  const plan = buildPlan(c, srcPath, dir, probe, !!opts.transcode);
  const session: RemuxSession = {
    sourceId,
    dir,
    masterName: plan.masterName,
    startedAt: Date.now(),
    lastAccess: Date.now(),
    ready: false,
    audioTracks: plan.audio.length,
    subtitleTracks: plan.subs.length,
    videoTranscode: plan.videoTranscode,
    duration,
    roomId: opts.roomId,
  };
  const proc = spawn(config.ffmpegBin, plan.args, { stdio: ['ignore', 'ignore', 'pipe'] });
  session.proc = proc;
  let stderr = '';
  proc.stderr?.on('data', (d) => (stderr += d.toString()));
  proc.on('error', (e) => (session.error = e.message));
  proc.on('close', (code, signal) => {
    session.proc = undefined;
    const errTail = stderr.trim().slice(-400);
    const produced = playlistDuration(path.join(dir, plan.customMaster ? 'main.m3u8' : 'master.m3u8'));
    if (code !== 0 && code !== null) {
      session.error = errTail || `exit ${code}`;
    } else if (duration && produced < duration * 0.97) {
      // 上游提前断流时 ffmpeg 会把它当正常结束（exit 0 并写 ENDLIST），这里按已生成时长识别
      session.error = `上游拉流提前中断（已生成 ${Math.round(produced)}s / 共 ${Math.round(duration)}s）${errTail ? '：' + errTail : ''}`;
    }
    if (session.error) {
      session.failed = true;
      console.warn(`[remux] ${sourceId} 异常结束 code=${code} signal=${signal} produced=${Math.round(produced)}s duration=${duration ? Math.round(duration) : '?'}s: ${session.error}`);
      if (session.ready) failListener?.(session, `片源拉流中断：${session.error}。请重新选择片源`);
    } else {
      session.done = true;
      console.log(`[remux] ${sourceId} 正常结束 produced=${Math.round(produced)}s`);
      if (session.ready) doneListener?.(session);
    }
  });
  sessions.set(sourceId, session);

  if (plan.customMaster) {
    // 主变体与全部音轨变体的播放列表都出现后再写 master，避免 hls.js 首次拉取 404
    await waitFor(() => fs.existsSync(path.join(dir, 'main.m3u8')) && plan.audio.every((_a, i) => fs.existsSync(path.join(dir, `audio${i}.m3u8`))), session);
    if (session.error) throw new AppError(502, `ffmpeg 失败：${session.error}`);
    writeMaster(session, plan);
  } else {
    await waitFor(() => fs.existsSync(path.join(session.dir, session.masterName)), session);
  }
  session.ready = true;
  return session;
}

/** 空闲会话回收：终止 ffmpeg、删除分片 */
export function startRemuxCleanup() {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.lastAccess < config.remuxIdleSec * 1000) continue;
      s.proc?.kill('SIGTERM');
      sessions.delete(id);
      fs.rm(s.dir, { recursive: true, force: true }, () => {});
    }
    // 兜底：清理磁盘上残留的目录（进程重启遗留）
    try {
      for (const d of fs.readdirSync(config.remuxDir)) {
        if (sessions.has(d)) continue;
        const p = path.join(config.remuxDir, d);
        try {
          if (now - fs.statSync(p).mtimeMs > config.remuxIdleSec * 1000) fs.rmSync(p, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }, 60_000);
  timer.unref();
}

/** 首个媒体分片的最小 PTS（×90000）。ffmpeg 的 TS 起始 PTS≈1.4s，而 WebVTT 从 0 计时，Safari 原生 HLS 没有 TIMESTAMP-MAP 就会按 PTS 差值提前显示字幕 */
export async function firstSegmentPts(session: RemuxSession): Promise<number | undefined> {
  if (session.subMpegTs !== undefined) return session.subMpegTs;
  let seg = 'main_00000.ts';
  try {
    const main = fs.readFileSync(path.join(session.dir, session.masterName === 'master.m3u8' ? 'main.m3u8' : session.masterName), 'utf8');
    const m = main.match(/^([^#\s]+\.ts)\s*$/m);
    if (m) seg = m[1];
  } catch {
    /* 用默认名 */
  }
  const ts = await new Promise<number | undefined>((resolve) => {
    const proc = spawn(config.ffprobeBin, ['-v', 'error', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', path.join(session.dir, seg)]);
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.on('error', () => resolve(undefined));
    proc.on('close', () => {
      const vals = out.split('\n').map((l) => l.trim()).filter((l) => l && l !== 'N/A').map(Number).filter((n) => Number.isFinite(n));
      resolve(vals.length ? Math.min(...vals) : undefined);
    });
  });
  if (ts === undefined) return undefined;
  session.subMpegTs = Math.round(ts * 90000);
  return session.subMpegTs;
}

export function resolveSegment(session: RemuxSession, file: string): string | null {
  // 仅允许访问本会话目录内的 HLS 文件
  if (!/^[\w.-]+\.(m3u8|ts|m4s|mp4|vtt)$/.test(file)) return null;
  const full = path.resolve(session.dir, file);
  if (!full.startsWith(path.resolve(session.dir) + path.sep)) return null;
  return fs.existsSync(full) ? full : null;
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config';
import { AppError } from '../types';
import { authHeader, buildUrl, type WebdavCredentials } from '../webdav';

const SUBTITLE_EXT = new Set(['.srt', '.ass', '.ssa', '.vtt']);

export function isSubtitleFile(p: string): boolean {
  return SUBTITLE_EXT.has(path.extname(p).toLowerCase());
}

/** 字幕文件编码探测：UTF-16 BOM → UTF-8（严格）→ GB18030（国内字幕常见 GBK） */
function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('gb18030').decode(buf);
  }
}

const cache = new Map<string, { vtt: string; at: number }>();

/** 从 WebDAV 拉字幕并统一转成 WebVTT（srt/ass/ssa 走 ffmpeg），结果缓存 1 小时 */
export async function fetchSubtitleVtt(c: WebdavCredentials, p: string): Promise<string> {
  const hit = cache.get(p);
  if (hit && Date.now() - hit.at < 3600_000) return hit.vtt;

  const res = await fetch(buildUrl(c, p), { headers: { Authorization: authHeader(c) }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new AppError(res.status === 404 ? 404 : 502, `字幕文件读取失败（WebDAV ${res.status}）`);
  const text = decodeText(Buffer.from(await res.arrayBuffer()));

  let vtt: string;
  if (path.extname(p).toLowerCase() === '.vtt') {
    const body = text.replace(/^\uFEFF/, '');
    vtt = body.trimStart().startsWith('WEBVTT') ? body : `WEBVTT\n\n${body}`;
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-sub-'));
    try {
      const input = path.join(dir, `in${path.extname(p).toLowerCase()}`);
      const output = path.join(dir, 'out.vtt');
      fs.writeFileSync(input, text, 'utf8');
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(config.ffmpegBin, ['-y', '-loglevel', 'error', '-i', input, '-f', 'webvtt', output]);
        proc.on('error', reject);
        proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg 退出码 ${code}`))));
      });
      vtt = fs.readFileSync(output, 'utf8');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (!vtt.trimStart().startsWith('WEBVTT')) throw new AppError(422, '字幕格式转换失败');
  cache.set(p, { vtt, at: Date.now() });
  return vtt;
}

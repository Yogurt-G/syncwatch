import { AppError } from '../types';
import { authHeader, buildUrl, type WebdavCredentials } from '../webdav';

/** 弹幕文件只认 Bilibili / 弹弹play 通用的 <d p="...">文本</d> XML 格式 */
export function isDanmakuFile(p: string): boolean {
  return p.toLowerCase().endsWith('.xml');
}

export interface DanmakuItem {
  /** 出现时间（秒） */
  t: number;
  /** 1/2/3 滚动，4 底部，5 顶部，6 逆向，7 特殊 → 统一按滚动处理 */
  m: 1 | 4 | 5 | 6;
  /** 25 = 默认字号 */
  s: number;
  /** 十进制 RGB，16777215 = 白 */
  c: number;
  x: string;
}

/** 文件编码探测：UTF-16 BOM → UTF-8（严格）→ GB18030 */
function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('gb18030').decode(buf);
  }
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
}

/** 去掉弹弹play/B 站里的 [emot]…[/emot]、{\\...} 之类标记，只留纯文本 */
function cleanText(s: string): string {
  return s.replace(/\[\/?[a-z]+[^\]]*\]/gi, '').replace(/\{[^}]*\}/g, '').trim();
}

/** 解析 Bilibili/弹弹play XML；p="时间,模式,字号,颜色,发送时间,弹幕池,发送者id,弹幕id" */
export function parseDanmakuXml(text: string): DanmakuItem[] {
  const out: DanmakuItem[] = [];
  const re = /<d\s+p="([^"]*)"\s*>([\s\S]*?)<\/d>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const f = m[1].split(',');
    const t = Number(f[0]);
    if (!Number.isFinite(t) || t < 0) continue;
    const rawMode = Number(f[1]) || 1;
    const mode: DanmakuItem['m'] = rawMode === 4 || rawMode === 5 || rawMode === 6 ? rawMode : 1;
    const x = cleanText(decodeEntities(m[2]));
    if (!x) continue;
    out.push({ t, m: mode, s: Number(f[2]) || 25, c: Number(f[3]) || 16777215, x });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

const cache = new Map<string, { items: DanmakuItem[]; at: number }>();

/** 从 WebDAV 拉弹幕 XML 并解析为紧凑 JSON，缓存 1 小时 */
export async function fetchDanmaku(c: WebdavCredentials, p: string): Promise<DanmakuItem[]> {
  const hit = cache.get(p);
  if (hit && Date.now() - hit.at < 3600_000) return hit.items;

  const res = await fetch(buildUrl(c, p), { headers: { Authorization: authHeader(c) }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new AppError(res.status === 404 ? 404 : 502, `弹幕文件读取失败（WebDAV ${res.status}）`);
  const items = parseDanmakuXml(decodeText(Buffer.from(await res.arrayBuffer())));
  cache.set(p, { items, at: Date.now() });
  return items;
}

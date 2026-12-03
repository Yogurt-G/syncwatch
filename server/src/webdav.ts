import { AppError } from './types';
import { config } from './config';
import type { WebdavConfigRow } from './types';
import { decrypt } from './crypto';

export interface WebdavCredentials {
  url: string;
  username: string;
  password: string;
}

export interface WebdavEntry {
  name: string;
  path: string; // 以 / 开头、不以 / 结尾的目录内相对路径
  isDir: boolean;
  size: number;
  mtime: number;
}

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.ts', '.m2ts', '.avi', '.flv', '.wmv', '.mpg', '.mpeg', '.m3u8', '.strm']);

export function isVideoFile(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && VIDEO_EXT.has(name.slice(dot).toLowerCase());
}

export function credsFromRow(row: WebdavConfigRow): WebdavCredentials {
  let password = '';
  if (row.password_enc) {
    try {
      password = decrypt(row.password_enc);
    } catch {
      password = '';
    }
  }
  return { url: row.url.replace(/\/+$/, ''), username: row.username, password };
}

export function authHeader(c: WebdavCredentials): string {
  return 'Basic ' + Buffer.from(`${c.username}:${c.password}`).toString('base64');
}

/** 把目录路径与文件名拼成 WebDAV URL（逐段编码） */
export function buildUrl(c: WebdavCredentials, path: string): string {
  const clean = path.replace(/^\/+/, '');
  const encoded = clean
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');
  return encoded ? `${c.url}/${encoded}` : c.url;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

/** 从服务器返回的 href 中提取相对于 WebDAV 根的路径 */
function hrefToPath(c: WebdavCredentials, hrefRaw: string): string {
  let href = decodeXml(hrefRaw);
  try {
    href = decodeURIComponent(href);
  } catch {
    /* keep raw */
  }
  // 去掉 scheme://host 前缀
  const m = href.match(/^[a-z]+:\/\/[^/]+(\/.*)$/i);
  if (m) href = m[1];
  // 去掉 WebDAV 根路径前缀（如 /dav）
  try {
    const rootPath = new URL(c.url).pathname.replace(/\/+$/, '');
    if (rootPath && href.startsWith(rootPath)) href = href.slice(rootPath.length);
  } catch {
    /* ignore */
  }
  return href.replace(/\/+$/, '') || '/';
}

function extract(block: string, tag: string): string | null {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`);
  const m = block.match(re);
  return m ? m[1].trim() : null;
}

export function parsePropfind(xml: string, c: WebdavCredentials, requestPath: string): WebdavEntry[] {
  const out: WebdavEntry[] = [];
  const responseRe = /<(?:[\w-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?response>/g;
  const normalizedReq = requestPath.replace(/\/+$/, '') || '/';
  let m: RegExpExecArray | null;
  while ((m = responseRe.exec(xml))) {
    const block = m[1];
    const href = extract(block, 'href');
    if (!href) continue;
    const p = hrefToPath(c, href);
    if (p === normalizedReq) continue; // 跳过目录自身
    // 兼容 <D:collection/>、<D:collection xmlns:D="DAV:"/>、<collection></collection>
    const isDir = /<(?:[\w-]+:)?collection(?:\s[^>]*)?>/.test(block);
    const sizeStr = extract(block, 'getcontentlength');
    const mtimeStr = extract(block, 'getlastmodified');
    const name = p.split('/').pop() || p;
    out.push({
      name,
      path: p,
      isDir,
      size: sizeStr ? Number(sizeStr) || 0 : 0,
      mtime: mtimeStr ? Date.parse(mtimeStr) || 0 : 0,
    });
  }
  return out;
}

// ---------- 目录缓存 ----------
const cache = new Map<string, { expires: number; data: WebdavEntry[] }>();

export function clearWebdavCache() {
  cache.clear();
}

export async function listDirectory(c: WebdavCredentials, path: string): Promise<WebdavEntry[]> {
  const key = `${c.url}|${path}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.data;

  const url = buildUrl(c, path);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PROPFIND',
      headers: { Depth: '1', Authorization: authHeader(c) },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new AppError(502, `无法连接 WebDAV 服务器：${(e as Error).message}`);
  }
  if (res.status === 401) throw new AppError(401, 'WebDAV 认证失败，请检查账号密码');
  if (res.status === 404) throw new AppError(404, `目录不存在：${path}`);
  if (!res.ok) throw new AppError(502, `WebDAV 返回 ${res.status}`);

  const xml = await res.text();
  const entries = parsePropfind(xml, c, path).sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
  cache.set(key, { expires: Date.now() + config.webdavCacheSec * 1000, data: entries });
  return entries;
}

export async function probeWebdav(c: WebdavCredentials): Promise<{ ok: boolean; message?: string }> {
  try {
    await fetch(buildUrl(c, '/'), {
      method: 'PROPFIND',
      headers: { Depth: '0', Authorization: authHeader(c) },
      signal: AbortSignal.timeout(10_000),
    }).then((r) => {
      if (r.status === 401) throw new AppError(401, '认证失败');
      if (!r.ok && r.status !== 207) throw new AppError(502, `服务器返回 ${r.status}`);
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

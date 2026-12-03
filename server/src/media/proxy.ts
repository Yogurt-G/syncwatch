import type { FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { authHeader, buildUrl, type WebdavCredentials } from '../webdav';

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

/** 把客户端的 Range 请求原样转给 WebDAV，并以流式回传（不缓冲整个文件） */
export async function proxyStream(req: FastifyRequest, reply: FastifyReply, c: WebdavCredentials, path: string) {
  const headers: Record<string, string> = { Authorization: authHeader(c) };
  if (typeof req.headers.range === 'string') headers.Range = req.headers.range;

  // 超时只约束"建立连接 + 拿到响应头"这一段；响应头到了就撤掉计时器。
  // 不能用 AbortSignal.timeout()：它会在 30s 后连正在传输的 body 一起掐断，导致浏览器缓冲耗尽转圈。
  const ac = new AbortController();
  const connectTimer = setTimeout(() => ac.abort(new Error('上游连接超时')), 30_000);
  req.raw.on('close', () => ac.abort());
  let upstream: Response;
  try {
    upstream = await fetch(buildUrl(c, path), { headers, signal: ac.signal });
  } finally {
    clearTimeout(connectTimer);
  }
  if (!upstream.ok && upstream.status !== 206) {
    return reply.code(upstream.status === 404 ? 404 : 502).send({ error: `WebDAV 返回 ${upstream.status}` });
  }

  reply.code(upstream.status);
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) reply.header(h, v);
  }
  reply.header('cache-control', 'no-store');

  if (req.method === 'HEAD' || !upstream.body) return reply.send();

  const nodeStream = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
  req.raw.on('close', () => {
    // 客户端中断（拖动进度条会频繁触发）时立即释放上游连接
    nodeStream.destroy();
  });
  return reply.send(nodeStream);
}

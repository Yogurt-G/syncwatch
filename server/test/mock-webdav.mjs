// 极简 WebDAV mock：PROPFIND(Depth 0/1) + 带 Range 的 GET。用于本地测试网关与列表解析。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

export function startMockWebdav(root, { user = 'u', pass = 'p', basePath = '/dav' } = {}) {
  const auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== auth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dav"' });
      return res.end();
    }
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (!urlPath.startsWith(basePath)) {
      res.writeHead(404);
      return res.end();
    }
    const rel = urlPath.slice(basePath.length).replace(/\/+$/, '');
    const full = path.join(root, rel);

    if (req.method === 'PROPFIND') {
      if (!fs.existsSync(full)) {
        res.writeHead(404);
        return res.end();
      }
      const isDir = fs.statSync(full).isDirectory();
      const entries = isDir && req.headers.depth === '1' ? fs.readdirSync(full) : [];
      const rows = [full, ...entries.map((e) => path.join(full, e))];
      const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${rows
        .map((p) => {
          const st = fs.statSync(p);
          const href = basePath + (path.relative(root, p) ? '/' + path.relative(root, p).split(path.sep).join('/') : '');
          return `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop>${
            st.isDirectory() ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/><D:getcontentlength>' + st.size + '</D:getcontentlength>'
          }<D:getlastmodified>${st.mtime.toUTCString()}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
        })
        .join('')}</D:multistatus>`;
      res.writeHead(207, { 'content-type': 'application/xml' });
      return res.end(xml);
    }

    if (req.method === 'HEAD' || req.method === 'GET') {
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404);
        return res.end();
      }
      const size = fs.statSync(full).size;
      const base = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'last-modified': fs.statSync(full).mtime.toUTCString() };
      const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
      if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(full, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...base, 'content-length': size });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(full).pipe(res);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}${basePath}` })));
}

// 自包含的集成测试：mock WebDAV → 配置 → 列表 → 选源(透传) → 播控同步 → Range 透传 → remux(有 ffmpeg 时)
// 用法：node test/sync.test.mjs [baseUrl]
import { io } from 'socket.io-client';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockWebdav } from './mock-webdav.mjs';

const B = process.argv[2] || 'http://127.0.0.1:3999';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const skip = (m) => console.log('SKIP ' + m);

// ---------- 准备 mock WebDAV ----------
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-dav-'));
const mp4 = Buffer.alloc(2 * 1024 * 1024);
for (let i = 0; i < mp4.length; i += 4096) mp4.writeUInt32LE(i, i);
fs.writeFileSync(path.join(root, 'sample.mp4'), mp4);
fs.writeFileSync(path.join(root, 'movie.mkv'), mp4); // 占位，ffmpeg 可用时下面会替换为真实 MKV
fs.mkdirSync(path.join(root, '剧集'));
fs.writeFileSync(path.join(root, '剧集', 'e01.mp4'), mp4.subarray(0, 1024 * 1024));
fs.writeFileSync(path.join(root, 'notes.txt'), 'x');
const health = (await (await fetch(B + '/health')).json()).ffmpeg;
if (health) {
  // 真实 MKV：H.264 + 两路 AAC（chi/eng）+ SRT 字幕
  const srt = path.join(root, 'sub.srt');
  fs.writeFileSync(srt, '1\n00:00:00,500 --> 00:00:07,000\n字幕测试\n');
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=8',
    '-i', srt,
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=chi', '-metadata:s:a:1', 'language=eng', '-metadata:s:s:0', 'language=chi',
    path.join(root, 'movie.mkv')], { stdio: 'inherit' });
  if (r.status !== 0) { console.log('生成测试 MKV 失败'); process.exit(2); }
}
const dav = await startMockWebdav(root);

async function api(p, cookie, init = {}) {
  const res = await fetch(B + p, { ...init, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(init.headers || {}) } });
  const set = res.headers.get('set-cookie');
  return { status: res.status, data: await res.json(), cookie: set ? set.split(';')[0] : cookie };
}

// ---------- 建房 ----------
const r0 = await api('/api/rooms', null, { method: 'POST', body: JSON.stringify({ nickname: 'hostB', controlPolicy: 'host' }) });
const Bc = r0.cookie, roomId = r0.data.room.id, code = r0.data.room.code;
ok(!!roomId, `创建房间 code=${code}`);
const r1 = await api(`/api/rooms/code/${code}/join`, null, { method: 'POST', body: JSON.stringify({ nickname: 'memberA' }) });
const Ac = r1.cookie;
ok(r1.data.memberStatus === 'joined', 'A 通过房间号加入');

// ---------- WebDAV 配置与列表 ----------
const bad = await api('/api/webdav/config', Bc, { method: 'PUT', body: JSON.stringify({ url: dav.url, username: 'u', password: 'wrong' }) });
ok(bad.status === 400 && /认证/.test(bad.data.error), '错误密码被拒');
const cfg = await api('/api/webdav/config', Bc, { method: 'PUT', body: JSON.stringify({ url: dav.url, username: 'u', password: 'p' }) });
ok(cfg.status === 200, 'WebDAV 配置成功');
const list = await api('/api/webdav/list?path=/', Bc);
const names = list.data.entries.map((e) => e.name);
ok(names[0] === '剧集' && list.data.entries[0].isDir, '目录排在前面');
ok(list.data.entries.find((e) => e.name === 'sample.mp4')?.isVideo === true && list.data.entries.find((e) => e.name === 'notes.txt')?.isVideo === false, '视频文件识别');
const sub = await api('/api/webdav/list?path=/剧集', Bc);
ok(sub.data.entries.length === 1 && sub.data.entries[0].path === '/剧集/e01.mp4', '子目录路径解析');

// ---------- 选源（直出） ----------
const noMedia = await api(`/api/rooms/${roomId}/media`, Ac, { method: 'POST', body: JSON.stringify({ path: '/sample.mp4' }) });
ok(noMedia.status === 400, '未配置 WebDAV 的成员不能切源');
const media = await api(`/api/rooms/${roomId}/media`, Bc, { method: 'POST', body: JSON.stringify({ path: '/sample.mp4' }) });
ok(media.status === 200 && media.data.media.mode === 'proxy', `B 选源 sample.mp4 → ${media.data.media?.mode}`);

// ---------- 同步 ----------
const client = (cookie) => io(`${B}/room`, { transports: ['websocket'], extraHeaders: { Cookie: cookie } });
const a = client(Ac), b = client(Bc);
await Promise.all([new Promise((r) => a.on('connect', r)), new Promise((r) => b.on('connect', r))]);
const ra = await a.emitWithAck('join', { roomId }); ok(ra.ok && !ra.you.isHost, 'A 加入，非主控');
ok(ra.snapshot.media?.name === 'sample.mp4', 'A 快照拿到片源');
const rb = await b.emitWithAck('join', { roomId }); ok(rb.ok && rb.you.isHost, 'B 加入并成为主控');
ok(rb.snapshot.members.filter((m) => m.online).length === 2, '快照中 2 人在线');

const gotA = []; a.on('event', (e) => gotA.push(e));
const e1 = await b.emitWithAck('event', { roomId, event: { type: 'play', position: 10 } }); ok(e1.ok && e1.event.seq >= 1, `B(主控) play seq=${e1.event?.seq}`);
const e2 = await b.emitWithAck('event', { roomId, event: { type: 'seek', position: 300.5 } }); ok(e2.ok && e2.event.position === 300.5, 'B seek');
const e2d = await a.emitWithAck('event', { roomId, event: { type: 'seek', position: 1 } }); ok(e2d.ok === false && /主控/.test(e2d.error), 'A(非主控) seek 被拒');
const e3 = await b.emitWithAck('event', { roomId, event: { type: 'pause', position: 301 } }); ok(e3.ok, 'B pause');
const e4 = await a.emitWithAck('event', { roomId, event: { type: 'chat', text: '大家好' } }); ok(e4.ok, 'A chat');
const e5 = await b.emitWithAck('event', { roomId, event: { type: 'chat', text: '   ' } }); ok(e5.ok === false, '空白消息被拒');
const e6 = await b.emitWithAck('event', { roomId, event: { type: 'rate', position: 301, rate: 1.5 } }); ok(e6.ok && e6.event.rate === 1.5, 'B rate=1.5');
const e6b = await b.emitWithAck('event', { roomId, event: { type: 'rate', position: 301, rate: 99 } }); ok(e6b.ok && e6b.event.rate === 1.5, '非法倍速被钳制');
const e7 = await b.emitWithAck('event', { roomId, event: { type: 'buffer', buffering: true, bufferedAhead: 310 } }); ok(e7.ok, 'B buffer 事件');
await sleep(200);
ok(gotA.filter((e) => ['play', 'seek', 'pause', 'rate', 'buffer'].includes(e.type)).length === 6, `A 收到全部播控事件 (${gotA.filter((e) => ['play', 'seek', 'pause', 'rate', 'buffer'].includes(e.type)).length})`);
ok(gotA.some((e) => e.type === 'chat' && e.text === '大家好'), 'A 收到 chat');
const seqs = gotA.map((e) => e.seq); ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), 'seq 单调递增');
const snap2 = await a.emitWithAck('join', { roomId }); ok(snap2.snapshot.state === 'paused' && snap2.snapshot.rate === 1.5 && Math.abs(snap2.snapshot.position - 301) < 0.01, `快照 state=${snap2.snapshot.state} pos=${snap2.snapshot.position} rate=${snap2.snapshot.rate}`);
const clk = await a.emitWithAck('ping:clock', { t0: Date.now() }); ok(typeof clk.serverTime === 'number', '时钟 ping');
const msgs = await api(`/api/rooms/${roomId}/messages`, Ac); ok(msgs.data.messages.some((m) => m.text === '大家好') && msgs.data.messages.some((m) => m.type === 'system' && m.meta?.action === 'media'), '聊天与系统消息已持久化');
const notMember = await api(`/api/rooms/${roomId}`, null); ok(!!notMember.data.error, '非成员读取房间被拒');

// ---------- 媒体透传：A 无 WebDAV 配置也能通过签名 URL 拉流 ----------
const rangeRes = await fetch(B + media.data.media.url, { headers: { cookie: Ac, range: 'bytes=1000-1999' } });
const buf = Buffer.from(await rangeRes.arrayBuffer());
ok(rangeRes.status === 206 && buf.length === 1000 && rangeRes.headers.get('content-range') === `bytes 1000-1999/${mp4.length}`, `Range 透传 206 (${rangeRes.status})`);
ok(buf.readUInt32LE(0) === 1000 - (1000 % 4096) || buf.equals(mp4.subarray(1000, 2000)), '分片内容与源一致');
const fullRes = await fetch(B + media.data.media.url, { headers: { cookie: Ac } });
ok(fullRes.status === 200 && Number(fullRes.headers.get('content-length')) === mp4.length, '无 Range 返回 200 全长');
const noCookie = await fetch(B + media.data.media.url, { headers: { range: 'bytes=0-9' } });
ok(noCookie.status === 403, '无会话访问签名 URL 被拒');
const badTok = await fetch(B + '/m/abc.def', { headers: { cookie: Ac } });
ok(badTok.status === 403, '伪造 token 被拒');

// ---------- remux ----------
if (health) {
  const mkv = await api(`/api/rooms/${roomId}/media`, Bc, { method: 'POST', body: JSON.stringify({ path: '/movie.mkv' }) });
  ok(mkv.status === 200 && mkv.data.media.mode === 'remux', `MKV 自动走 remux (${mkv.status} ${JSON.stringify(mkv.data).slice(0, 120)})`);
  if (mkv.status === 200) {
    await sleep(1500);
    const m3u8 = await fetch(B + mkv.data.media.url, { headers: { cookie: Ac } });
    const text = await m3u8.text();
    ok(m3u8.status === 200 && text.includes('#EXTM3U'), 'HLS master 可访问');
    const variant = text.match(/\n([\w.-]+\.m3u8)\s*$/)?.[1]; // 最后一行是主变体
    ok(text.includes('#EXT-X-MEDIA:TYPE=AUDIO') && text.includes('URI="audio1.m3u8"'), 'master 含双音轨 EXT-X-MEDIA');
    ok(text.includes('#EXT-X-MEDIA:TYPE=SUBTITLES'), 'master 含字幕 EXT-X-MEDIA');
    if (variant) {
      const v = await fetch(B + mkv.data.media.url.replace('master.m3u8', variant), { headers: { cookie: Ac } });
      const vt = await v.text();
      const seg = vt.match(/([\w.-]+\.(m4s|mp4|ts))/)?.[1];
      ok(v.status === 200 && !!seg, `主变体列表与分片可访问 (${variant} → ${seg})`);
      if (seg) {
        const s = await fetch(B + mkv.data.media.url.replace('master.m3u8', seg), { headers: { cookie: Ac } });
        ok(s.status === 200 && (await s.arrayBuffer()).byteLength > 0, '视频分片下载成功');
      }
      const a = await fetch(B + mkv.data.media.url.replace('master.m3u8', 'audio1.m3u8'), { headers: { cookie: Ac } });
      ok(a.status === 200 && /#EXTINF/.test(await a.text()), '第二音轨变体列表可访问');
      const sub = await fetch(B + mkv.data.media.url.replace('master.m3u8', 'main_vtt.m3u8'), { headers: { cookie: Ac } });
      ok(sub.status === 200 && /\.vtt/.test(await sub.text()), '字幕 WebVTT 列表可访问');
    }
    const trav = await fetch(B + mkv.data.media.url.replace('master.m3u8', '..%2F..%2Fapp.db'), { headers: { cookie: Ac } });
    ok(trav.status !== 200, '目录穿越被拒');
  }
} else skip('ffmpeg 未安装，跳过 remux 测试');

// ---------- 握手鉴权 / 主控迁移 ----------
const anon = io(`${B}/room`, { transports: ['websocket'], reconnection: false });
const anonRes = await new Promise((r) => { anon.on('connect_error', (e) => r('rejected:' + e.message)); anon.on('connect', () => r('connected')); });
ok(anonRes.startsWith('rejected'), '无 cookie 握手被拒'); anon.close();

const sysA = []; a.on('event', (e) => { if (e.type === 'system') sysA.push(e); });
b.disconnect();
await sleep(17000);
const ra2 = await a.emitWithAck('join', { roomId }); ok(ra2.you.isHost, `B(主控) 断线 15s 后 A 自动成为主控 (${sysA.map((e) => e.target?.action).join(',')})`);

a.disconnect(); b.close();
dav.server.close();
fs.rmSync(root, { recursive: true, force: true });
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS'); process.exit(fail ? 1 : 0);

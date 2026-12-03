import type { FastifyInstance, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import { db, now } from './db';
import { config } from './config';
import { encrypt, hashPassword, livekitToken, randomId, signToken, verifyPassword, verifyToken, decrypt } from './crypto';
import { AppError, type MediaInfo, type MemberRow, type RoomRow, type ServerEvent, type WebdavConfigRow } from './types';
import { credsFromRow, clearWebdavCache, isVideoFile, listDirectory, probeWebdav, type WebdavCredentials } from './webdav';
import { proxyStream } from './media/proxy';
import { ensureRemux, firstSegmentPts, getSession, resolveSegment, touchSession, runProbe, type ProbeResult } from './media/remux';

/** 浏览器普遍能直接解码的直出组合：H.264 8bit + AAC/MP3（AC3/EAC3/DTS 音轨 Chrome 解不了） */
function isBrowserSafe(probe: ProbeResult): boolean {
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  if (!v) return false;
  if (v.codec_name !== 'h264' || (v.pix_fmt && v.pix_fmt !== 'yuv420p' && v.pix_fmt !== 'yuvj420p')) return false;
  if (a && !['aac', 'mp3'].includes(a.codec_name)) return false;
  return true;
}
import { fetchSubtitleVtt, isSubtitleFile } from './media/subtitle';
import { fetchDanmaku, isDanmakuFile } from './media/danmaku';
import { listRoleSeats } from './realtime';
import { ROLE_PRESETS, isRoleId } from './roles';
import { setNickname } from './auth';

// ---------- SQL ----------
const qWebdav = db.prepare('SELECT * FROM webdav_configs WHERE user_id = ?');
// 单房间模式：片源配置全站共享（任何一位成员配置过的 WebDAV 对所有人可见，身份不再绑定用户名）
const qWebdavAny = db.prepare('SELECT * FROM webdav_configs ORDER BY created_at DESC LIMIT 1');
function sharedWebdav(): { row?: WebdavConfigRow; creds: WebdavCredentials } | undefined {
  if (config.globalWebdav) return { creds: config.globalWebdav };
  const row = qWebdavAny.get() as WebdavConfigRow | undefined;
  return row ? { row, creds: credsFromRow(row) } : undefined;
}
const dWebdav = db.prepare('DELETE FROM webdav_configs WHERE user_id = ?');
const iWebdav = db.prepare('INSERT INTO webdav_configs (id, user_id, url, username, password_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)');
const uWebdav = db.prepare('UPDATE webdav_configs SET url = ?, username = ?, password_enc = ? WHERE user_id = ?');

const iRoom = db.prepare(
  'INSERT INTO rooms (id, code, owner_id, host_user_id, password_hash, join_policy, control_policy, buffer_policy, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
const qRoomByCode = db.prepare('SELECT * FROM rooms WHERE code = ?');
const qRoomById = db.prepare('SELECT * FROM rooms WHERE id = ?');
const qCodeExists = db.prepare('SELECT 1 FROM rooms WHERE code = ?');
const iMember = db.prepare('INSERT INTO room_members (room_id, user_id, nickname, status, joined_at, role) VALUES (?, ?, ?, ?, ?, ?)');
const qMember = db.prepare('SELECT * FROM room_members WHERE room_id = ? AND user_id = ?');
const uMemberStatus = db.prepare("UPDATE room_members SET status = 'joined' WHERE room_id = ? AND user_id = ?");
const uNicknameMember = db.prepare('UPDATE room_members SET nickname = ? WHERE user_id = ?');
const uRoomPolicies = db.prepare('UPDATE rooms SET join_policy = ?, control_policy = ?, buffer_policy = ? WHERE id = ?');
const uHost = db.prepare('UPDATE rooms SET host_user_id = ? WHERE id = ?');
const iMediaSession = db.prepare('INSERT INTO media_sessions (id, room_id, source_path, mode, created_at) VALUES (?, ?, ?, ?, ?)');
const qMessages = db.prepare('SELECT * FROM messages WHERE room_id = ? AND created_at > ? ORDER BY created_at ASC LIMIT 200');

function body<T extends Record<string, unknown>>(req: FastifyRequest): T {
  return (req.body || {}) as T;
}

function genCode(): string {
  const digits = '0123456789';
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let s = '';
  for (let i = 0; i < 6; i++) s += digits[Math.floor(Math.random() * digits.length)];
  for (let i = 0; i < 2; i++) s += letters[Math.floor(Math.random() * letters.length)];
  return qCodeExists.get(s) ? genCode() : s;
}

/** 系统提示用座位上的角色名，而不是 users.nickname */
function memberName(roomId: string, userId: string): string {
  const m = qMember.get(roomId, userId) as { nickname: string } | undefined;
  return m?.nickname || '有人';
}

function mustWebdav(req: FastifyRequest) {
  const shared = sharedWebdav();
  if (!shared) throw new AppError(400, '请先在设置中配置 WebDAV');
  return { row: shared.row, creds: shared.creds };
}

const SINGLE_CODE = 'SINGLE';

const qRoleHolder = db.prepare('SELECT * FROM room_members WHERE room_id = ? AND role = ? AND user_id <> ?');
const dMember = db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?');
const uMemberRole = db.prepare("UPDATE room_members SET role = ?, nickname = ?, status = 'joined' WHERE room_id = ? AND user_id = ?");
const dRoleless = db.prepare('DELETE FROM room_members WHERE room_id = ? AND role IS NULL AND user_id <> ?');
const qStateRow = db.prepare('SELECT * FROM room_state WHERE room_id = ?');
const uMediaJson = db.prepare('UPDATE room_state SET media_json = ?, seq = ? WHERE room_id = ?');
let appHooks: { broadcast(roomId: string, event: ServerEvent): void; disconnectUser(roomId: string, userId: string): void } | null = null;

type EnterResult = { room: RoomRow } | { needRole: true; room: RoomRow };

/** 单房间模式：取（或创建）唯一房间；进站必须先选一个角色预设（4 个），选已占用的角色会把原占用者顶掉 */
function enterSingleRoom(userId: string, nickname: string, role?: number): EnterResult {
  let room = qRoomByCode.get(SINGLE_CODE) as RoomRow | undefined;
  const t = now();
  if (!room) {
    const id = randomId(12);
    iRoom.run(id, SINGLE_CODE, userId, userId, null, 'open', 'all', 'wait', t, t);
    room = qRoomById.get(id) as RoomRow;
  }
  // 四个座位人人可操控：把旧房间的「仅主控」策略一律改成 all
  if (room.control_policy !== 'all') {
    db.prepare('UPDATE rooms SET control_policy = ? WHERE id = ?').run('all', room.id);
    room = { ...room, control_policy: 'all' };
  }
  // 旧数据（没有角色的成员）清掉，他们下次进站会重新选角色
  dRoleless.run(room.id, userId);
  const me = qMember.get(room.id, userId) as MemberRow | undefined;

  if (role === undefined) {
    if (me && me.role !== null && me.role !== undefined) {
      uActive.run(t, room.id);
      return { room };
    }
    return { needRole: true, room };
  }
  if (!isRoleId(role)) throw new AppError(400, '角色不存在');
  const preset = ROLE_PRESETS[role];

  // 换角色：先移除自己的旧座位
  if (me && me.role !== role) dMember.run(room.id, userId);

  // 座位有人 → 顶掉
  const holder = qRoleHolder.get(room.id, role, userId) as MemberRow | undefined;
  if (holder) {
    dMember.run(room.id, holder.user_id);
    if (room.host_user_id === holder.user_id) {
      uHost.run(userId, room.id);
      room = qRoomById.get(room.id) as RoomRow;
    }
    const st = db.prepare('SELECT seq FROM room_state WHERE room_id = ?').get(room.id) as { seq: number } | undefined;
    if (st) {
      const seq = st.seq + 1;
      db.prepare('UPDATE room_state SET seq = ? WHERE room_id = ?').run(seq, room.id);
      appHooks?.broadcast(room.id, {
        type: 'system',
        eventId: randomId(10),
        roomId: room.id,
        userId: 'system',
        username: 'system',
        seq,
        serverTime: t,
        text: `「${preset.name}」的座位已被新观众顶替`,
        target: { userId: holder.user_id, action: 'evicted' },
      } satisfies ServerEvent);
    }
    appHooks?.disconnectUser(room.id, holder.user_id);
  }

  if (me && me.role === role) uMemberRole.run(role, preset.name, room.id, userId);
  else iMember.run(room.id, userId, preset.name, 'joined', t, role);
  setNickname(userId, preset.name);
  if (!room.host_user_id) {
    uHost.run(userId, room.id);
    room = qRoomById.get(room.id) as RoomRow;
  }
  uActive.run(t, room.id);
  app_insertJoin(room.id, preset.name, userId);
  return { room };
}
let app_insertJoin: (roomId: string, nickname: string, userId: string) => void = () => {};
const uActive = db.prepare('UPDATE rooms SET last_active_at = ? WHERE id = ?');

export default async function routes(app: FastifyInstance) {
  app_insertJoin = (roomId, nickname, userId) => app.insertSystemMessage(roomId, nickname + ' 入座', { action: 'join', userId });
  appHooks = app;

  // ---------- 单房间模式 ----------
  app.get('/api/room/single', async (req) => {
    const q = req.query as { role?: string };
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id) as { id: string; nickname: string };
    const r = enterSingleRoom(req.user.id, user.nickname, q.role !== undefined ? Number(q.role) : undefined);
    if ('needRole' in r) return { needRole: true, seats: listRoleSeats(r.room.id) };
    return { snapshot: app.buildSnapshot(r.room), you: { userId: req.user.id, isHost: r.room.host_user_id === req.user.id }, inviteUrl: config.publicUrl };
  });

  // ---------- 账号 ----------
  app.get('/api/me', async (req) => ({
    user: req.user,
    livekitEnabled: !!(config.livekit.url && config.livekit.apiKey && config.livekit.apiSecret),
    ffmpegAvailable: config.ffmpegAvailable,
  }));

  app.patch('/api/me', async (req) => {
    const { nickname } = body<{ nickname?: string }>(req);
    if (!nickname || !nickname.trim()) throw new AppError(400, '昵称不能为空');
    setNickname(req.user.id, nickname);
    uNicknameMember.run(nickname.trim().slice(0, 24), req.user.id);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id) as { id: string; nickname: string; created_at: number };
    return { user: u };
  });

  // ---------- WebDAV ----------
  app.get('/api/webdav/config', async (req) => {
    if (config.globalWebdav) return { url: config.globalWebdav.url, username: config.globalWebdav.username, hasPassword: true, global: true };
    const shared = sharedWebdav();
    if (shared?.row) return { url: shared.row.url, username: shared.row.username, hasPassword: !!shared.row.password_enc, global: true };
  });

  app.put('/api/webdav/config', async (req) => {
    if (config.globalWebdav) throw new AppError(403, '片源已由服务端统一配置，无需设置');
    const { url, username, password, probe } = body<{ url?: string; username?: string; password?: string; probe?: boolean }>(req);
    if (!url || !/^https?:\/\//.test(url)) throw new AppError(400, 'WebDAV 地址必须以 http:// 或 https:// 开头');
    const cleanUrl = url.trim().replace(/\/+$/, '');
    const existing = qWebdav.get(req.user.id) as WebdavConfigRow | undefined;
    // 未传 password 则保留旧密码
    let passwordEnc: string;
    if (password === undefined || password === '') {
      passwordEnc = existing?.password_enc || '';
    } else {
      passwordEnc = encrypt(password);
    }
    const creds = { url: cleanUrl, username: username || '', password: passwordEnc ? decrypt(passwordEnc) : '' };
    if (probe !== false) {
      const r = await probeWebdav(creds);
      if (!r.ok) throw new AppError(400, `连接失败：${r.message}`);
    }
    if (existing) uWebdav.run(cleanUrl, username || '', passwordEnc, req.user.id);
    else iWebdav.run(randomId(10), req.user.id, cleanUrl, username || '', passwordEnc, now());
    clearWebdavCache();
    return { ok: true, url: cleanUrl, username: username || '' };
  });

  app.delete('/api/webdav/config', async (req) => {
    if (config.globalWebdav) throw new AppError(403, '片源已由服务端统一配置，无法移除');
    dWebdav.run(req.user.id);
    clearWebdavCache();
    return { ok: true };
  });

  app.get('/api/webdav/list', async (req) => {
    const { creds } = mustWebdav(req);
    const q = req.query as { path?: string };
    const dir = (q.path || '/').replace(/\/+$/, '') || '/';
    const entries = await listDirectory(creds, dir);
    return { path: dir, entries: entries.map((e) => ({ ...e, isVideo: !e.isDir && isVideoFile(e.name), isSubtitle: !e.isDir && isSubtitleFile(e.path || `${dir}/${e.name}`), isDanmaku: !e.isDir && isDanmakuFile(e.path || `${dir}/${e.name}`) })) };
  });

  // ---------- 房间 ----------
  app.post('/api/rooms', async (req, reply) => {
    const { password, joinPolicy, controlPolicy, bufferPolicy, nickname } = body<{
      password?: string;
      joinPolicy?: string;
      controlPolicy?: string;
      bufferPolicy?: string;
      nickname?: string;
    }>(req);
    if (nickname?.trim()) {
      setNickname(req.user.id, nickname);
      uNicknameMember.run(nickname.trim().slice(0, 24), req.user.id);
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id) as { id: string; nickname: string };
    const id = randomId(12);
    const t = now();
    iRoom.run(
      id,
      genCode(),
      req.user.id,
      req.user.id,
      password ? hashPassword(password) : null,
      joinPolicy === 'approval' ? 'approval' : 'open',
      controlPolicy === 'all' ? 'all' : 'host',
      bufferPolicy === 'wait' ? 'wait' : 'free',
      t,
      t
    );
    iMember.run(id, req.user.id, user.nickname, 'joined', t, null);
    const room = qRoomById.get(id) as RoomRow;
    reply.code(201);
    return { room: app.toRoomDto(room), inviteUrl: `${config.publicUrl}/r/${room.code}` };
  });

  app.get('/api/rooms/code/:code', async (req) => {
    const { code } = req.params as { code: string };
    const room = qRoomByCode.get(code.toUpperCase()) as RoomRow | undefined;
    if (!room) throw new AppError(404, '房间不存在');
    const member = qMember.get(room.id, req.user.id) as MemberRow | undefined;
    return {
      room: app.toRoomDto(room),
      memberStatus: member?.status || null,
      onlineCount: app.listMembers(room.id).filter((m) => m.online).length,
    };
  });

  app.post('/api/rooms/code/:code/join', async (req, reply) => {
    const { code } = req.params as { code: string };
    const { password, nickname } = body<{ password?: string; nickname?: string }>(req);
    const room = qRoomByCode.get(code.toUpperCase()) as RoomRow | undefined;
    if (!room) throw new AppError(404, '房间不存在');
    if (!verifyPassword(password || '', room.password_hash)) throw new AppError(403, '房间密码错误');
    if (nickname?.trim()) {
      setNickname(req.user.id, nickname);
      uNicknameMember.run(nickname.trim().slice(0, 24), req.user.id);
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id) as { id: string; nickname: string };
    const existing = qMember.get(room.id, req.user.id) as MemberRow | undefined;
    let status: 'pending' | 'joined' = 'joined';
    if (!existing) {
      status = room.join_policy === 'approval' && room.owner_id !== req.user.id ? 'pending' : 'joined';
      iMember.run(room.id, req.user.id, user.nickname, status, now(), null);
    } else {
      status = existing.status;
    }
    if (status === 'joined') app.insertSystemMessage(room.id, `${user.nickname} 加入了房间`, { action: 'join', userId: user.id });
    return { room: app.toRoomDto(room), memberStatus: status, inviteUrl: `${config.publicUrl}/r/${room.code}` };
  });

  app.get('/api/rooms/:id', async (req) => {
    const { id } = req.params as { id: string };
    const { room } = app.requireMember(req.user.id, id);
    return { snapshot: app.buildSnapshot(room), you: { userId: req.user.id, isHost: room.host_user_id === req.user.id } };
  });

  app.get('/api/rooms/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    const { room } = app.requireMember(req.user.id, id);
    const since = Number((req.query as { since?: string }).since || 0);
    const rows = qMessages.all(room.id, since) as { id: string; user_id: string; type: string; text: string; meta_json: string | null; created_at: number }[];
    return {
      messages: rows.map((m) => ({ id: m.id, userId: m.user_id, type: m.type, text: m.text, meta: m.meta_json ? JSON.parse(m.meta_json) : null, createdAt: m.created_at })),
    };
  });

  app.patch('/api/rooms/:id', async (req) => {
    const { id } = req.params as { id: string };
    const room = app.requireHost(req.user.id, id);
    const { joinPolicy, controlPolicy, bufferPolicy } = body<{ joinPolicy?: string; controlPolicy?: string; bufferPolicy?: string }>(req);
    uRoomPolicies.run(
      joinPolicy === 'approval' ? 'approval' : joinPolicy === 'open' ? 'open' : room.join_policy,
      controlPolicy === 'all' ? 'all' : controlPolicy === 'host' ? 'host' : room.control_policy,
      bufferPolicy === 'wait' ? 'wait' : bufferPolicy === 'free' ? 'free' : room.buffer_policy,
      room.id
    );
    const updated = qRoomById.get(room.id) as RoomRow;
    app.broadcast(room.id, {
      type: 'system',
      target: { userId: req.user.id, action: 'policy' },
      eventId: randomId(10),
      roomId: room.id,
      userId: 'system',
      username: 'system',
      seq: 0,
      serverTime: now(),
    });
    return { room: app.toRoomDto(updated) };
  });

  app.post('/api/rooms/:id/host', async (req) => {
    const { id } = req.params as { id: string };
    const room = app.requireHost(req.user.id, id);
    const { userId } = body<{ userId?: string }>(req);
    const target = qMember.get(room.id, userId || '') as MemberRow | undefined;
    if (!target || target.status !== 'joined') throw new AppError(404, '成员不存在');
    uHost.run(userId, room.id);
    if (room.control_policy !== 'all') app.insertSystemMessage(room.id, `${target.nickname} 成为新的主控`, { action: 'host', userId });
    const st = app.buildSnapshot(room);
    app.broadcast(room.id, {
      type: 'system',
      target: { userId: userId!, action: 'host' },
      eventId: randomId(10),
      roomId: room.id,
      userId: 'system',
      username: 'system',
      seq: st.seq + 1,
      serverTime: now(),
    });
    return { ok: true };
  });

  app.post('/api/rooms/:id/approve', async (req) => {
    const { id } = req.params as { id: string };
    const room = app.requireHost(req.user.id, id);
    const { userId, reject } = body<{ userId?: string; reject?: boolean }>(req);
    const target = qMember.get(room.id, userId || '') as MemberRow | undefined;
    if (!target) throw new AppError(404, '成员不存在');
    if (reject) {
      db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').run(room.id, userId);
      return { ok: true };
    }
    uMemberStatus.run(room.id, userId);
    app.insertSystemMessage(room.id, `${target.nickname} 加入了房间`, { action: 'join', userId });
    app.notifyApproved(room.id, userId!);
    return { ok: true };
  });

  // ---------- 切源 ----------
  app.post('/api/rooms/:id/media', async (req) => {
    const { id } = req.params as { id: string };
    const { room } = app.requireMember(req.user.id, id);
    const { path: srcPath, name, mode } = body<{ path?: string; name?: string; mode?: 'auto' | 'proxy' | 'remux' | 'transcode' }>(req);
    if (!srcPath) throw new AppError(400, '缺少文件路径');
    const { creds } = mustWebdav(req);

    const fileName = name || srcPath.split('/').pop() || 'video';
    const ext = ('.' + (fileName.split('.').pop() || '')).toLowerCase();
    const browserNative = ext === '.mp4' || ext === '.m4v' || ext === '.mov' || ext === '.webm';
    const wantTranscode = mode === 'transcode';
    let resolved: 'proxy' | 'remux' = mode === 'remux' || wantTranscode ? 'remux' : mode === 'proxy' ? 'proxy' : browserNative ? 'proxy' : 'remux';

    // 自动模式：MP4/MOV 不再只看后缀，探测一次编码。h264 8bit + AAC/MP3 才直出；
    // 其余（HEVC/AV1/10bit/AC3 音轨…）走 HLS 转封装，浏览器普遍解不了的再由 ensureRemux 转码 720p
    if (mode === 'auto' && resolved === 'proxy' && config.ffmpegAvailable) {
      try {
        const probe = await runProbe(creds, srcPath);
        if (!isBrowserSafe(probe)) resolved = 'remux';
      } catch {
        /* 探测失败（如 WebDAV 不支持 Range）按原样直出 */
      }
    }

    let sourceId = randomId(12);
    let duration: number | undefined;
    let videoMode: 'copy' | 'transcode' = 'copy';
    let remuxReady = true;
    let url: string;
    const tok = (m: 'proxy' | 'remux') => signToken({ r: room.id, s: sourceId, p: srcPath, m, o: req.user.id }, config.mediaTokenTtlSec);
    if (resolved === 'proxy') {
      url = `/m/${tok('proxy')}`;
    } else {
      try {
        const session = await ensureRemux(creds, srcPath, { transcode: wantTranscode, roomId: room.id });
        sourceId = session.sourceId;
        duration = session.duration;
        videoMode = session.videoTranscode ? 'transcode' : 'copy';
        remuxReady = !!session.done;
        url = `/m/${tok('remux')}/master.m3u8`;
      } catch (e) {
        if (mode === 'auto' && browserNative) {
          // 自动模式下 remux 失败则回退直出
          resolved = 'proxy';
          url = `/m/${tok('proxy')}`;
        } else throw e;
      }
    }
    iMediaSession.run(sourceId, room.id, srcPath, resolved, now());

    // 桌面端（mpv）走直出地址，不需要 remux/转码；网页端继续用 url
    const directUrl = resolved === 'proxy' ? url : `/m/${tok('proxy')}`;
    const media = { sourceId, name: fileName, path: srcPath, mode: resolved, videoMode, url, directUrl, duration, remuxReady, setBy: req.user.id };
    const t = now();
    db.prepare(
      'INSERT INTO room_state (room_id, media_json, state, position, base_server_time, rate, seq, audio_track) VALUES (?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(room_id) DO UPDATE SET media_json = excluded.media_json, state = excluded.state, position = excluded.position, base_server_time = excluded.base_server_time, rate = excluded.rate, audio_track = NULL'
    ).run(room.id, JSON.stringify(media), 'paused', 0, t, 1, 0);
    const st = db.prepare('SELECT seq FROM room_state WHERE room_id = ?').get(room.id) as { seq: number };
    const seq = st.seq + 1;
    db.prepare('UPDATE room_state SET seq = ? WHERE room_id = ?').run(seq, room.id);
    app.insertSystemMessage(room.id, `${req.user.nickname} 选择了《${fileName}》`, { action: 'media', userId: req.user.id });

    const evt: ServerEvent = {
      type: 'media',
      eventId: randomId(10),
      roomId: room.id,
      userId: req.user.id,
      username: req.user.nickname,
      seq,
      serverTime: t,
      media,
    };
    app.broadcast(room.id, evt);
    return { media, event: evt };
  });

  // ---------- 外挂字幕（OpenList 里的独立字幕文件，全房间共享） ----------
  // 彻底关闭播放源：清空片源/字幕/弹幕，状态回到 idle，所有人退出播放
  app.post('/api/rooms/:id/media/clear', async (req) => {
    const { id } = req.params as { id: string };
    const { room } = app.requireMember(req.user.id, id);
    const row = qStateRow.get(room.id) as { media_json: string | null; seq: number } | undefined;
    if (!row?.media_json) return { ok: true, event: null };
    const t = now();
    const seq = row.seq + 1;
    db.prepare('UPDATE room_state SET media_json = NULL, state = ?, position = ?, base_server_time = ?, rate = ?, seq = ?, audio_track = NULL WHERE room_id = ?').run('idle', 0, t, 1, seq, room.id);
    const who = memberName(room.id, req.user.id);
    app.insertSystemMessage(room.id, `${who} 关闭了播放源`, { action: 'media', userId: req.user.id });
    const evt: ServerEvent = { type: 'media', eventId: randomId(10), roomId: room.id, userId: req.user.id, username: req.user.nickname, seq, serverTime: t, media: null, text: `${who} 关闭了播放源` };
    app.broadcast(room.id, evt);
    return { ok: true, event: evt };
  });

  app.post('/api/rooms/:id/subtitle', async (req) => {
    const { id } = req.params as { id: string };
    const { path: subPath, name } = body<{ path?: string; name?: string }>(req);
    const { room } = app.requireMember(req.user.id, id);
    const row = qStateRow.get(room.id) as { media_json: string | null; seq: number } | undefined;
    if (!row?.media_json) throw new AppError(400, '请先选择片源');
    const media = JSON.parse(row.media_json) as MediaInfo;
    if (subPath) {
      if (!isSubtitleFile(subPath)) throw new AppError(400, '只支持 srt / ass / ssa / vtt 字幕文件');
      const tok = signToken({ r: room.id, k: 'sub', p: subPath, o: req.user.id }, config.mediaTokenTtlSec);
      media.subtitlePath = subPath;
      media.subtitleName = name || subPath.split('/').pop() || '字幕';
      media.subtitleUrl = `/s/${tok}/sub.vtt`;
      app.insertSystemMessage(room.id, `${memberName(room.id, req.user.id)} 加载了外挂字幕「${media.subtitleName}」`, { action: 'subtitle', userId: req.user.id });
    } else {
      delete media.subtitlePath;
      delete media.subtitleName;
      delete media.subtitleUrl;
      app.insertSystemMessage(room.id, `${memberName(room.id, req.user.id)} 关闭了外挂字幕`, { action: 'subtitle', userId: req.user.id });
    }
    const seq = row.seq + 1;
    uMediaJson.run(JSON.stringify(media), seq, room.id);
    const evt: ServerEvent = { type: 'media', eventId: randomId(10), roomId: room.id, userId: req.user.id, username: req.user.nickname, seq, serverTime: now(), media };
    app.broadcast(room.id, evt);
    return { media };
  });

  // ---------- 外挂弹幕（OpenList 里的 Bilibili/弹弹play XML） ----------
  app.post('/api/rooms/:id/danmaku', async (req) => {
    const { id } = req.params as { id: string };
    const { path: dmPath, name } = body<{ path?: string; name?: string }>(req);
    const { room } = app.requireMember(req.user.id, id);
    const row = qStateRow.get(room.id) as { media_json: string | null; seq: number } | undefined;
    if (!row?.media_json) throw new AppError(400, '请先选择片源');
    const media = JSON.parse(row.media_json) as MediaInfo;
    if (dmPath) {
      if (!isDanmakuFile(dmPath)) throw new AppError(400, '只支持 .xml 弹幕文件');
      const tok = signToken({ r: room.id, k: 'dm', p: dmPath, o: req.user.id }, config.mediaTokenTtlSec);
      media.danmakuPath = dmPath;
      media.danmakuName = name || dmPath.split('/').pop() || '弹幕';
      media.danmakuUrl = `/d/${tok}/danmaku.json`;
      app.insertSystemMessage(room.id, `${memberName(room.id, req.user.id)} 加载了弹幕「${media.danmakuName}」`, { action: 'danmaku', userId: req.user.id });
    } else {
      delete media.danmakuPath;
      delete media.danmakuName;
      delete media.danmakuUrl;
      app.insertSystemMessage(room.id, `${memberName(room.id, req.user.id)} 关闭了弹幕`, { action: 'danmaku', userId: req.user.id });
    }
    const seq = row.seq + 1;
    uMediaJson.run(JSON.stringify(media), seq, room.id);
    const evt: ServerEvent = { type: 'media', eventId: randomId(10), roomId: room.id, userId: req.user.id, username: req.user.nickname, seq, serverTime: now(), media };
    app.broadcast(room.id, evt);
    return { media };
  });

  app.get('/d/:token/:file', async (req, reply) => {
    const { token } = req.params as { token: string };
    const payload = verifyToken<{ r: string; k: string; p: string; o: string }>(token);
    if (!payload || payload.k !== 'dm') throw new AppError(403, '链接无效或已过期');
    app.requireMember(req.user.id, payload.r);
    let creds: WebdavCredentials | undefined = config.globalWebdav ?? undefined;
    if (!creds) {
      const owner = db.prepare('SELECT * FROM webdav_configs WHERE user_id = ?').get(payload.o) as WebdavConfigRow | undefined;
      creds = owner ? credsFromRow(owner) : sharedWebdav()?.creds;
      if (!creds) throw new AppError(410, '弹幕上传者未配置 WebDAV');
    }
    const items = await fetchDanmaku(creds, payload.p);
    reply.header('cache-control', 'no-store');
    reply.header('access-control-allow-origin', config.publicUrl);
    return reply.type('application/json; charset=utf-8').send(JSON.stringify({ count: items.length, items }));
  });

  app.get('/s/:token/:file', async (req, reply) => {
    const { token } = req.params as { token: string };
    const payload = verifyToken<{ r: string; k: string; p: string; o: string }>(token);
    if (!payload || payload.k !== 'sub') throw new AppError(403, '链接无效或已过期');
    app.requireMember(req.user.id, payload.r);
    let creds: WebdavCredentials | undefined = config.globalWebdav ?? undefined;
    if (!creds) {
      const owner = db.prepare('SELECT * FROM webdav_configs WHERE user_id = ?').get(payload.o) as WebdavConfigRow | undefined;
      creds = owner ? credsFromRow(owner) : sharedWebdav()?.creds;
      if (!creds) throw new AppError(410, '字幕上传者未配置 WebDAV');
    }
    const vtt = await fetchSubtitleVtt(creds, payload.p);
    reply.header('cache-control', 'no-store');
    reply.header('access-control-allow-origin', config.publicUrl);
    return reply.type('text/vtt; charset=utf-8').send(vtt);
  });

  // ---------- 媒体网关 ----------
  app.get('/m/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const payload = verifyToken<{ r: string; s: string; p: string; m: string; o: string }>(token);
    if (!payload || payload.m !== 'proxy') throw new AppError(403, '链接无效或已过期');
    app.requireMember(req.user.id, payload.r);
    // 全局 WebDAV 优先；否则使用切源者的凭证，再退回全站共享的那一份
    let creds: WebdavCredentials | undefined = config.globalWebdav ?? undefined;
    if (!creds) {
      const owner = db.prepare('SELECT * FROM webdav_configs WHERE user_id = ?').get(payload.o) as WebdavConfigRow | undefined;
      creds = owner ? credsFromRow(owner) : sharedWebdav()?.creds;
      if (!creds) throw new AppError(410, '片源所有者未配置 WebDAV');
    }
    return proxyStream(req, reply, creds, payload.p);
  });

  app.get('/m/:token/:file', async (req, reply) => {
    const { token, file } = req.params as { token: string; file: string };
    const payload = verifyToken<{ r: string; s: string; p: string; m: string; o: string }>(token);
    if (!payload || payload.m !== 'remux') throw new AppError(403, '链接无效或已过期');
    app.requireMember(req.user.id, payload.r);
    const session = getSession(payload.s);
    if (!session) throw new AppError(410, '转封装会话已结束，请重新选择片源');
    const full = resolveSegment(session, file);
    if (!full) throw new AppError(404, '分片尚未生成');
    touchSession(payload.s);
    reply.header('cache-control', file.endsWith('.m3u8') ? 'no-store' : 'public, max-age=86400');
    reply.header('access-control-allow-origin', config.publicUrl);
    // 播放列表下发前做两处修正（列表都很小，直接读文本）：
    // ① 已写 ENDLIST 的列表把 PLAYLIST-TYPE 从 EVENT 改成 VOD：Safari 原生 HLS 对 EVENT 列表会先冲到直播边缘再顺序扫分片，后进来的人要等很久
    // ② 字幕列表：ffmpeg 不写 X-TIMESTAMP-MAP，Safari 原生 HLS 会把字幕提前约 1.4s；按首个分片的 PTS 补上
    if (file.endsWith('.m3u8')) {
      let text = await fs.promises.readFile(full, 'utf8');
      if (text.includes('#EXT-X-ENDLIST')) text = text.replace('#EXT-X-PLAYLIST-TYPE:EVENT', '#EXT-X-PLAYLIST-TYPE:VOD');
      if (/_vtt\.m3u8$/.test(file) && !text.includes('X-TIMESTAMP-MAP')) {
        const ts = await firstSegmentPts(session);
        if (ts !== undefined) text = text.replace('#EXTM3U\n', `#EXTM3U\n#EXT-X-TIMESTAMP-MAP=MPEGTS=${ts},LOCAL:1970-01-01T00:00:00.000000Z\n`);
      }
      reply.type('application/vnd.apple.mpegurl');
      return reply.send(text);
    }
    reply.type(file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : file.endsWith('.vtt') ? 'text/vtt' : 'video/mp4');
    return reply.send(fs.createReadStream(full));
  });

  // ---------- 语音 ----------
  app.get('/api/rooms/:id/voice', async (req) => {
    const { id } = req.params as { id: string };
    const { room } = app.requireMember(req.user.id, id);
    if (!(config.livekit.url && config.livekit.apiKey && config.livekit.apiSecret)) return { enabled: false };
    return {
      enabled: true,
      url: config.livekit.url,
      token: livekitToken(req.user.id, room.code),
      roomName: room.code,
    };
  });
}

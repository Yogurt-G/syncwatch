import type { FastifyInstance } from 'fastify';
import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import fs from 'node:fs';
import { db, now } from './db';
import { config } from './config';
import { randomId } from './crypto';
import { getSession, onRemuxDone, onRemuxFailed } from './media/remux';
import { AppError, type ClientEvent, type MemberDto, type MemberRow, type RoleSeat, type RoomRow, type RoomStateRow, type ServerEvent, type Snapshot, type UserRow } from './types';
import { ROLE_PRESETS, roleOf } from './roles';

// ---------- SQL ----------
const qRoomById = db.prepare('SELECT * FROM rooms WHERE id = ?');
const qRoomByCode = db.prepare('SELECT * FROM rooms WHERE code = ?');
const qMember = db.prepare('SELECT * FROM room_members WHERE room_id = ? AND user_id = ?');
const qMembers = db.prepare('SELECT * FROM room_members WHERE room_id = ? ORDER BY joined_at ASC');
const qUser = db.prepare('SELECT * FROM users WHERE id = ?');
const qState = db.prepare('SELECT * FROM room_state WHERE room_id = ?');
const iState = db.prepare(
  'INSERT INTO room_state (room_id, media_json, state, position, base_server_time, rate, seq) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(room_id) DO NOTHING'
);
const uState = db.prepare(
  'UPDATE room_state SET media_json = ?, state = ?, position = ?, base_server_time = ?, rate = ?, seq = ? WHERE room_id = ?'
);
const uSeqOnly = db.prepare('UPDATE room_state SET seq = ? WHERE room_id = ?');
const uAudioTrack = db.prepare('UPDATE room_state SET audio_track = ?, seq = ? WHERE room_id = ?');
const iMessage = db.prepare('INSERT INTO messages (id, room_id, user_id, type, text, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
const uHost = db.prepare('UPDATE rooms SET host_user_id = ? WHERE id = ?');
const uActive = db.prepare('UPDATE rooms SET last_active_at = ? WHERE id = ?');

// ---------- 在线状态 ----------
// roomId -> userId -> { sockets: Set<socketId>, lastSeen }
const presence = new Map<string, Map<string, { sockets: Set<string>; lastSeen: number }>>();

function presenceOf(roomId: string, userId: string) {
  let room = presence.get(roomId);
  if (!room) {
    room = new Map();
    presence.set(roomId, room);
  }
  let p = room.get(userId);
  if (!p) {
    p = { sockets: new Set(), lastSeen: 0 };
    room.set(userId, p);
  }
  return p;
}

export function isOnline(roomId: string, userId: string): boolean {
  const p = presence.get(roomId)?.get(userId);
  return !!p && p.sockets.size > 0;
}

export function roomDto(room: RoomRow) {
  return {
    id: room.id,
    code: room.code,
    ownerId: room.owner_id,
    hostUserId: room.host_user_id,
    joinPolicy: room.join_policy,
    controlPolicy: room.control_policy,
    bufferPolicy: room.buffer_policy,
    hasPassword: !!room.password_hash,
  };
}

export function listMembers(roomId: string): MemberDto[] {
  const room = qRoomById.get(roomId) as RoomRow | undefined;
  const rows = qMembers.all(roomId) as MemberRow[];
  return rows.map((m) => {
    const role = roleOf(m.role);
    return {
      userId: m.user_id,
      nickname: role?.name ?? m.nickname,
      online: isOnline(roomId, m.user_id),
      isHost: !!room && room.host_user_id === m.user_id,
      status: m.status,
      role: m.role ?? null,
      emoji: role?.emoji,
      color: role?.color,
    };
  });
}

/** 四个角色当前由谁占用（给选角色页用） */
export function listRoleSeats(roomId: string): RoleSeat[] {
  const rows = qMembers.all(roomId) as MemberRow[];
  return ROLE_PRESETS.map((r) => {
    const m = rows.find((x) => x.role === r.id);
    return { role: r.id, userId: m?.user_id ?? null, online: m ? isOnline(roomId, m.user_id) : false };
  });
}

export function getState(roomId: string): RoomStateRow {
  const t = now();
  iState.run(roomId, null, 'idle', 0, t, 1, 0);
  return qState.get(roomId) as RoomStateRow;
}

export function buildSnapshot(room: RoomRow): Snapshot {
  const st = getState(room.id);
  // 转封装完成后 media_json 里的 remuxReady 仍是选片时的 false；按实际会话状态补上，晚进来的人才能直接走原生 HLS
  let media = st.media_json ? (JSON.parse(st.media_json) as Snapshot['media']) : null;
  if (media && media.mode === 'remux' && media.remuxReady !== true && getSession(media.sourceId)?.done) media = { ...media, remuxReady: true };
  return {
    room: roomDto(room),
    media,
    state: st.state,
    position: st.position,
    baseServerTime: st.base_server_time,
    rate: st.rate,
    seq: st.seq,
    audioTrack: st.audio_track ?? null,
    members: listMembers(room.id),
    serverTime: now(),
  };
}

export function insertSystemMessage(roomId: string, text: string, meta?: unknown) {
  iMessage.run(randomId(12), roomId, 'system', 'system', text, meta ? JSON.stringify(meta) : null, now());
}

// ---------- 事件处理 ----------
// track = 切换音轨：房间内所有人一起切，晚进来的人也从快照里拿到当前音轨
const CONTROL_TYPES = new Set(['play', 'pause', 'seek', 'rate', 'track']);

function canControl(room: RoomRow, userId: string): boolean {
  return room.control_policy === 'all' || room.host_user_id === userId;
}

function sanitizeText(t: unknown): string {
  return typeof t === 'string' ? t.trim().slice(0, 2000) : '';
}

export function setupRealtime(app: FastifyInstance, server: HttpServer) {
  const io = new Server(server, { cors: { origin: config.publicUrl, credentials: true } });

  app.decorate('requireMember', (userId: string, roomId: string) => {
    const room = (qRoomById.get(roomId) || qRoomByCode.get(roomId)) as RoomRow | undefined;
    if (!room) throw new AppError(404, '房间不存在');
    const member = qMember.get(room.id, userId) as MemberRow | undefined;
    if (!member) throw new AppError(403, '你尚未加入该房间');
    if (member.status !== 'joined') throw new AppError(403, '等待房主批准中');
    return { room, member };
  });

  app.decorate('requireHost', (userId: string, roomId: string) => {
    const { room } = app.requireMember(userId, roomId);
    if (room.host_user_id !== userId) throw new AppError(403, '只有主控可以执行此操作');
    return room;
  });

  app.decorate('toRoomDto', roomDto);
  app.decorate('listMembers', listMembers);
  app.decorate('buildSnapshot', buildSnapshot);
  app.decorate('insertSystemMessage', insertSystemMessage);
  app.decorate('isOnline', isOnline);

  app.decorate('broadcast', (roomId: string, event: ServerEvent) => {
    io.of('/room').to(roomId).emit('event', event);
  });
  // 角色被顶替：把被顶者的所有连接踢出房间频道（他随后会收到 evicted 事件并回到选角色页）
  app.decorate('disconnectUser', (roomId: string, userId: string) => {
    const nsp = io.of('/room');
    for (const [, s] of nsp.sockets) {
      const u = (s.data as { user?: UserRow }).user;
      if (u?.id === userId && s.rooms.has(roomId)) s.leave(roomId);
    }
    presenceOf(roomId, userId).sockets.clear();
  });

  // ffmpeg 拉流中途断掉：所有人都会停在最后一片，这里广播一条系统消息提示重新选片
  onRemuxFailed((session, message) => {
    const roomId = session.roomId;
    if (!roomId) return;
    const st = getState(roomId);
    const seq = st.seq + 1;
    uSeqOnly.run(seq, roomId);
    insertSystemMessage(roomId, message, { action: 'media_error' });
    io.of('/room').to(roomId).emit('event', {
      type: 'system',
      eventId: randomId(10),
      roomId,
      userId: 'system',
      username: 'system',
      seq,
      serverTime: now(),
      text: message,
      target: { userId: 'system', action: 'media_error' },
    } satisfies ServerEvent);
  });

  // 转封装全部完成：通知房间里的 iOS 端切到系统原生播放器（只有写完 ENDLIST 的列表才不会被当成直播）
  onRemuxDone((session) => {
    const roomId = session.roomId;
    if (!roomId) return;
    const st = getState(roomId);
    const seq = st.seq + 1;
    uSeqOnly.run(seq, roomId);
    io.of('/room').to(roomId).emit('event', {
      type: 'system',
      eventId: randomId(10),
      roomId,
      userId: 'system',
      username: 'system',
      seq,
      serverTime: now(),
      text: '',
      target: { userId: 'system', action: 'media_ready' },
    } satisfies ServerEvent);
  });

  /** 把房间内某个事件落库并广播，返回带 seq/serverTime 的事件 */
  const commitEvent = (room: RoomRow, user: UserRow, evt: ClientEvent): ServerEvent | null => {
    const st = getState(room.id);
    const seq = st.seq + 1;
    const serverTime = now();
    const position = typeof evt.position === 'number' && evt.position >= 0 ? evt.position : st.position;
    const rate = typeof evt.rate === 'number' && evt.rate > 0 && evt.rate <= 4 ? evt.rate : st.rate;

    const out: ServerEvent = {
      ...evt,
      eventId: randomId(10),
      roomId: room.id,
      userId: user.id,
      username: user.nickname,
      seq,
      serverTime,
    };

    // 播控类事件必须有片源
    if (CONTROL_TYPES.has(evt.type) && !st.media_json) return null;

    switch (evt.type) {
      case 'play':
        uState.run(st.media_json, 'playing', position, serverTime, rate, seq, room.id);
        break;
      case 'pause':
        uState.run(st.media_json, 'paused', position, serverTime, rate, seq, room.id);
        break;
      case 'seek':
        if (!st.media_json) return null;
        uState.run(st.media_json, st.state, position, serverTime, rate, seq, room.id);
        break;
      case 'rate':
        if (!st.media_json) return null;
        // 改倍速时以当前位置为新基准，避免进度跳变
        uState.run(st.media_json, st.state, position, serverTime, rate, seq, room.id);
        out.rate = rate;
        break;
      case 'heartbeat':
        uState.run(st.media_json, st.state, position, serverTime, rate, seq, room.id);
        break;
      case 'track': {
        const audioTrack = typeof evt.audioTrack === 'number' && Number.isInteger(evt.audioTrack) && evt.audioTrack >= 0 ? evt.audioTrack : null;
        if (audioTrack === null) return null;
        uAudioTrack.run(audioTrack, seq, room.id);
        out.audioTrack = audioTrack;
        break;
      }
      case 'chat': {
        const text = sanitizeText(evt.text);
        if (!text) return null;
        out.text = text;
        iMessage.run(out.eventId, room.id, user.id, 'text', text, null, serverTime);
        uSeqOnly.run(seq, room.id);
        break;
      }
      case 'buffer':
        uSeqOnly.run(seq, room.id);
        break;
      default:
        return null;
    }
    uActive.run(serverTime, room.id);
    io.of('/room').to(room.id).emit('event', out);
    return out;
  };

  // ---------- 主控迁移 ----------
  setInterval(() => {
    for (const [roomId, users] of presence) {
      if (users.size === 0) continue;
      const room = qRoomById.get(roomId) as RoomRow | undefined;
      if (!room) continue;
      // 主控活性以 Socket 连接为准（engine.io 自身心跳会清理死连接）；
      // 应用层 heartbeat 只在播放中发送，不能用作活性判断，否则暂停/后台标签页会被误判掉线来回迁移
      const host = users.get(room.host_user_id);
      const hostAlive = !!host && host.sockets.size > 0;
      if (hostAlive) continue;
      const members = qMembers.all(room.id) as MemberRow[];
      const candidates = members
        .filter((m) => m.status === 'joined' && m.user_id !== room.host_user_id)
        .filter((m) => {
          const p = users.get(m.user_id);
          return p && p.sockets.size > 0;
        });
      if (candidates.length === 0) continue;
      const next = candidates[0];
      uHost.run(next.user_id, room.id);
      // 所有人都能播控时主控只是心跳来源，不必刷系统消息
      if (room.control_policy !== 'all') insertSystemMessage(room.id, `${next.nickname} 成为新的主控`, { action: 'host', userId: next.user_id });
      const st = getState(room.id);
      const evt: ServerEvent = {
        type: 'system',
        target: { userId: next.user_id, action: 'host' },
        eventId: randomId(10),
        roomId: room.id,
        userId: 'system',
        username: 'system',
        seq: st.seq + 1,
        serverTime: now(),
      };
      uSeqOnly.run(evt.seq, room.id);
      io.of('/room').to(room.id).emit('event', evt);
    }
  }, config.heartbeatIntervalMs).unref();

  // ---------- 连接 ----------
  const nsp = io.of('/room');

  nsp.use((socket, next) => {
    const user = app.resolveSessionUser(socket.handshake.headers.cookie);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    next();
  });

  const joinedRooms = new Map<string, string>(); // socketId -> roomId

  const broadcastPresence = (roomId: string) => {
    nsp.to(roomId).emit('presence', listMembers(roomId));
  };

  nsp.on('connection', (socket: Socket) => {
    const user = socket.data.user as UserRow;

    socket.on('ping:clock', (payload: { t0: number }, ack?: (r: unknown) => void) => {
      const res = { t0: payload?.t0, serverTime: now() };
      if (typeof ack === 'function') ack(res);
      else socket.emit('pong:clock', res);
    });

    socket.on('join', (payload: { roomId?: string }, ack?: (r: unknown) => void) => {
      try {
        const roomId = payload?.roomId || '';
        const { room, member } = app.requireMember(user.id, roomId);
        const prev = joinedRooms.get(socket.id);
        if (prev && prev !== room.id) {
          socket.leave(prev);
          const p = presenceOf(prev, user.id);
          p.sockets.delete(socket.id);
          broadcastPresence(prev);
        }
        socket.join(room.id);
        joinedRooms.set(socket.id, room.id);
        const p = presenceOf(room.id, user.id);
        p.sockets.add(socket.id);
        p.lastSeen = now();
        uActive.run(now(), room.id);
        broadcastPresence(room.id);
        const snap = buildSnapshot(room);
        if (typeof ack === 'function') ack({ ok: true, snapshot: snap, you: { userId: user.id, isHost: room.host_user_id === user.id, status: member.status } });
        else socket.emit('snapshot', snap);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'join failed';
        if (typeof ack === 'function') ack({ ok: false, error: msg });
        else socket.emit('error:message', msg);
      }
    });

    socket.on('event', (payload: { roomId?: string; event?: ClientEvent }, ack?: (r: unknown) => void) => {
      try {
        const roomId = payload?.roomId || '';
        const evt = payload?.event;
        if (!roomId || !evt || typeof evt.type !== 'string') throw new AppError(400, '事件格式错误');
        const { room } = app.requireMember(user.id, roomId);
        if (joinedRooms.get(socket.id) !== room.id) throw new AppError(403, '请先加入房间');
        const p = presenceOf(room.id, user.id);
        p.lastSeen = now();
        if (CONTROL_TYPES.has(evt.type) && !canControl(room, user.id)) throw new AppError(403, '当前只有主控可以操作播放');
        const committed = commitEvent(room, user, evt);
        if (typeof ack === 'function') ack({ ok: !!committed, event: committed });
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'event failed';
        if (typeof ack === 'function') ack({ ok: false, error: msg });
        else socket.emit('error:message', msg);
      }
    });

    socket.on('speaking', (payload: { roomId?: string; speaking?: boolean }) => {
      const roomId = payload?.roomId;
      if (!roomId || joinedRooms.get(socket.id) !== roomId) return;
      socket.to(roomId).emit('speaking', { userId: user.id, speaking: !!payload.speaking });
    });

    socket.on('disconnect', () => {
      const roomId = joinedRooms.get(socket.id);
      joinedRooms.delete(socket.id);
      if (!roomId) return;
      const p = presenceOf(roomId, user.id);
      p.sockets.delete(socket.id);
      if (p.sockets.size === 0) presence.get(roomId)?.delete(user.id);
      broadcastPresence(roomId);
    });
  });

  // 房主批准后通知申请者的所有 socket
  app.decorate('notifyApproved', (roomId: string, userId: string) => {
    const p = presence.get(roomId)?.get(userId);
    if (!p) return;
    for (const sid of p.sockets) io.of('/room').to(sid).emit('approved', { roomId });
  });

  app.addHook('onClose', async () => {
    io.close();
    // 退出时清掉 remux 临时目录
    try {
      for (const d of fs.readdirSync(config.remuxDir)) {
        fs.rmSync(`${config.remuxDir}/${d}`, { recursive: true, force: true });
      }
    } catch {
      /* ignore */
    }
  });

  return io;
}

declare module 'fastify' {
  interface FastifyInstance {
    notifyApproved(roomId: string, userId: string): void;
  }
}

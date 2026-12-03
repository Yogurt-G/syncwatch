import type { FastifyRequest } from 'fastify';

export class AppError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface UserRow {
  id: string;
  nickname: string;
  created_at: number;
}

export interface WebdavConfigRow {
  id: string;
  user_id: string;
  url: string;
  username: string;
  password_enc: string;
}

export interface RoomRow {
  id: string;
  code: string;
  owner_id: string;
  host_user_id: string;
  password_hash: string | null;
  join_policy: 'open' | 'approval';
  control_policy: 'host' | 'all';
  buffer_policy: 'free' | 'wait';
  created_at: number;
  last_active_at: number;
}

export interface MemberRow {
  room_id: string;
  user_id: string;
  nickname: string;
  status: 'pending' | 'joined';
  joined_at: number;
  /** 角色预设 0-3，NULL 表示尚未选角色（旧数据） */
  role?: number | null;
}

export interface RoomStateRow {
  room_id: string;
  media_json: string | null;
  state: 'idle' | 'playing' | 'paused';
  position: number;
  base_server_time: number;
  rate: number;
  seq: number;
  audio_track: number | null;
}

export interface MessageRow {
  id: string;
  room_id: string;
  user_id: string;
  type: 'text' | 'system' | 'media';
  text: string;
  meta_json: string | null;
  created_at: number;
}

export interface MediaInfo {
  sourceId: string;
  name: string;
  path: string;
  mode: 'proxy' | 'remux';
  url: string;
  /** 原文件直出地址（桌面端 mpv 用） */
  directUrl?: string;
  /** remux 是否已全部完成（iOS 原生 HLS 需要 ENDLIST，否则会被当成直播） */
  remuxReady?: boolean;
  /** 外挂字幕（OpenList 里的独立字幕文件，服务端转成 VTT 后分发） */
  subtitlePath?: string;
  subtitleName?: string;
  subtitleUrl?: string;
  /** 外挂弹幕（OpenList 里的 Bilibili/弹弹play XML，服务端解析成 JSON 分发） */
  danmakuPath?: string;
  danmakuName?: string;
  danmakuUrl?: string;
  duration?: number;
  setBy: string;
}

/** 前端可发送的房间事件 */
export type ClientEventType = 'play' | 'pause' | 'seek' | 'rate' | 'track' | 'buffer' | 'heartbeat' | 'chat';

export interface ClientEvent {
  type: ClientEventType;
  position?: number;
  rate?: number;
  audioTrack?: number;
  buffering?: boolean;
  bufferedAhead?: number;
  text?: string;
  clientTime?: number;
}

export interface ServerEvent {
  type: ClientEventType | 'media' | 'system';
  eventId: string;
  roomId: string;
  userId: string;
  username: string;
  seq: number;
  serverTime: number;
  position?: number;
  rate?: number;
  audioTrack?: number;
  buffering?: boolean;
  bufferedAhead?: number;
  text?: string;
  media?: MediaInfo | null;
  target?: { userId: string; action: string };
}

export interface MemberDto {
  userId: string;
  nickname: string;
  online: boolean;
  isHost: boolean;
  status: 'pending' | 'joined';
  speaking?: boolean;
  role: number | null;
  emoji?: string;
  color?: string;
}

/** 某个角色当前由谁占用 */
export interface RoleSeat {
  role: number;
  userId: string | null;
  online: boolean;
}

export interface RoomDto {
  id: string;
  code: string;
  ownerId: string;
  hostUserId: string;
  joinPolicy: string;
  controlPolicy: string;
  bufferPolicy: string;
  hasPassword: boolean;
}

export interface Snapshot {
  room: RoomDto;
  media: MediaInfo | null;
  state: 'idle' | 'playing' | 'paused';
  position: number;
  baseServerTime: number;
  rate: number;
  seq: number;
  audioTrack: number | null;
  members: MemberDto[];
  serverTime: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: UserRow;
  }
  interface FastifyInstance {
    requireMember(userId: string, roomId: string): { room: RoomRow; member: MemberRow };
    requireHost(userId: string, roomId: string): RoomRow;
    toRoomDto(room: RoomRow): RoomDto;
    listMembers(roomId: string): MemberDto[];
    buildSnapshot(room: RoomRow): Snapshot;
    broadcast(roomId: string, event: ServerEvent): void;
    insertSystemMessage(roomId: string, text: string, meta?: unknown): void;
    isOnline(roomId: string, userId: string): boolean;
    disconnectUser(roomId: string, userId: string): void;
  }
}

export type AuthedRequest = FastifyRequest & { user: UserRow };

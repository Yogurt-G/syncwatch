export interface MediaInfo {
  sourceId: string;
  name: string;
  path: string;
  mode: 'proxy' | 'remux';
  /** remux 时视频是否实时转码（源编码浏览器不支持） */
  videoMode?: 'copy' | 'transcode';
  url: string;
  /** 原文件直出地址，桌面端（mpv）用它绕过 remux */
  directUrl?: string;
  /** remux 是否已全部完成（iOS 原生 HLS 需要 ENDLIST，否则会被当成直播） */
  remuxReady?: boolean;
  /** 外挂字幕（OpenList 里的独立字幕文件，服务端转成 VTT） */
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

export type RoomState = 'idle' | 'playing' | 'paused';

export interface MemberDto {
  userId: string;
  nickname: string;
  online: boolean;
  isHost: boolean;
  status: 'pending' | 'joined';
  /** 角色预设 0-3（呆瓜 / 冰箱太毒 / q+1 / 马德堡） */
  role: number | null;
  emoji?: string;
  color?: string;
}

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
  state: RoomState;
  position: number;
  baseServerTime: number;
  rate: number;
  seq: number;
  audioTrack: number | null;
  members: MemberDto[];
  serverTime: number;
}

export type ClientEventType = 'play' | 'pause' | 'seek' | 'rate' | 'track' | 'buffer' | 'heartbeat' | 'chat';

export interface ClientEvent {
  type: ClientEventType;
  position?: number;
  rate?: number;
  audioTrack?: number;
  buffering?: boolean;
  bufferedAhead?: number;
  text?: string;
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
  media?: MediaInfo;
  target?: { userId: string; action: string };
}

export interface MessageDto {
  id: string;
  userId: string;
  type: 'text' | 'system' | 'media';
  text: string;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

export interface WebdavEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
  isVideo?: boolean;
  isSubtitle?: boolean;
  isDanmaku?: boolean;
}

/** 外挂弹幕单条（Bilibili/弹弹play XML 解析后） */
export interface DanmakuItem {
  /** 出现时间（秒） */
  t: number;
  /** 1 滚动，4 底部，5 顶部，6 逆向（按滚动处理） */
  m: 1 | 4 | 5 | 6;
  /** 字号，25 = 默认 */
  s: number;
  /** 十进制 RGB */
  c: number;
  x: string;
}

export interface Me {
  user: { id: string; nickname: string; created_at: number };
  livekitEnabled: boolean;
  ffmpegAvailable: boolean;
}

import type { Me, RoomDto, RoleSeat, Snapshot, WebdavEntry, MessageDto, MediaInfo } from '@/types';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error || `请求失败 (${res.status})`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const api = {
  me: () => request<Me>('GET', '/api/me'),
  setNickname: (nickname: string) => request<{ user: Me['user'] }>('PATCH', '/api/me', { nickname }),

  getWebdav: () => request<{ url: string; username: string; hasPassword: boolean; global?: boolean } | null>('GET', '/api/webdav/config'),
  putWebdav: (p: { url: string; username: string; password?: string; probe?: boolean }) =>
    request<{ ok: boolean; url: string; username: string }>('PUT', '/api/webdav/config', p),
  deleteWebdav: () => request<{ ok: boolean }>('DELETE', '/api/webdav/config'),
  listWebdav: (path: string) => request<{ path: string; entries: WebdavEntry[] }>('GET', `/api/webdav/list?path=${encodeURIComponent(path)}`),

  createRoom: (p: { password?: string; joinPolicy?: string; controlPolicy?: string; bufferPolicy?: string; nickname?: string }) =>
    request<{ room: RoomDto; inviteUrl: string }>('POST', '/api/rooms', p),
  roomByCode: (code: string) =>
    request<{ room: RoomDto; memberStatus: 'pending' | 'joined' | null; onlineCount: number }>('GET', `/api/rooms/code/${encodeURIComponent(code)}`),
  joinByCode: (code: string, p: { password?: string; nickname?: string }) =>
    request<{ room: RoomDto; memberStatus: 'pending' | 'joined'; inviteUrl: string }>('POST', `/api/rooms/code/${encodeURIComponent(code)}/join`, p),
  room: (id: string) => request<{ snapshot: Snapshot; you: { userId: string; isHost: boolean } }>('GET', `/api/rooms/${id}`),
  roomSingle: (role?: number) =>
    request<
      | { snapshot: Snapshot; you: { userId: string; isHost: boolean }; inviteUrl: string }
      | { needRole: true; seats: RoleSeat[] }
    >('GET', `/api/room/single${role !== undefined ? `?role=${role}` : ''}`),
  messages: (id: string, since = 0) => request<{ messages: MessageDto[] }>('GET', `/api/rooms/${id}/messages?since=${since}`),
  updateRoom: (id: string, p: Partial<Pick<RoomDto, 'joinPolicy' | 'controlPolicy' | 'bufferPolicy'>>) =>
    request<{ room: RoomDto }>('PATCH', `/api/rooms/${id}`, p),
  setHost: (id: string, userId: string) => request<{ ok: boolean }>('POST', `/api/rooms/${id}/host`, { userId }),
  approve: (id: string, userId: string, reject = false) =>
    request<{ ok: boolean }>('POST', `/api/rooms/${id}/approve`, { userId, reject }),
  setMedia: (id: string, p: { path: string; name?: string; mode?: 'auto' | 'proxy' | 'remux' | 'transcode' }) =>
    request<{ media: MediaInfo; event: ServerEventLike }>('POST', `/api/rooms/${id}/media`, p),
  clearMedia: (id: string) => request<{ ok: boolean }>('POST', `/api/rooms/${id}/media/clear`, {}),
  setSubtitle: (id: string, p: { path?: string; name?: string }) => request<{ media: MediaInfo }>('POST', `/api/rooms/${id}/subtitle`, p),
  setDanmaku: (id: string, p: { path?: string; name?: string }) => request<{ media: MediaInfo }>('POST', `/api/rooms/${id}/danmaku`, p),
  voice: (id: string) =>
    request<{ enabled: boolean; url?: string; token?: string; roomName?: string }>('GET', `/api/rooms/${id}/voice`),
};

interface ServerEventLike {
  seq: number;
}

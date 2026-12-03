import { io, type Socket } from 'socket.io-client';
import type { ClientEvent, ServerEvent, Snapshot, MemberDto } from '@/types';

export interface JoinAck {
  ok: boolean;
  snapshot: Snapshot;
  you: { userId: string; isHost: boolean; status: string };
  error?: string;
}

export interface EventAck {
  ok: boolean;
  event: ServerEvent | null;
  error?: string;
}

/** 第一个泛型 = 客户端监听的事件，第二个 = 客户端发出的事件 */
export type RoomSocket = Socket<
  {
    'event': (e: ServerEvent) => void;
    'presence': (members: MemberDto[]) => void;
    'approved': (p: { roomId: string }) => void;
    'speaking': (p: { userId: string; speaking: boolean }) => void;
    'error:message': (msg: string) => void;
    'snapshot': (s: Snapshot) => void;
  },
  {
    'join': (p: { roomId: string }, ack: (r: JoinAck) => void) => void;
    'event': (p: { roomId: string; event: ClientEvent }, ack: (r: EventAck) => void) => void;
    'ping:clock': (p: { t0: number }, ack: (r: { t0: number; serverTime: number }) => void) => void;
    'speaking': (p: { roomId: string; speaking: boolean }) => void;
  }
>;

export const socket: RoomSocket = io('/room', { autoConnect: false, transports: ['websocket', 'polling'] });

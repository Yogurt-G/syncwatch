import type { FastifyInstance, FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import { db, now } from './db';
import { config } from './config';
import { randomId } from './crypto';
import type { UserRow } from './types';

const SESSION_TTL_MS = config.sessionTtlDays * 24 * 3600 * 1000;

const qUserBySession = db.prepare(
  'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?'
);
const qUser = db.prepare('SELECT * FROM users WHERE id = ?');
const iUser = db.prepare('INSERT INTO users (id, nickname, created_at) VALUES (?, ?, ?)');
const iSession = db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)');
const uSession = db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?');
const uNickname = db.prepare('UPDATE users SET nickname = ? WHERE id = ?');

// 不再生成随机用户名：身份只由角色预设（呆瓜/冰箱太毒/q+1/马德堡）决定
export function createUser(nickname?: string): UserRow {
  const id = randomId(12);
  const nick = (nickname || '').trim() || '观众';
  iUser.run(id, nick.slice(0, 24), now());
  return qUser.get(id) as UserRow;
}

export function setNickname(userId: string, nickname: string) {
  const n = nickname.trim().slice(0, 24);
  if (!n) return;
  uNickname.run(n, userId);
}

export function issueSession(reply: FastifyReply, userId: string) {
  const token = randomId(32);
  iSession.run(token, userId, now() + SESSION_TTL_MS);
  reply.setCookie(config.sessionCookie, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    secure: config.publicUrl.startsWith('https://'),
  });
}

export default async function authPlugin(app: FastifyInstance) {
  await app.register(cookie);

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') && !req.url.startsWith('/m/') && !req.url.startsWith('/s/') && !req.url.startsWith('/d/')) return;

    const token = req.cookies[config.sessionCookie];
    let user: UserRow | undefined;
    if (token) user = qUserBySession.get(token, now()) as UserRow | undefined;

    if (!user) {
      // 首次访问自动创建匿名账号
      user = createUser();
    }
    if (!token || !qUserBySession.get(token, now())) {
      issueSession(reply, user.id);
    } else {
      uSession.run(now() + SESSION_TTL_MS, token);
    }
    req.user = user;
  });

  // 供 Socket.IO 握手复用
  app.decorate('resolveSessionUser', (cookieHeader: string | undefined): UserRow | undefined => {
    if (!cookieHeader) return undefined;
    const pair = cookieHeader.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${config.sessionCookie}=`));
    if (!pair) return undefined;
    const token = pair.slice(config.sessionCookie.length + 1);
    return qUserBySession.get(token, now()) as UserRow | undefined;
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    resolveSessionUser(cookieHeader: string | undefined): UserRow | undefined;
  }
}

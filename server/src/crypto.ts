import crypto from 'node:crypto';
import { config } from './config';

// ---------- 通用 ----------
export function randomId(bytes = 16): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

// ---------- WebDAV 凭证加密（AES-256-GCM） ----------
const aesKey = crypto.createHash('sha256').update(`sw-aes:${config.secretKey}`).digest();

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export function decrypt(payload: string): string {
  const [ivB64, tagB64, encB64] = payload.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encB64, 'base64')), decipher.final()]).toString('utf8');
}

// ---------- 签名 token（HMAC-SHA256） ----------
function hmac(data: string): string {
  return crypto.createHmac('sha256', `sw-hmac:${config.secretKey}`).update(data).digest('base64url');
}

export function signToken(payload: Record<string, unknown>, ttlSec: number): string {
  const body = b64url(JSON.stringify({ ...payload, e: Math.floor(Date.now() / 1000) + ttlSec }));
  return `${body}.${hmac(body)}`;
}

export function verifyToken<T = Record<string, unknown>>(token: string): (T & { e?: number }) | null {
  const dot = token.lastIndexOf('.');
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = hmac(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T & { e?: number };
    if (typeof payload.e === 'number' && payload.e < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------- 密码哈希 ----------
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return true;
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(password, salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(calc, 'hex'));
}

// ---------- LiveKit JWT ----------
export function livekitToken(identity: string, roomName: string, ttlSec = 6 * 3600): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({
      iss: config.livekit.apiKey,
      sub: identity,
      name: identity,
      jti: randomId(8),
      nbf: now - 10,
      exp: now + ttlSec,
      video: { roomJoin: true, room: roomName, canPublish: true, canSubscribe: true },
    }),
  );
  const sig = crypto.createHmac('sha256', config.livekit.apiSecret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

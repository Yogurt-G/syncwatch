import Fastify from 'fastify';
import { config } from './config';
import authPlugin from './auth';
import routes from './routes';
import { setupRealtime } from './realtime';
import { startRemuxCleanup } from './media/remux';
import { AppError } from './types';
import { cleanExpiredSessions } from './db';

export async function start() {
  // maxParamLength：/m/:token 路径参数是 ~200 字符的签名 token，默认 100 会返回 414
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' }, bodyLimit: 64 * 1024, trustProxy: true, maxParamLength: 1024 });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.message });
    const e = err as Error & { statusCode?: number; code?: string };
    if (e.code === 'FST_ERR_CTP_BODY_JSON_PARSE') return reply.code(400).send({ error: '请求体不是合法 JSON' });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    req.log.error(e);
    return reply.code(500).send({ error: '服务器内部错误' });
  });

  app.get('/health', async () => ({
    ok: true,
    ffmpeg: config.ffmpegAvailable,
    livekit: !!(config.livekit.url && config.livekit.apiKey),
    ephemeralSecret: config.ephemeralSecret,
  }));

  // 直接调用而非 app.register：hook 与 decorate 必须挂在根实例，routes 插件才能读到 req.user
  await authPlugin(app);
  await routes(app);
  setupRealtime(app, app.server);
  startRemuxCleanup();
  cleanExpiredSessions();
  setInterval(cleanExpiredSessions, 3600_000).unref();

  if (config.ephemeralSecret) app.log.warn('未设置 SECRET_KEY，使用随机密钥：重启后会话与 WebDAV 凭证将失效');
  if (!config.ffmpegAvailable) app.log.warn(`未检测到 ffmpeg（${config.ffmpegBin}），MKV 等格式无法转封装`);

  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info(`同映后端已启动 :${config.port}  ffmpeg=${config.ffmpegAvailable}  livekit=${!!config.livekit.url}`);
  return app;
}

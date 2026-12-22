import cors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';
import { toPublicPlayer } from './domain/types.js';
import { HttpError, badRequest, tooManyRequests, unauthorized } from './lib/errors.js';
import { AuthService } from './services/authService.js';
import { LeaderboardService } from './services/leaderboardService.js';
import { RaceService, serializeBest } from './services/raceService.js';
import type { CacheStore, DataStore } from './store/interfaces.js';

export interface AppDependencies {
  store: DataStore;
  cache: CacheStore;
  config: AppConfig;
}

const SERVICE_VERSION = '1.0.0';

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const { store, cache, config } = deps;
  const app = Fastify({
    logger: config.nodeEnv === 'test' ? false : { level: process.env.LOG_LEVEL || 'info' },
    trustProxy: config.trustProxy,
    bodyLimit: 64 * 1024,
  });

  if (config.corsOrigins.length > 0) {
    await app.register(cors, {
      origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
      methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86400,
    });
  }

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (!reply.getHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.addHook('onClose', async () => {
    await Promise.allSettled([cache.close(), store.close()]);
  });

  const auth = new AuthService(store, cache, config);
  const races = new RaceService(store, cache, config);
  const leaderboard = new LeaderboardService(store, cache, config);

  async function enforceRateLimit(key: string, limit: number, windowSeconds = 60): Promise<void> {
    const count = await cache.incr(`rl:${key}`, windowSeconds);
    if (count > limit) throw tooManyRequests();
  }

  async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) throw unauthorized('缺少车手登录凭证');
    const token = header.slice(7).trim();
    if (!token) throw unauthorized('缺少车手登录凭证');
    const result = await auth.verifyToken(token);
    request.player = result.player;
    request.authPayload = result.payload;
  }

  const requirePlayer = (request: FastifyRequest) => {
    if (!request.player || !request.authPayload) throw unauthorized();
    return { player: request.player, payload: request.authPayload };
  };

  // -------------------------------------------------------------------------
  // Health
  // -------------------------------------------------------------------------
  app.get('/api/health', async (_request, reply) => {
    const [dbCheck, cacheCheck] = await Promise.allSettled([store.ping(), cache.ping()]);
    const dbUp = dbCheck.status === 'fulfilled';
    const cacheUp = cacheCheck.status === 'fulfilled';
    const ok = dbUp && cacheUp;
    return reply.code(ok ? 200 : 503).send({
      ok,
      service: 'vesper-api',
      version: SERVICE_VERSION,
      mode: config.storeMode,
      time: new Date(config.clock()).toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      dependencies: {
        mysql: store.kind === 'memory' ? 'memory' : dbUp ? 'up' : 'down',
        redis: cache.kind === 'memory' ? 'memory' : cacheUp ? 'up' : 'down',
      },
    });
  });

  // -------------------------------------------------------------------------
  // Auth & profile
  // -------------------------------------------------------------------------
  app.post('/api/auth/guest', async (request, reply) => {
    await enforceRateLimit(`auth:${request.ip}`, config.rateLimits.authPerMinute);
    return reply.code(201).send(await auth.guest(request.body));
  });

  app.post('/api/auth/register', async (request, reply) => {
    await enforceRateLimit(`auth:${request.ip}`, config.rateLimits.authPerMinute);
    return reply.code(201).send(await auth.register(request.body));
  });

  app.post('/api/auth/login', async (request, reply) => {
    await enforceRateLimit(`auth:${request.ip}`, config.rateLimits.authPerMinute);
    return reply.send(await auth.login(request.body));
  });

  app.post('/api/auth/upgrade', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    await enforceRateLimit(`auth-upgrade:${request.ip}`, config.rateLimits.authPerMinute);
    return reply.send(await auth.upgradeGuest(player, request.body));
  });

  app.post('/api/auth/logout', { preHandler: [authenticate] }, async (request, reply) => {
    const { payload } = requirePlayer(request);
    await auth.logout(payload);
    return reply.send({ ok: true });
  });

  app.get('/api/me', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    return reply.send({ player: toPublicPlayer(player) });
  });

  /** 完整车手云端存档：档案统计、钱包、偏好、各难度个人最佳（含最快圈）与最近比赛。 */
  app.get('/api/me/data', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    const [bests, races] = await Promise.all([
      store.getAllPlayerBests(player.id),
      store.getRecentRaces(player.id, 30),
    ]);
    return reply.send({
      player: toPublicPlayer(player),
      personalBests: bests.map((pb) => serializeBest(pb)).filter(Boolean),
      recentRaces: races.map((r) => ({
        id: r.id, trackId: r.trackId, carId: r.carId, difficulty: r.difficulty, placement: r.placement,
        fieldSize: r.fieldSize, totalTimeMs: r.totalTimeMs, bestLapMs: r.bestLapMs,
        coinsCollected: r.coinsCollected, nitroCollected: r.nitroCollected, lapTimesMs: r.lapTimesMs,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  });

  app.patch('/api/me', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    await enforceRateLimit(`profile:${player.id}`, 12);
    const updated = await auth.rename(player.id, request.body);
    return reply.send({ player: toPublicPlayer(updated) });
  });

  app.patch('/api/me/preferences', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    await enforceRateLimit(`prefs:${player.id}`, 120);
    const updated = await auth.updatePreferences(player, request.body);
    return reply.send({ player: toPublicPlayer(updated) });
  });

  // -------------------------------------------------------------------------
  // Race tickets & result submission
  // -------------------------------------------------------------------------
  app.post('/api/races/start', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    await enforceRateLimit(`race-start:${player.id}`, config.rateLimits.raceStartPerMinute);
    return reply.code(201).send(await races.startRace(player, request.body));
  });

  app.post('/api/races/finish', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    await enforceRateLimit(`race-finish:${player.id}`, config.rateLimits.raceFinishPerMinute);
    return reply.code(201).send(await races.finishRace(player, request.body));
  });

  app.get('/api/races/recent', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    const query = request.query as { limit?: unknown };
    return reply.send(await leaderboard.getRecent(player, query.limit));
  });

  // -------------------------------------------------------------------------
  // Leaderboards
  // -------------------------------------------------------------------------
  app.get('/api/leaderboard', async (request, reply) => {
    await enforceRateLimit(`lb:${request.ip}`, config.rateLimits.leaderboardPerMinute);
    const payload = await leaderboard.getBoard(request.query as Record<string, unknown>);
    reply.header('Cache-Control', 'public, max-age=10, stale-while-revalidate=20');
    return reply.send(payload);
  });

  app.get('/api/leaderboard/me', { preHandler: [authenticate] }, async (request, reply) => {
    const { player } = requirePlayer(request);
    await enforceRateLimit(`lb-me:${player.id}`, 120);
    return reply.send(await leaderboard.getMyStanding(player, request.query as Record<string, unknown>));
  });

  app.setNotFoundHandler(async (_request, reply) => {
    return reply.code(404).send({ error: '接口不存在', code: 'NOT_FOUND' });
  });

  app.setErrorHandler(async (error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code, ...(error.details !== undefined ? { details: error.details } : {}) });
    }
    const err = error as Error & { statusCode?: number; code?: string };
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send({
        error: err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? '请求体不是合法的 JSON' : '请求格式不正确',
        code: 'BAD_REQUEST',
      });
    }
    if (config.nodeEnv !== 'test') request.log.error({ err }, 'Unhandled API error');
    return reply.code(500).send({ error: '服务器内部错误，请稍后再试', code: 'INTERNAL_ERROR' });
  });

  return app;
}

export { badRequest };

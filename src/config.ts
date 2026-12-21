export type StoreMode = 'mysql-redis' | 'memory';

export interface AppConfig {
  nodeEnv: string;
  isProduction: boolean;
  host: string;
  port: number;
  storeMode: StoreMode;
  databaseUrl: string;
  redisUrl: string;
  redisPrefix: string;
  jwtSecret: string;
  jwtTtlSeconds: number;
  bcryptRounds: number;
  corsOrigins: string[];
  trustProxy: boolean | string;
  minLapMs: number;
  maxLapMs: number;
  maxTotalMs: number;
  maxLineDeltaMs: number;
  raceTicketTtlSeconds: number;
  leaderboardCacheTtlSeconds: number;
  rateLimits: {
    authPerMinute: number;
    raceStartPerMinute: number;
    raceFinishPerMinute: number;
    leaderboardPerMinute: number;
  };
  clock: () => number;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`环境变量 ${name} 必须是 ${min}..${max} 之间的整数`);
  }
  return value;
}

/**
 * 读取并校验环境变量。生产环境缺失 JWT_SECRET 或数据库配置时直接抛错（fail fast），
 * 避免带着不安全的默认值上线。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';
  const storeMode: StoreMode = env.STORE_MODE === 'memory' ? 'memory' : 'mysql-redis';
  const jwtSecret = env.JWT_SECRET || (storeMode === 'memory' ? 'vesper-memory-test-secret-not-for-production-use' : '');
  if (isProduction && (!jwtSecret || jwtSecret.length < 32)) {
    throw new Error('生产环境必须设置至少 32 个字符的 JWT_SECRET');
  }
  if (storeMode === 'mysql-redis') {
    if (!env.DATABASE_URL) throw new Error('缺少 DATABASE_URL（MySQL 连接串）');
    if (!env.REDIS_URL && !isProduction) env.REDIS_URL = 'redis://127.0.0.1:6379/0';
    if (!env.REDIS_URL) throw new Error('缺少 REDIS_URL（Redis 连接串）');
  }
  const corsOrigins = (env.CORS_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    nodeEnv,
    isProduction,
    host: env.HOST || '127.0.0.1',
    port: intEnv(env, 'PORT', 3000, 1, 65535),
    storeMode,
    databaseUrl: env.DATABASE_URL || '',
    redisUrl: env.REDIS_URL || '',
    redisPrefix: env.REDIS_PREFIX || 'vesper:',
    jwtSecret,
    jwtTtlSeconds: intEnv(env, 'JWT_TTL_SECONDS', 30 * 24 * 3600, 300),
    bcryptRounds: intEnv(env, 'BCRYPT_ROUNDS', 10, 8, 14),
    corsOrigins,
    trustProxy: env.TRUST_PROXY === 'true' ? true : env.TRUST_PROXY === 'false' || !env.TRUST_PROXY ? false : env.TRUST_PROXY,
    minLapMs: intEnv(env, 'MIN_LAP_MS', 20_000, 1_000),
    maxLapMs: intEnv(env, 'MAX_LAP_MS', 600_000, 10_000),
    maxTotalMs: intEnv(env, 'MAX_TOTAL_MS', 3_600_000, 10_000),
    maxLineDeltaMs: intEnv(env, 'MAX_LINE_DELTA_MS', 30_000, 1_000),
    raceTicketTtlSeconds: intEnv(env, 'RACE_TICKET_TTL_SECONDS', 3600, 60),
    leaderboardCacheTtlSeconds: intEnv(env, 'LEADERBOARD_CACHE_TTL_SECONDS', 30, 1),
    rateLimits: {
      authPerMinute: intEnv(env, 'AUTH_RATE_LIMIT_PER_MINUTE', 30, 1),
      raceStartPerMinute: intEnv(env, 'RACE_START_RATE_LIMIT_PER_MINUTE', 30, 1),
      raceFinishPerMinute: intEnv(env, 'RACE_FINISH_RATE_LIMIT_PER_MINUTE', 30, 1),
      leaderboardPerMinute: intEnv(env, 'LEADERBOARD_RATE_LIMIT_PER_MINUTE', 300, 1),
    },
    clock: () => Date.now(),
  };
}

/** 游戏内固定内容，服务端只接受这些合法 ID，避免脏数据进入排行榜。 */
export const GAME = {
  TRACK_IDS: ['costa-rosa'] as const,
  CAR_IDS: ['stratos', 'solaris', 'noctis'] as const,
  DIFFICULTIES: ['rookie', 'pro', 'legend'] as const,
  TOTAL_LAPS: 3,
  FIELD_SIZE: 6,
  MAX_COINS_PER_RACE: 300,
  MAX_NITRO_PICKUPS_PER_RACE: 60,
} as const;

export type TrackId = (typeof GAME.TRACK_IDS)[number];
export type CarId = (typeof GAME.CAR_IDS)[number];
export type Difficulty = (typeof GAME.DIFFICULTIES)[number];

export function isTrackId(value: unknown): value is TrackId {
  return typeof value === 'string' && (GAME.TRACK_IDS as readonly string[]).includes(value);
}
export function isCarId(value: unknown): value is CarId {
  return typeof value === 'string' && (GAME.CAR_IDS as readonly string[]).includes(value);
}
export function isDifficulty(value: unknown): value is Difficulty {
  return typeof value === 'string' && (GAME.DIFFICULTIES as readonly string[]).includes(value);
}

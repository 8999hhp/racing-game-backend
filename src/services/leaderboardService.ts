import { GAME, isDifficulty, isTrackId, type AppConfig, type CarId, type Difficulty, type TrackId } from '../config.js';
import { toPublicPlayer, type LeaderboardBoard, type PlayerRecord } from '../domain/types.js';
import { badRequest } from '../lib/errors.js';
import type { CacheStore, DataStore } from '../store/interfaces.js';
import { serializeBest } from './raceService.js';

export interface BoardEntry {
  rank: number;
  playerId: string;
  driverName: string;
  timeMs: number;
  bestRaceMs: number | null;
  bestLapMs: number | null;
  carId: CarId | null;
  updatedAt: string;
}

export interface BoardPayload {
  trackId: TrackId;
  difficulty: Difficulty;
  board: LeaderboardBoard;
  limit: number;
  total: number;
  generatedAt: string;
  cached: boolean;
  entries: BoardEntry[];
}

interface BoardQuery {
  trackId?: unknown;
  difficulty?: unknown;
  board?: unknown;
  limit?: unknown;
}

function parseQuery(query: BoardQuery): { trackId: TrackId; difficulty: Difficulty; board: LeaderboardBoard; limit: number } {
  const trackId = query.trackId === undefined || query.trackId === '' ? 'costa-rosa' : query.trackId;
  if (!isTrackId(trackId)) throw badRequest('trackId 不受支持');
  const difficulty = query.difficulty === undefined || query.difficulty === '' ? 'pro' : query.difficulty;
  if (!isDifficulty(difficulty)) throw badRequest('difficulty 只能是 rookie / pro / legend');
  const board = query.board === undefined || query.board === '' ? 'race' : query.board;
  if (board !== 'race' && board !== 'lap') throw badRequest('board 只能是 race 或 lap');
  let limit = 20;
  if (query.limit !== undefined && query.limit !== '') {
    limit = Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest('limit 必须是 1–100 的整数');
  }
  return { trackId, difficulty, board, limit };
}

export class LeaderboardService {
  constructor(
    private readonly store: DataStore,
    private readonly cache: CacheStore,
    private readonly config: AppConfig,
  ) {}

  /**
   * 排行榜热点数据走 Redis 缓存：版本号变更时旧缓存自然失效，
   * 只有刷新个人最佳成绩才会递增版本号。MySQL 始终是唯一事实来源。
   */
  async getBoard(rawQuery: BoardQuery): Promise<BoardPayload> {
    const { trackId, difficulty, board, limit } = parseQuery(rawQuery);
    const versionRaw = await this.cache.get(`lb:version:${trackId}:${difficulty}`);
    const version = Number(versionRaw ?? 0) || 0;
    const cacheKey = `lb:data:${trackId}:${difficulty}:${board}:${limit}:v${version}`;
    try {
      const hit = await this.cache.get(cacheKey);
      if (hit) return { ...(JSON.parse(hit) as Omit<BoardPayload, 'cached'>), cached: true };
    } catch { /* 缓存损坏则回源数据库 */ }

    const [rows, total] = await Promise.all([
      this.store.getLeaderboardRows(trackId, difficulty, board, limit),
      this.store.getLeaderboardCount(trackId, difficulty, board),
    ]);
    const payload: BoardPayload = {
      trackId, difficulty, board, limit, total,
      generatedAt: new Date(this.config.clock()).toISOString(),
      cached: false,
      entries: rows.map((row, index) => ({
        rank: index + 1,
        playerId: row.playerId,
        driverName: row.driverName,
        timeMs: (board === 'race' ? row.bestRaceMs : row.bestLapMs) ?? 0,
        bestRaceMs: row.bestRaceMs,
        bestLapMs: row.bestLapMs,
        carId: board === 'race' ? row.bestRaceCar : row.bestLapCar,
        updatedAt: row.updatedAt.toISOString(),
      })),
    };
    try {
      await this.cache.set(cacheKey, JSON.stringify(payload), this.config.leaderboardCacheTtlSeconds);
    } catch { /* 缓存写失败不影响查询结果 */ }
    return payload;
  }

  async getMyStanding(player: PlayerRecord, rawQuery: BoardQuery): Promise<Record<string, unknown>> {
    const { trackId, difficulty } = parseQuery(rawQuery);
    const pb = await this.store.getPlayerBests(player.id, trackId, difficulty);
    const hasRace = pb?.bestRaceMs != null;
    const hasLap = pb?.bestLapMs != null;
    const [raceRank, lapRank, totalPlayers] = await Promise.all([
      hasRace ? this.store.getPlayerRank(player.id, trackId, difficulty, 'race') : Promise.resolve(null),
      hasLap ? this.store.getPlayerRank(player.id, trackId, difficulty, 'lap') : Promise.resolve(null),
      this.store.getLeaderboardCount(trackId, difficulty, 'race'),
    ]);
    return {
      trackId, difficulty, player: toPublicPlayer(player), personalBest: serializeBest(pb),
      standing: { raceRank, lapRank, totalPlayers },
    };
  }

  async getRecent(player: PlayerRecord, rawLimit: unknown): Promise<Record<string, unknown>> {
    let limit = 8;
    if (rawLimit !== undefined && rawLimit !== '') {
      limit = Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw badRequest('limit 必须是 1–30 的整数');
    }
    const races = await this.store.getRecentRaces(player.id, limit);
    return {
      races: races.map((r) => ({
        id: r.id, trackId: r.trackId, carId: r.carId, difficulty: r.difficulty, placement: r.placement,
        fieldSize: r.fieldSize, totalTimeMs: r.totalTimeMs, bestLapMs: r.bestLapMs,
        coinsCollected: r.coinsCollected, nitroCollected: r.nitroCollected, lapTimesMs: r.lapTimesMs,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}

export { GAME };

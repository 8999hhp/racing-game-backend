import type { CarId, Difficulty, TrackId } from '../config.js';
import type {
  LeaderboardBoard,
  LeaderboardRow,
  PersonalBestRecord,
  PlayerPreferences,
  PlayerRecord,
  RaceResultInput,
  RaceResultRecord,
  RaceTicket,
  SaveRaceOutcome,
} from '../domain/types.js';
import {
  cloneLeaderboardRow,
  clonePersonalBest,
  clonePlayer,
  cloneRaceResult,
  emptyPersonalBest,
  type CacheStore,
  type CreatePlayerInput,
  type DataStore,
  type UpgradeGuestInput,
} from './interfaces.js';

function bestKey(playerId: string, trackId: string, difficulty: string): string {
  return `${playerId}|${trackId}|${difficulty}`;
}

/**
 * 仅供单元测试与无依赖本地演示使用的内存实现。
 * 语义与 MySQL / Redis 适配器保持一致；生产环境设置 STORE_MODE=mysql-redis。
 */
export class MemoryDataStore implements DataStore {
  readonly kind = 'memory';
  private players = new Map<string, PlayerRecord>();
  private usernames = new Map<string, string>();
  private results: RaceResultRecord[] = [];
  private bests = new Map<string, PersonalBestRecord>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}
  async ping(): Promise<void> {}

  async createPlayer(input: CreatePlayerInput): Promise<PlayerRecord> {
    if (this.players.has(input.id)) throw new Error('duplicate player id');
    if (input.username) {
      const uname = input.username.toLowerCase();
      if (this.usernames.has(uname)) {
        const err = new Error('duplicate username') as Error & { code?: string };
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      this.usernames.set(uname, input.id);
    }
    const record: PlayerRecord = {
      id: input.id, kind: input.kind, username: input.username, passwordHash: input.passwordHash,
      nickname: input.nickname, totalRaces: 0, totalWins: 0, bestRaceMs: null, bestLapMs: null,
      coins: 0, totalCoinsCollected: 0,
      preferences: { selectedCar: 'stratos', difficulty: 'pro', muted: false },
      createdAt: new Date(input.createdAt.getTime()), updatedAt: new Date(input.createdAt.getTime()),
    };
    this.players.set(record.id, record);
    return clonePlayer(record);
  }

  async findPlayerById(id: string): Promise<PlayerRecord | null> {
    const p = this.players.get(id);
    return p ? clonePlayer(p) : null;
  }

  async findPlayerByUsername(username: string): Promise<PlayerRecord | null> {
    const id = this.usernames.get(username.toLowerCase());
    if (!id) return null;
    return this.findPlayerById(id);
  }

  async updateNickname(id: string, nickname: string, now: Date): Promise<PlayerRecord | null> {
    const p = this.players.get(id);
    if (!p) return null;
    p.nickname = nickname;
    p.updatedAt = new Date(now.getTime());
    return clonePlayer(p);
  }

  async updatePreferences(id: string, preferences: PlayerPreferences, now: Date): Promise<PlayerRecord | null> {
    const p = this.players.get(id);
    if (!p) return null;
    p.preferences = { ...preferences };
    p.updatedAt = new Date(now.getTime());
    return clonePlayer(p);
  }

  async upgradeGuest(id: string, input: UpgradeGuestInput): Promise<PlayerRecord | null> {
    const p = this.players.get(id);
    if (!p || p.kind !== 'guest') return null;
    const uname = input.username.toLowerCase();
    if (this.usernames.has(uname)) {
      const err = new Error('duplicate username') as Error & { code?: string };
      err.code = 'ER_DUP_ENTRY';
      throw err;
    }
    p.kind = 'registered';
    p.username = uname;
    p.passwordHash = input.passwordHash;
    p.nickname = input.nickname;
    p.updatedAt = new Date(input.now.getTime());
    this.usernames.set(uname, p.id);
    return clonePlayer(p);
  }

  async saveRaceResult(input: RaceResultInput): Promise<SaveRaceOutcome> {
    const player = this.players.get(input.playerId);
    if (!player) throw new Error('player not found');
    const result: RaceResultRecord = { ...input, lapTimesMs: [...input.lapTimesMs], createdAt: new Date(input.createdAt.getTime()) };
    this.results.push(cloneRaceResult(result));

    player.totalRaces += 1;
    if (input.placement === 1) player.totalWins += 1;
    player.coins += input.coinsCollected;
    player.totalCoinsCollected += input.coinsCollected;
    if (player.bestRaceMs === null || input.totalTimeMs < player.bestRaceMs) player.bestRaceMs = input.totalTimeMs;
    if (player.bestLapMs === null || input.bestLapMs < player.bestLapMs) player.bestLapMs = input.bestLapMs;
    player.updatedAt = new Date(input.createdAt.getTime());

    const key = bestKey(input.playerId, input.trackId, input.difficulty);
    const prev = this.bests.get(key) ?? emptyPersonalBest(input.playerId, input.trackId, input.difficulty);
    const previousBestRaceMs = prev.bestRaceMs;
    const previousBestLapMs = prev.bestLapMs;
    const raceImproved = prev.bestRaceMs === null || input.totalTimeMs < prev.bestRaceMs;
    const lapImproved = prev.bestLapMs === null || input.bestLapMs < prev.bestLapMs;
    if (raceImproved) {
      prev.bestRaceMs = input.totalTimeMs;
      prev.bestRaceCar = input.carId;
      prev.bestRaceResultId = input.id;
      prev.bestRaceAt = new Date(input.createdAt.getTime());
    }
    if (lapImproved) {
      prev.bestLapMs = input.bestLapMs;
      prev.bestLapCar = input.carId;
      prev.bestLapResultId = input.id;
      prev.bestLapAt = new Date(input.createdAt.getTime());
    }
    this.bests.set(key, prev);
    return {
      result: cloneRaceResult(result), personalBest: clonePersonalBest(prev), raceImproved, lapImproved,
      previousBestRaceMs, previousBestLapMs,
    };
  }

  private metric(pb: PersonalBestRecord, board: LeaderboardBoard): number | null {
    return board === 'race' ? pb.bestRaceMs : pb.bestLapMs;
  }

  private rows(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): LeaderboardRow[] {
    const out: LeaderboardRow[] = [];
    for (const pb of this.bests.values()) {
      if (pb.trackId !== trackId || pb.difficulty !== difficulty) continue;
      const metric = this.metric(pb, board);
      if (metric === null) continue;
      const p = this.players.get(pb.playerId);
      if (!p) continue;
      const stampA = pb.bestRaceAt ? pb.bestRaceAt.getTime() : 0;
      const stampB = pb.bestLapAt ? pb.bestLapAt.getTime() : 0;
      out.push({
        playerId: p.id, driverName: p.nickname, bestRaceMs: pb.bestRaceMs, bestLapMs: pb.bestLapMs,
        bestRaceCar: pb.bestRaceCar, bestLapCar: pb.bestLapCar, updatedAt: new Date(Math.max(stampA, stampB)),
      });
    }
    out.sort((a, b) => {
      const ma = this.metric({ bestRaceMs: a.bestRaceMs, bestLapMs: a.bestLapMs } as PersonalBestRecord, board) ?? Infinity;
      const mb = this.metric({ bestRaceMs: b.bestRaceMs, bestLapMs: b.bestLapMs } as PersonalBestRecord, board) ?? Infinity;
      return ma !== mb ? ma - mb : a.playerId.localeCompare(b.playerId);
    });
    return out;
  }

  async getLeaderboardRows(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard, limit: number): Promise<LeaderboardRow[]> {
    return this.rows(trackId, difficulty, board).slice(0, limit).map(cloneLeaderboardRow);
  }

  async getLeaderboardCount(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): Promise<number> {
    return this.rows(trackId, difficulty, board).length;
  }

  async getPlayerBests(playerId: string, trackId: TrackId, difficulty: Difficulty): Promise<PersonalBestRecord | null> {
    const pb = this.bests.get(bestKey(playerId, trackId, difficulty));
    return pb ? clonePersonalBest(pb) : null;
  }

  async getAllPlayerBests(playerId: string): Promise<PersonalBestRecord[]> {
    const prefix = `${playerId}|`;
    return [...this.bests.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, pb]) => clonePersonalBest(pb));
  }

  async getPlayerRank(playerId: string, trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): Promise<number | null> {
    const list = this.rows(trackId, difficulty, board);
    const index = list.findIndex((r) => r.playerId === playerId);
    return index >= 0 ? index + 1 : null;
  }

  async getRecentRaces(playerId: string, limit: number): Promise<RaceResultRecord[]> {
    return this.results
      .filter((r) => r.playerId === playerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map(cloneRaceResult);
  }
}

export class MemoryCacheStore implements CacheStore {
  readonly kind = 'memory';
  private values = new Map<string, { value: string; expiresAt: number | null }>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  async init(): Promise<void> {}
  async close(): Promise<void> {}
  async ping(): Promise<void> {}

  private read(key: string): string | null {
    const item = this.values.get(key);
    if (!item) return null;
    if (item.expiresAt !== null && item.expiresAt <= this.now()) {
      this.values.delete(key);
      return null;
    }
    return item.value;
  }

  async get(key: string): Promise<string | null> {
    return this.read(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.values.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const raw = this.read(key);
    const next = (raw === null ? 0 : Number(raw)) + 1;
    const existing = this.values.get(key);
    this.values.set(key, {
      value: String(next),
      expiresAt: ttlSeconds !== undefined ? (existing && raw !== null && existing.expiresAt !== null ? existing.expiresAt : this.now() + ttlSeconds * 1000) : null,
    });
    return next;
  }

  async getdel(key: string): Promise<string | null> {
    const raw = this.read(key);
    this.values.delete(key);
    return raw;
  }

  async delIfEquals(key: string, expected: string): Promise<boolean> {
    const raw = this.read(key);
    if (raw !== null && raw === expected) {
      this.values.delete(key);
      return true;
    }
    return false;
  }

  async issueTicket(ticket: RaceTicket, ttlSeconds: number): Promise<void> {
    await this.set(`ticket:${ticket.raceId}`, JSON.stringify(ticket), ttlSeconds);
  }

  async consumeTicket(raceId: string): Promise<RaceTicket | null> {
    const raw = await this.getdel(`ticket:${raceId}`);
    if (!raw) return null;
    try { return JSON.parse(raw) as RaceTicket; } catch { return null; }
  }
}

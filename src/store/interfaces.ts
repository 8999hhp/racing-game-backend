import type { CarId, Difficulty, TrackId } from '../config.js';
import type {
  LeaderboardBoard,
  LeaderboardRow,
  PersonalBestRecord,
  PlayerKind,
  PlayerRecord,
  RaceResultInput,
  RaceResultRecord,
  RaceTicket,
  SaveRaceOutcome,
  PlayerPreferences,
} from '../domain/types.js';

export interface CreatePlayerInput {
  id: string;
  kind: PlayerKind;
  username: string | null;
  passwordHash: string | null;
  nickname: string;
  createdAt: Date;
}

export interface UpgradeGuestInput {
  username: string;
  passwordHash: string;
  nickname: string;
  now: Date;
}

/** 持久化数据（生产环境：MySQL；测试环境：内存实现）。 */
export interface DataStore {
  readonly kind: string;
  init(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<void>;
  createPlayer(input: CreatePlayerInput): Promise<PlayerRecord>;
  findPlayerById(id: string): Promise<PlayerRecord | null>;
  findPlayerByUsername(username: string): Promise<PlayerRecord | null>;
  updateNickname(id: string, nickname: string, now: Date): Promise<PlayerRecord | null>;
  updatePreferences(id: string, preferences: PlayerPreferences, now: Date): Promise<PlayerRecord | null>;
  upgradeGuest(id: string, input: UpgradeGuestInput): Promise<PlayerRecord | null>;
  saveRaceResult(input: RaceResultInput): Promise<SaveRaceOutcome>;
  getLeaderboardRows(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard, limit: number): Promise<LeaderboardRow[]>;
  getLeaderboardCount(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): Promise<number>;
  getPlayerBests(playerId: string, trackId: TrackId, difficulty: Difficulty): Promise<PersonalBestRecord | null>;
  getAllPlayerBests(playerId: string): Promise<PersonalBestRecord[]>;
  getPlayerRank(playerId: string, trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): Promise<number | null>;
  getRecentRaces(playerId: string, limit: number): Promise<RaceResultRecord[]>;
}

/** 临时状态与缓存（生产环境：Redis；测试环境：内存实现）。 */
export interface CacheStore {
  readonly kind: string;
  init(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  /** 原子 INCR + 首次设置过期时间；用于固定窗口限流与版本号。 */
  incr(key: string, ttlSeconds?: number): Promise<number>;
  getdel(key: string): Promise<string | null>;
  /** 仅在值仍等于 expected 时删除（Lua 原子操作）。 */
  delIfEquals(key: string, expected: string): Promise<boolean>;
  issueTicket(ticket: RaceTicket, ttlSeconds: number): Promise<void>;
  consumeTicket(raceId: string): Promise<RaceTicket | null>;
}

export function emptyPersonalBest(playerId: string, trackId: TrackId, difficulty: Difficulty): PersonalBestRecord {
  return {
    playerId, trackId, difficulty,
    bestRaceMs: null, bestRaceCar: null, bestRaceResultId: null, bestRaceAt: null,
    bestLapMs: null, bestLapCar: null, bestLapResultId: null, bestLapAt: null,
  };
}

export function clonePersonalBest(pb: PersonalBestRecord): PersonalBestRecord {
  return { ...pb, bestRaceAt: pb.bestRaceAt ? new Date(pb.bestRaceAt.getTime()) : null, bestLapAt: pb.bestLapAt ? new Date(pb.bestLapAt.getTime()) : null };
}

export function clonePlayer(p: PlayerRecord): PlayerRecord {
  return {
    ...p, preferences: { ...p.preferences },
    createdAt: new Date(p.createdAt.getTime()), updatedAt: new Date(p.updatedAt.getTime()),
  };
}

export function cloneRaceResult(r: RaceResultRecord): RaceResultRecord {
  return { ...r, lapTimesMs: [...r.lapTimesMs], createdAt: new Date(r.createdAt.getTime()) };
}

export function cloneLeaderboardRow(r: LeaderboardRow): LeaderboardRow {
  return { ...r, updatedAt: new Date(r.updatedAt.getTime()) };
}

export function carsForBoardMatch(car: CarId | null): CarId | null {
  return car ?? null;
}

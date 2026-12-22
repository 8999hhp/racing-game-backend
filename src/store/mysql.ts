import mysql, { type Pool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import type { CarId, Difficulty, TrackId } from '../config.js';
import type {
  LeaderboardBoard,
  LeaderboardRow,
  PersonalBestRecord,
  PlayerKind,
  PlayerPreferences,
  PlayerRecord,
  RaceResultInput,
  RaceResultRecord,
  SaveRaceOutcome,
} from '../domain/types.js';
import { emptyPersonalBest, type CreatePlayerInput, type DataStore, type UpgradeGuestInput } from './interfaces.js';

export interface MysqlConnectionOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  charset: string;
  timezone: string;
}

export function parseMysqlUrl(uri: string): MysqlConnectionOptions {
  let url: URL;
  try { url = new URL(uri); } catch { throw new Error('DATABASE_URL 不是合法的 MySQL 连接串'); }
  if (url.protocol !== 'mysql:' && url.protocol !== 'mysql2:') throw new Error('DATABASE_URL 必须使用 mysql:// 协议');
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (!url.hostname || !database) throw new Error('DATABASE_URL 必须包含主机名与数据库名');
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    charset: 'utf8mb4',
    timezone: 'Z',
  };
}

export function createMysqlPool(databaseUrl: string): Pool {
  const opts = parseMysqlUrl(databaseUrl);
  return mysql.createPool({
    ...opts,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    decimalNumbers: true,
    namedPlaceholders: false,
  });
}

interface PlayerRow extends RowDataPacket {
  id: string; kind: PlayerKind; username: string | null; passwordHash: string | null; nickname: string;
  totalRaces: number; totalWins: number; bestRaceMs: number | null; bestLapMs: number | null;
  coins: number; totalCoinsCollected: number; selectedCar: CarId; difficulty: Difficulty; muted: number;
  createdAt: Date; updatedAt: Date;
}

interface BestRow extends RowDataPacket {
  playerId: string; trackId: TrackId; difficulty: Difficulty;
  bestRaceMs: number | null; bestRaceCar: CarId | null; bestRaceResultId: string | null; bestRaceAt: Date | null;
  bestLapMs: number | null; bestLapCar: CarId | null; bestLapResultId: string | null; bestLapAt: Date | null;
}

interface RaceRow extends RowDataPacket {
  id: string; playerId: string; trackId: TrackId; carId: CarId; difficulty: Difficulty;
  placement: number; fieldSize: number; totalTimeMs: number; bestLapMs: number;
  coinsCollected: number; nitroCollected: number; lapTimes: unknown; createdAt: Date;
}

interface LeaderRow extends RowDataPacket {
  playerId: string; driverName: string; bestRaceMs: number | null; bestLapMs: number | null;
  bestRaceCar: CarId | null; bestLapCar: CarId | null; updatedAt: Date;
}

const PLAYER_COLS = `id, kind, username, password_hash AS passwordHash, nickname,
  total_races AS totalRaces, total_wins AS totalWins, best_race_ms AS bestRaceMs, best_lap_ms AS bestLapMs,
  coins, total_coins_collected AS totalCoinsCollected,
  selected_car AS selectedCar, difficulty, muted,
  created_at AS createdAt, updated_at AS updatedAt`;
const BEST_COLS = `player_id AS playerId, track_id AS trackId, difficulty,
  best_race_ms AS bestRaceMs, best_race_car AS bestRaceCar, best_race_result_id AS bestRaceResultId, best_race_at AS bestRaceAt,
  best_lap_ms AS bestLapMs, best_lap_car AS bestLapCar, best_lap_result_id AS bestLapResultId, best_lap_at AS bestLapAt`;

function asDate(value: Date | string | null): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

function mapPlayer(row: PlayerRow): PlayerRecord {
  return {
    id: row.id, kind: row.kind, username: row.username, passwordHash: row.passwordHash, nickname: row.nickname,
    totalRaces: Number(row.totalRaces), totalWins: Number(row.totalWins),
    bestRaceMs: row.bestRaceMs === null ? null : Number(row.bestRaceMs),
    bestLapMs: row.bestLapMs === null ? null : Number(row.bestLapMs),
    coins: Number(row.coins), totalCoinsCollected: Number(row.totalCoinsCollected),
    preferences: { selectedCar: row.selectedCar, difficulty: row.difficulty, muted: Boolean(Number(row.muted)) },
    createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt),
  };
}

function mapBest(row: BestRow): PersonalBestRecord {
  return {
    playerId: row.playerId, trackId: row.trackId, difficulty: row.difficulty,
    bestRaceMs: row.bestRaceMs === null ? null : Number(row.bestRaceMs),
    bestRaceCar: row.bestRaceCar, bestRaceResultId: row.bestRaceResultId, bestRaceAt: asDate(row.bestRaceAt),
    bestLapMs: row.bestLapMs === null ? null : Number(row.bestLapMs),
    bestLapCar: row.bestLapCar, bestLapResultId: row.bestLapResultId, bestLapAt: asDate(row.bestLapAt),
  };
}

function parseLaps(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw.map(Number);
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed.map(Number) : []; } catch { return []; }
  }
  if (raw && typeof raw === 'object' && Buffer.isBuffer(raw)) {
    try { const parsed = JSON.parse(raw.toString('utf8')); return Array.isArray(parsed) ? parsed.map(Number) : []; } catch { return []; }
  }
  return [];
}

function mapRace(row: RaceRow): RaceResultRecord {
  return {
    id: row.id, playerId: row.playerId, trackId: row.trackId, carId: row.carId, difficulty: row.difficulty,
    placement: Number(row.placement), fieldSize: Number(row.fieldSize), totalTimeMs: Number(row.totalTimeMs),
    bestLapMs: Number(row.bestLapMs), coinsCollected: Number(row.coinsCollected || 0), nitroCollected: Number(row.nitroCollected || 0),
    lapTimesMs: parseLaps(row.lapTimes), createdAt: new Date(row.createdAt),
  };
}

export class MySqlDataStore implements DataStore {
  readonly kind = 'mysql';
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> { await this.ping(); }
  async close(): Promise<void> { await this.pool.end(); }
  async ping(): Promise<void> { await this.pool.query('SELECT 1'); }

  async createPlayer(input: CreatePlayerInput): Promise<PlayerRecord> {
    await this.pool.execute(
      `INSERT INTO players (id, kind, username, password_hash, nickname, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [input.id, input.kind, input.username, input.passwordHash, input.nickname, input.createdAt, input.createdAt],
    );
    const player = await this.findPlayerById(input.id);
    if (!player) throw new Error('创建车手后无法读取记录');
    return player;
  }

  async findPlayerById(id: string): Promise<PlayerRecord | null> {
    const [rows] = await this.pool.execute<PlayerRow[]>(`SELECT ${PLAYER_COLS} FROM players WHERE id = ? LIMIT 1`, [id]);
    return rows.length ? mapPlayer(rows[0]) : null;
  }

  async findPlayerByUsername(username: string): Promise<PlayerRecord | null> {
    const [rows] = await this.pool.execute<PlayerRow[]>(`SELECT ${PLAYER_COLS} FROM players WHERE username = ? LIMIT 1`, [username]);
    return rows.length ? mapPlayer(rows[0]) : null;
  }

  async updateNickname(id: string, nickname: string, now: Date): Promise<PlayerRecord | null> {
    const [result] = await this.pool.execute<ResultSetHeader>('UPDATE players SET nickname = ?, updated_at = ? WHERE id = ?', [nickname, now, id]);
    if (result.affectedRows === 0) return null;
    return this.findPlayerById(id);
  }

  async updatePreferences(id: string, preferences: PlayerPreferences, now: Date): Promise<PlayerRecord | null> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      'UPDATE players SET selected_car = ?, difficulty = ?, muted = ?, updated_at = ? WHERE id = ?',
      [preferences.selectedCar, preferences.difficulty, preferences.muted ? 1 : 0, now, id],
    );
    if (result.affectedRows === 0) return null;
    return this.findPlayerById(id);
  }

  async upgradeGuest(id: string, input: UpgradeGuestInput): Promise<PlayerRecord | null> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE players SET kind = 'registered', username = ?, password_hash = ?, nickname = ?, updated_at = ?
       WHERE id = ? AND kind = 'guest'`,
      [input.username, input.passwordHash, input.nickname, input.now, id],
    );
    if (result.affectedRows === 0) return null;
    return this.findPlayerById(id);
  }

  async saveRaceResult(input: RaceResultInput): Promise<SaveRaceOutcome> {
    const conn: PoolConnection = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [playerRows] = await conn.execute<PlayerRow[]>(`SELECT ${PLAYER_COLS} FROM players WHERE id = ? FOR UPDATE`, [input.playerId]);
      if (!playerRows.length) throw new Error('提交成绩的车手不存在');
      const player = mapPlayer(playerRows[0]);

      await conn.execute(
        `INSERT INTO race_results
          (id, player_id, track_id, car_id, difficulty, placement, field_size, total_time_ms, best_lap_ms,
           coins_collected, nitro_collected, lap_times, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [input.id, input.playerId, input.trackId, input.carId, input.difficulty, input.placement, input.fieldSize,
          input.totalTimeMs, input.bestLapMs, input.coinsCollected, input.nitroCollected, JSON.stringify(input.lapTimesMs), input.createdAt],
      );

      const nextTotalRaces = player.totalRaces + 1;
      const nextTotalWins = player.totalWins + (input.placement === 1 ? 1 : 0);
      const nextBestRace = player.bestRaceMs === null ? input.totalTimeMs : Math.min(player.bestRaceMs, input.totalTimeMs);
      const nextBestLap = player.bestLapMs === null ? input.bestLapMs : Math.min(player.bestLapMs, input.bestLapMs);
      const nextCoins = player.coins + input.coinsCollected;
      const nextTotalCoins = player.totalCoinsCollected + input.coinsCollected;
      await conn.execute(
        `UPDATE players SET total_races = ?, total_wins = ?, best_race_ms = ?, best_lap_ms = ?,
           coins = ?, total_coins_collected = ?, updated_at = ? WHERE id = ?`,
        [nextTotalRaces, nextTotalWins, nextBestRace, nextBestLap, nextCoins, nextTotalCoins, input.createdAt, input.playerId],
      );

      const [bestRows] = await conn.execute<BestRow[]>(
        `SELECT ${BEST_COLS} FROM personal_bests WHERE player_id = ? AND track_id = ? AND difficulty = ? FOR UPDATE`,
        [input.playerId, input.trackId, input.difficulty],
      );
      const existed = bestRows.length > 0;
      const prev = existed ? mapBest(bestRows[0]) : emptyPersonalBest(input.playerId, input.trackId, input.difficulty);
      const previousBestRaceMs = prev.bestRaceMs;
      const previousBestLapMs = prev.bestLapMs;
      const raceImproved = prev.bestRaceMs === null || input.totalTimeMs < prev.bestRaceMs;
      const lapImproved = prev.bestLapMs === null || input.bestLapMs < prev.bestLapMs;
      if (raceImproved) {
        prev.bestRaceMs = input.totalTimeMs; prev.bestRaceCar = input.carId;
        prev.bestRaceResultId = input.id; prev.bestRaceAt = input.createdAt;
      }
      if (lapImproved) {
        prev.bestLapMs = input.bestLapMs; prev.bestLapCar = input.carId;
        prev.bestLapResultId = input.id; prev.bestLapAt = input.createdAt;
      }
      if (existed) {
        await conn.execute(
          `UPDATE personal_bests SET best_race_ms = ?, best_race_car = ?, best_race_result_id = ?, best_race_at = ?,
             best_lap_ms = ?, best_lap_car = ?, best_lap_result_id = ?, best_lap_at = ?, updated_at = ?
           WHERE player_id = ? AND track_id = ? AND difficulty = ?`,
          [prev.bestRaceMs, prev.bestRaceCar, prev.bestRaceResultId, prev.bestRaceAt,
            prev.bestLapMs, prev.bestLapCar, prev.bestLapResultId, prev.bestLapAt, input.createdAt,
            input.playerId, input.trackId, input.difficulty],
        );
      } else {
        await conn.execute(
          `INSERT INTO personal_bests
            (player_id, track_id, difficulty, best_race_ms, best_race_car, best_race_result_id, best_race_at,
             best_lap_ms, best_lap_car, best_lap_result_id, best_lap_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [input.playerId, input.trackId, input.difficulty, prev.bestRaceMs, prev.bestRaceCar, prev.bestRaceResultId, prev.bestRaceAt,
            prev.bestLapMs, prev.bestLapCar, prev.bestLapResultId, prev.bestLapAt, input.createdAt],
        );
      }
      await conn.commit();
      return {
        result: { ...input, lapTimesMs: [...input.lapTimesMs], createdAt: new Date(input.createdAt.getTime()) },
        personalBest: { ...prev },
        raceImproved, lapImproved, previousBestRaceMs, previousBestLapMs,
      };
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore rollback errors */ }
      throw err;
    } finally {
      conn.release();
    }
  }

  private metricColumn(board: LeaderboardBoard): string {
    return board === 'race' ? 'pb.best_race_ms' : 'pb.best_lap_ms';
  }

  async getLeaderboardRows(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard, limit: number): Promise<LeaderboardRow[]> {
    const metric = this.metricColumn(board);
    const [rows] = await this.pool.execute<LeaderRow[]>(
      `SELECT p.id AS playerId, p.nickname AS driverName,
              pb.best_race_ms AS bestRaceMs, pb.best_lap_ms AS bestLapMs,
              pb.best_race_car AS bestRaceCar, pb.best_lap_car AS bestLapCar,
              GREATEST(COALESCE(pb.best_race_at, '1970-01-01'), COALESCE(pb.best_lap_at, '1970-01-01')) AS updatedAt
         FROM personal_bests pb JOIN players p ON p.id = pb.player_id
        WHERE pb.track_id = ? AND pb.difficulty = ? AND ${metric} IS NOT NULL
        ORDER BY ${metric} ASC, p.id ASC
        LIMIT ?`,
      [trackId, difficulty, limit],
    );
    return rows.map((r) => ({
      playerId: r.playerId, driverName: r.driverName,
      bestRaceMs: r.bestRaceMs === null ? null : Number(r.bestRaceMs),
      bestLapMs: r.bestLapMs === null ? null : Number(r.bestLapMs),
      bestRaceCar: r.bestRaceCar, bestLapCar: r.bestLapCar, updatedAt: new Date(r.updatedAt),
    }));
  }

  async getLeaderboardCount(trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): Promise<number> {
    const metric = this.metricColumn(board);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM personal_bests pb WHERE pb.track_id = ? AND pb.difficulty = ? AND ${metric} IS NOT NULL`,
      [trackId, difficulty],
    );
    return Number(rows[0]?.total ?? 0);
  }

  async getPlayerBests(playerId: string, trackId: TrackId, difficulty: Difficulty): Promise<PersonalBestRecord | null> {
    const [rows] = await this.pool.execute<BestRow[]>(
      `SELECT ${BEST_COLS} FROM personal_bests WHERE player_id = ? AND track_id = ? AND difficulty = ? LIMIT 1`,
      [playerId, trackId, difficulty],
    );
    return rows.length ? mapBest(rows[0]) : null;
  }

  async getAllPlayerBests(playerId: string): Promise<PersonalBestRecord[]> {
    const [rows] = await this.pool.execute<BestRow[]>(
      `SELECT ${BEST_COLS} FROM personal_bests WHERE player_id = ? ORDER BY track_id, difficulty`,
      [playerId],
    );
    return rows.map(mapBest);
  }

  async getPlayerRank(playerId: string, trackId: TrackId, difficulty: Difficulty, board: LeaderboardBoard): Promise<number | null> {
    const pb = await this.getPlayerBests(playerId, trackId, difficulty);
    if (!pb) return null;
    const metricValue = board === 'race' ? pb.bestRaceMs : pb.bestLapMs;
    if (metricValue === null) return null;
    const metric = this.metricColumn(board);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS better FROM personal_bests pb
        WHERE pb.track_id = ? AND pb.difficulty = ? AND ${metric} IS NOT NULL
          AND (${metric} < ? OR (${metric} = ? AND pb.player_id < ?))`,
      [trackId, difficulty, metricValue, metricValue, playerId],
    );
    return Number(rows[0]?.better ?? 0) + 1;
  }

  async getRecentRaces(playerId: string, limit: number): Promise<RaceResultRecord[]> {
    const [rows] = await this.pool.execute<RaceRow[]>(
      `SELECT id, player_id AS playerId, track_id AS trackId, car_id AS carId, difficulty,
              placement, field_size AS fieldSize, total_time_ms AS totalTimeMs, best_lap_ms AS bestLapMs,
              coins_collected AS coinsCollected, nitro_collected AS nitroCollected,
              lap_times AS lapTimes, created_at AS createdAt
         FROM race_results WHERE player_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      [playerId, limit],
    );
    return rows.map(mapRace);
  }
}

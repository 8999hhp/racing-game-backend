import { randomUUID } from 'node:crypto';
import {
  GAME, isCarId, isDifficulty, isTrackId, type AppConfig, type CarId, type Difficulty, type TrackId,
} from '../config.js';
import type { PersonalBestRecord, PlayerRecord, PublicPlayer, RaceTicket } from '../domain/types.js';
import { toPublicPlayer } from '../domain/types.js';
import { badRequest, conflict, forbidden, unprocessable, HttpError } from '../lib/errors.js';
import type { CacheStore, DataStore } from '../store/interfaces.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integerField(body: Record<string, unknown>, key: string, label: string, min: number, max: number): number {
  const value = body[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`${label} 必须是 ${min}–${max} 之间的整数`);
  }
  return value;
}

export interface SerializedBest {
  trackId: TrackId;
  difficulty: Difficulty;
  bestRaceMs: number | null;
  bestRaceCar: CarId | null;
  bestLapMs: number | null;
  bestLapCar: CarId | null;
  updatedAt: string | null;
}

export function serializeBest(pb: PersonalBestRecord | null): SerializedBest | null {
  if (!pb) return null;
  const a = pb.bestRaceAt ? pb.bestRaceAt.getTime() : 0;
  const b = pb.bestLapAt ? pb.bestLapAt.getTime() : 0;
  const latest = Math.max(a, b);
  return {
    trackId: pb.trackId, difficulty: pb.difficulty,
    bestRaceMs: pb.bestRaceMs, bestRaceCar: pb.bestRaceCar,
    bestLapMs: pb.bestLapMs, bestLapCar: pb.bestLapCar,
    updatedAt: latest > 0 ? new Date(latest).toISOString() : null,
  };
}

export class RaceService {
  constructor(
    private readonly store: DataStore,
    private readonly cache: CacheStore,
    private readonly config: AppConfig,
  ) {}

  /**
   * 发车前调用：签发一次性赛事票据（存 Redis，带 TTL）。
   * 结算时必须出示同一票据，服务端据此知道真实开赛时间与所选赛事配置。
   */
  async startRace(player: PlayerRecord, body: unknown): Promise<Record<string, unknown>> {
    const input = isRecord(body) ? body : {};
    const { trackId, carId, difficulty } = input;
    if (!isTrackId(trackId)) throw badRequest('trackId 不受支持');
    if (!isCarId(carId)) throw badRequest('carId 不受支持');
    if (!isDifficulty(difficulty)) throw badRequest('difficulty 不受支持');
    const laps = input.laps === undefined ? GAME.TOTAL_LAPS : integerField(input, 'laps', '圈数', 1, 20);
    if (laps !== GAME.TOTAL_LAPS) throw badRequest('赤霞湾环道固定为 3 圈竞速');

    const now = this.config.clock();
    const raceId = randomUUID();
    const ticket: RaceTicket = {
      raceId, playerId: player.id, trackId, carId, difficulty, laps,
      issuedAtMs: now, expiresAtMs: now + this.config.raceTicketTtlSeconds * 1000,
    };
    await this.cache.issueTicket(ticket, this.config.raceTicketTtlSeconds);
    return {
      raceId, trackId, carId, difficulty, laps,
      startedAt: new Date(now).toISOString(),
      expiresInSeconds: this.config.raceTicketTtlSeconds,
    };
  }

  /**
   * 冲线后提交成绩。服务端校验：一次性票据、票面配置、圈数、每圈下限、最快圈一致性、
   * 总用时与发车格至起跑线的耗时、真实经过时间，然后在一个 MySQL 事务里写入成绩与个人最佳。
   */
  async finishRace(player: PlayerRecord, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw badRequest('请求体格式不正确');
    const raceId = body.raceId;
    if (typeof raceId !== 'string' || !UUID_RE.test(raceId)) throw badRequest('raceId 无效，请重新发车');
    const totalTimeMs = integerField(body, 'totalTimeMs', '总用时', 1, this.config.maxTotalMs);
    const bestLapMs = integerField(body, 'bestLapMs', '最快圈', 1, this.config.maxLapMs);
    const placement = integerField(body, 'placement', '名次', 1, GAME.FIELD_SIZE);
    const coinsCollected = body.coinsCollected === undefined ? 0 : integerField(body, 'coinsCollected', '金币拾取数', 0, GAME.MAX_COINS_PER_RACE);
    const nitroCollected = body.nitroCollected === undefined ? 0 : integerField(body, 'nitroCollected', '氮气拾取数', 0, GAME.MAX_NITRO_PICKUPS_PER_RACE);
    if (!Array.isArray(body.lapTimesMs) || body.lapTimesMs.length !== GAME.TOTAL_LAPS) {
      throw badRequest(`lapTimesMs 必须是长度为 ${GAME.TOTAL_LAPS} 的数组`);
    }
    const lapTimesMs = body.lapTimesMs.map((value, index) => {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1_000 || value > this.config.maxLapMs) {
        throw badRequest(`第 ${index + 1} 圈成绩无效`);
      }
      return value;
    });
    // 可选的冗余字段：如果客户端带了，必须与票据一致
    if (body.trackId !== undefined && !isTrackId(body.trackId)) throw badRequest('trackId 不受支持');
    if (body.carId !== undefined && !isCarId(body.carId)) throw badRequest('carId 不受支持');
    if (body.difficulty !== undefined && !isDifficulty(body.difficulty)) throw badRequest('difficulty 不受支持');

    const now = this.config.clock();
    const ticket = await this.cache.consumeTicket(raceId);
    if (!ticket) throw conflict('RACE_TICKET_INVALID', '赛事票据无效或已使用，请重新发车');
    if (ticket.playerId !== player.id) throw forbidden('这张赛事票据不属于当前车手');
    if (now > ticket.expiresAtMs) throw conflict('RACE_TICKET_EXPIRED', '赛事票据已过期，请重新发车');
    if ((body.trackId !== undefined && body.trackId !== ticket.trackId)
      || (body.carId !== undefined && body.carId !== ticket.carId)
      || (body.difficulty !== undefined && body.difficulty !== ticket.difficulty)) {
      throw unprocessable('RACE_MISMATCH', '提交的赛事配置与发车时不符');
    }

    // —— 成绩合理性校验 ——
    for (let i = 0; i < lapTimesMs.length; i++) {
      if (lapTimesMs[i] < this.config.minLapMs) {
        throw unprocessable('LAP_TIME_TOO_FAST', `第 ${i + 1} 圈成绩低于合理下限`, { minLapMs: this.config.minLapMs });
      }
    }
    const minLap = Math.min(...lapTimesMs);
    if (Math.abs(bestLapMs - minLap) > 1) {
      throw unprocessable('BEST_LAP_MISMATCH', '最快圈与逐圈成绩不一致');
    }
    const sumLaps = lapTimesMs.reduce((a, b) => a + b, 0);
    // totalTime 从 GO 开始计时；第一个完整圈从首次过线开始。差值 = 起步到过线的时间。
    const lineDelta = totalTimeMs - sumLaps;
    if (lineDelta < -2 || lineDelta > this.config.maxLineDeltaMs) {
      throw unprocessable('TOTAL_TIME_INCONSISTENT', '总用时与各圈成绩之和不一致');
    }
    const elapsed = now - ticket.issuedAtMs;
    const minExpectedElapsed = Math.max(0, totalTimeMs * 0.9 - 2500);
    if (elapsed < minExpectedElapsed) {
      throw unprocessable('RACE_TOO_SHORT', '成绩时间与真实赛事时长不符');
    }

    const outcome = await this.store.saveRaceResult({
      id: raceId, playerId: player.id, trackId: ticket.trackId, carId: ticket.carId, difficulty: ticket.difficulty,
      placement, fieldSize: GAME.FIELD_SIZE, totalTimeMs, bestLapMs, coinsCollected, nitroCollected, lapTimesMs, createdAt: new Date(now),
    });
    if (outcome.raceImproved || outcome.lapImproved) {
      try { await this.cache.incr(`lb:version:${ticket.trackId}:${ticket.difficulty}`); } catch { /* 缓存失效失败不影响成绩入库 */ }
    }
    const [raceRank, lapRank, totalPlayers, updatedPlayer] = await Promise.all([
      this.store.getPlayerRank(player.id, ticket.trackId, ticket.difficulty, 'race'),
      this.store.getPlayerRank(player.id, ticket.trackId, ticket.difficulty, 'lap'),
      this.store.getLeaderboardCount(ticket.trackId, ticket.difficulty, 'race'),
      this.store.findPlayerById(player.id),
    ]);
    return {
      ok: true,
      raceId,
      result: {
        id: outcome.result.id, trackId: outcome.result.trackId, carId: outcome.result.carId,
        difficulty: outcome.result.difficulty, placement: outcome.result.placement, fieldSize: outcome.result.fieldSize,
        totalTimeMs: outcome.result.totalTimeMs, bestLapMs: outcome.result.bestLapMs,
        coinsCollected: outcome.result.coinsCollected, nitroCollected: outcome.result.nitroCollected,
        lapTimesMs: outcome.result.lapTimesMs, createdAt: outcome.result.createdAt.toISOString(),
      },
      records: {
        race: outcome.raceImproved, lap: outcome.lapImproved,
        previousBestRaceMs: outcome.previousBestRaceMs, previousBestLapMs: outcome.previousBestLapMs,
      },
      personalBest: serializeBest(outcome.personalBest),
      standing: { raceRank, lapRank, totalPlayers },
      wallet: { coins: updatedPlayer?.coins ?? player.coins + coinsCollected, totalCollected: updatedPlayer?.totalCoinsCollected ?? player.totalCoinsCollected + coinsCollected },
      player: updatedPlayer ? toPublicPlayer(updatedPlayer) : undefined,
    };
  }
}

export type { PublicPlayer, HttpError };

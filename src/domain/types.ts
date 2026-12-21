import type { CarId, Difficulty, TrackId } from '../config.js';

export type PlayerKind = 'guest' | 'registered';

export interface PlayerPreferences {
  selectedCar: CarId;
  difficulty: Difficulty;
  muted: boolean;
}

export interface PlayerRecord {
  id: string;
  kind: PlayerKind;
  username: string | null;
  passwordHash: string | null;
  nickname: string;
  totalRaces: number;
  totalWins: number;
  bestRaceMs: number | null;
  bestLapMs: number | null;
  coins: number;
  totalCoinsCollected: number;
  preferences: PlayerPreferences;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicPlayer {
  id: string;
  kind: PlayerKind;
  nickname: string;
  username?: string | null;
  createdAt: string;
  stats: {
    races: number;
    wins: number;
    bestRaceMs: number | null;
    bestLapMs: number | null;
  };
  wallet: {
    coins: number;
    totalCollected: number;
  };
  preferences: PlayerPreferences;
}

export interface PersonalBestRecord {
  playerId: string;
  trackId: TrackId;
  difficulty: Difficulty;
  bestRaceMs: number | null;
  bestRaceCar: CarId | null;
  bestRaceResultId: string | null;
  bestRaceAt: Date | null;
  bestLapMs: number | null;
  bestLapCar: CarId | null;
  bestLapResultId: string | null;
  bestLapAt: Date | null;
}

export interface RaceResultInput {
  id: string;
  playerId: string;
  trackId: TrackId;
  carId: CarId;
  difficulty: Difficulty;
  placement: number;
  fieldSize: number;
  totalTimeMs: number;
  bestLapMs: number;
  coinsCollected: number;
  nitroCollected: number;
  lapTimesMs: number[];
  createdAt: Date;
}

export interface RaceResultRecord extends RaceResultInput {}

export interface SaveRaceOutcome {
  result: RaceResultRecord;
  personalBest: PersonalBestRecord;
  raceImproved: boolean;
  lapImproved: boolean;
  previousBestRaceMs: number | null;
  previousBestLapMs: number | null;
}

export interface LeaderboardRow {
  playerId: string;
  driverName: string;
  bestRaceMs: number | null;
  bestLapMs: number | null;
  bestRaceCar: CarId | null;
  bestLapCar: CarId | null;
  updatedAt: Date;
}

export type LeaderboardBoard = 'race' | 'lap';

export interface RaceTicket {
  raceId: string;
  playerId: string;
  trackId: TrackId;
  carId: CarId;
  difficulty: Difficulty;
  laps: number;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface AuthTokenPayload {
  sub: string;
  kind: PlayerKind;
  jti: string;
  iat?: number;
  exp?: number;
  iss?: string;
  aud?: string;
}

export function toPublicPlayer(p: PlayerRecord): PublicPlayer {
  return {
    id: p.id,
    kind: p.kind,
    nickname: p.nickname,
    ...(p.kind === 'registered' ? { username: p.username } : {}),
    createdAt: p.createdAt.toISOString(),
    stats: {
      races: p.totalRaces,
      wins: p.totalWins,
      bestRaceMs: p.bestRaceMs,
      bestLapMs: p.bestLapMs,
    },
    wallet: {
      coins: p.coins,
      totalCollected: p.totalCoinsCollected,
    },
    preferences: { ...p.preferences },
  };
}

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { MemoryCacheStore, MemoryDataStore } from '../src/store/memory.js';

let now = 1_800_000_000_000;
let config: AppConfig;
let app: FastifyInstance;

async function makeApp(overrides: Partial<NodeJS.ProcessEnv> = {}): Promise<FastifyInstance> {
  const cfg = loadConfig({
    NODE_ENV: 'test', STORE_MODE: 'memory', JWT_SECRET: 'unit-test-secret-key-with-enough-length-123456', ...overrides,
  });
  cfg.clock = () => now;
  const store = new MemoryDataStore();
  const cache = new MemoryCacheStore(cfg.clock);
  await Promise.all([store.init(), cache.init()]);
  return buildApp({ store, cache, config: cfg });
}

type CallOptions = { token?: string; payload?: unknown; remoteAddress?: string };
async function call(method: string, url: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.remoteAddress) headers['x-forwarded-for'] = options.remoteAddress;
  const res = await app.inject({ method: method as 'GET', url, headers, ...(options.payload !== undefined ? { payload: options.payload as object } : {}) });
  let json: any = null;
  try { json = res.json(); } catch { /* non-JSON */ }
  return { status: res.statusCode, json, res };
}

async function newGuest(nickname?: string) {
  const r = await call('POST', '/api/auth/guest', { payload: nickname ? { nickname } : {} });
  assert.equal(r.status, 201);
  return r.json as { token: string; player: { id: string; nickname: string; kind: string } };
}

async function startTicket(token: string, carId = 'stratos', difficulty = 'pro') {
  const r = await call('POST', '/api/races/start', { token, payload: { trackId: 'costa-rosa', carId, difficulty } });
  assert.equal(r.status, 201, `startRace failed: ${JSON.stringify(r.json)}`);
  return r.json.raceId as string;
}

const validResult = (raceId: string, extra: Record<string, unknown> = {}) => ({
  raceId, trackId: 'costa-rosa', carId: 'stratos', difficulty: 'pro',
  totalTimeMs: 111_000, bestLapMs: 35_900, lapTimesMs: [38_500, 36_200, 35_900], placement: 1, ...extra,
});

before(async () => {
  config = loadConfig({
    NODE_ENV: 'test', STORE_MODE: 'memory', JWT_SECRET: 'unit-test-secret-key-with-enough-length-123456',
    // 测试用虚拟时钟一次推进数分钟来验证“真实赛事时长”，因此缓存 TTL 设长一些
    LEADERBOARD_CACHE_TTL_SECONDS: '3600',
  });
  config.clock = () => now;
  const store = new MemoryDataStore();
  const cache = new MemoryCacheStore(config.clock);
  app = await buildApp({ store, cache, config });
  await app.ready();
});
after(async () => { await app.close(); });

test('health reports memory dependencies in test mode', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.service, 'vesper-api');
  assert.deepEqual(r.json.dependencies, { mysql: 'memory', redis: 'memory' });
  assert.equal(r.res.headers['x-content-type-options'], 'nosniff');
});

test('guest session, profile read and rename', async () => {
  const unauth = await call('GET', '/api/me');
  assert.equal(unauth.status, 401);
  assert.equal(unauth.json.code, 'UNAUTHORIZED');
  const bad = await call('GET', '/api/me', { token: 'not-a-jwt' });
  assert.equal(bad.status, 401);

  const guest = await newGuest('暮光车手');
  assert.equal(guest.player.nickname, '暮光车手');
  assert.equal(guest.player.kind, 'guest');
  const me = await call('GET', '/api/me', { token: guest.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.player.id, guest.player.id);
  assert.equal(me.json.player.stats.races, 0);

  const rename = await call('PATCH', '/api/me', { token: guest.token, payload: { nickname: '  夜幕  飞车手 ' } });
  assert.equal(rename.status, 200);
  assert.equal(rename.json.player.nickname, '夜幕 飞车手');
  const tooShort = await call('PATCH', '/api/me', { token: guest.token, payload: { nickname: 'x' } });
  assert.equal(tooShort.status, 400);
  assert.equal(tooShort.json.code, 'VALIDATION_ERROR');
});

test('registered account: register, duplicate, login, revoke on logout', async () => {
  const reg = await call('POST', '/api/auth/register', { payload: { username: 'Night_Rider', password: 'supersecret1', nickname: '夜行者' } });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.player.kind, 'registered');
  assert.equal(reg.json.player.username, 'night_rider');
  const dup = await call('POST', '/api/auth/register', { payload: { username: 'night_rider', password: 'anotherpass1' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'USERNAME_TAKEN');
  const weak = await call('POST', '/api/auth/register', { payload: { username: 'bad name', password: '123' } });
  assert.equal(weak.status, 400);
  const wrong = await call('POST', '/api/auth/login', { payload: { username: 'night_rider', password: 'wrongpass1' } });
  assert.equal(wrong.status, 401);
  const login = await call('POST', '/api/auth/login', { payload: { username: 'NIGHT_RIDER', password: 'supersecret1' } });
  assert.equal(login.status, 200);
  assert.equal(login.json.player.nickname, '夜行者');
  const logout = await call('POST', '/api/auth/logout', { token: login.json.token });
  assert.equal(logout.status, 200);
  const revoked = await call('GET', '/api/me', { token: login.json.token });
  assert.equal(revoked.status, 401);
  const notLoggedOut = await call('GET', '/api/me', { token: reg.json.token });
  assert.equal(notLoggedOut.status, 200);
});

test('race ticket is one-time and rejects impossible or forged results', async () => {
  const guest = await newGuest('测试车手');
  const noAuth = await call('POST', '/api/races/start', { payload: { trackId: 'costa-rosa', carId: 'stratos', difficulty: 'pro' } });
  assert.equal(noAuth.status, 401);
  const badCar = await call('POST', '/api/races/start', { token: guest.token, payload: { trackId: 'costa-rosa', carId: 'rocket', difficulty: 'pro' } });
  assert.equal(badCar.status, 400);

  // 1) 太快：票据被消耗并拒绝
  const id1 = await startTicket(guest.token);
  now += 5_000;
  const tooShort = await call('POST', '/api/races/finish', { token: guest.token, payload: validResult(id1) });
  assert.equal(tooShort.status, 422);
  assert.equal(tooShort.json.code, 'RACE_TOO_SHORT');
  const reused = await call('POST', '/api/races/finish', { token: guest.token, payload: validResult(id1) });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.code, 'RACE_TICKET_INVALID');

  // 2) 与票面配置不符
  const id2 = await startTicket(guest.token);
  now += 120_000;
  const mismatch = await call('POST', '/api/races/finish', { token: guest.token, payload: validResult(id2, { carId: 'solaris' }) });
  assert.equal(mismatch.status, 422);
  assert.equal(mismatch.json.code, 'RACE_MISMATCH');

  // 3) 最快圈与逐圈不一致
  const id3 = await startTicket(guest.token);
  now += 120_000;
  const badBest = await call('POST', '/api/races/finish', { token: guest.token, payload: validResult(id3, { bestLapMs: 30_000 }) });
  assert.equal(badBest.status, 422);
  assert.equal(badBest.json.code, 'BEST_LAP_MISMATCH');

  // 4) 总用时与各圈之和不一致
  const id4 = await startTicket(guest.token);
  now += 120_000;
  const sumBad = await call('POST', '/api/races/finish', { token: guest.token, payload: validResult(id4, { totalTimeMs: 200_000 }) });
  assert.equal(sumBad.status, 422);
  assert.equal(sumBad.json.code, 'TOTAL_TIME_INCONSISTENT');

  // 5) 每圈低于下限
  const id5 = await startTicket(guest.token);
  now += 120_000;
  const fastLap = await call('POST', '/api/races/finish', { token: guest.token, payload: validResult(id5, { lapTimesMs: [9_000, 40_000, 40_000], bestLapMs: 9_000, totalTimeMs: 89_500 }) });
  assert.equal(fastLap.status, 422);
  assert.equal(fastLap.json.code, 'LAP_TIME_TOO_FAST');

  // 6) 别人的票据
  const other = await newGuest('另一位');
  const id6 = await startTicket(guest.token);
  now += 120_000;
  const stolen = await call('POST', '/api/races/finish', { token: other.token, payload: validResult(id6) });
  assert.equal(stolen.status, 403);
  assert.equal(stolen.json.code, 'FORBIDDEN');
});

test('valid finish stores result, updates PBs and invalidates Redis-cached leaderboard', async () => {
  // 使用独立车手，避免受上一测试影响
  const racer = await newGuest('暮光一号');
  const empty = await call('GET', '/api/leaderboard?trackId=costa-rosa&difficulty=pro&board=race');
  assert.equal(empty.status, 200);
  const beforeCount = empty.json.total as number;
  const raceId = await startTicket(racer.token);
  now += 115_000;
  const finish = await call('POST', '/api/races/finish', { token: racer.token, payload: validResult(raceId) });
  assert.equal(finish.status, 201, JSON.stringify(finish.json));
  assert.equal(finish.json.ok, true);
  assert.equal(finish.json.records.race, true);
  assert.equal(finish.json.records.lap, true);
  assert.equal(finish.json.personalBest.bestRaceMs, 111_000);
  assert.equal(finish.json.personalBest.bestLapMs, 35_900);
  assert.equal(finish.json.player.stats.races, 1);
  assert.equal(finish.json.player.stats.wins, 1);
  assert.equal(finish.json.standing.raceRank, 1);
  assert.equal(finish.json.standing.lapRank, 1);
  assert.equal(finish.json.standing.totalPlayers, beforeCount + 1);

  const fresh = await call('GET', '/api/leaderboard?difficulty=pro&board=race');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.cached, false);
  assert.equal(fresh.json.total, beforeCount + 1);
  assert.equal(fresh.json.entries[0].playerId, racer.player.id);
  assert.equal(fresh.json.entries[0].timeMs, 111_000);
  assert.equal(fresh.json.entries[0].carId, 'stratos');
  assert.match(fresh.res.headers['cache-control'] as string, /max-age=10/);
  const cached = await call('GET', '/api/leaderboard?difficulty=pro&board=race');
  assert.equal(cached.json.cached, true);

  // 同一位车手再次完赛但更慢：不能覆盖个人最佳，也不应让缓存版本递增
  const secondId = await startTicket(racer.token, 'solaris', 'pro');
  now += 120_000;
  const slower = await call('POST', '/api/races/finish', {
    token: racer.token,
    payload: { raceId: secondId, trackId: 'costa-rosa', carId: 'solaris', difficulty: 'pro', totalTimeMs: 114_000, bestLapMs: 37_000, lapTimesMs: [39_000, 38_000, 37_000], placement: 2 },
  });
  assert.equal(slower.status, 201, JSON.stringify(slower.json));
  assert.equal(slower.json.records.race, false);
  assert.equal(slower.json.records.lap, false);
  assert.equal(slower.json.records.previousBestRaceMs, 111_000);
  assert.equal(slower.json.personalBest.bestRaceMs, 111_000);
  assert.equal(slower.json.personalBest.bestRaceCar, 'stratos');
  assert.equal(slower.json.personalBest.bestLapMs, 35_900);
  assert.equal(slower.json.player.stats.races, 2);
  assert.equal(slower.json.player.stats.wins, 1);
  assert.equal(slower.json.player.stats.bestRaceMs, 111_000);
  const stillCached = await call('GET', '/api/leaderboard?difficulty=pro&board=race');
  assert.equal(stillCached.json.cached, true);

  // 新对手更快：总成绩榜和最快圈榜都发生变化
  const rival = await newGuest('闪电二号');
  const rivalRace = await startTicket(rival.token, 'noctis', 'pro');
  now += 112_000;
  const rivalFinish = await call('POST', '/api/races/finish', {
    token: rival.token,
    payload: { raceId: rivalRace, trackId: 'costa-rosa', carId: 'noctis', difficulty: 'pro', totalTimeMs: 108_500, bestLapMs: 35_200, lapTimesMs: [37_000, 36_300, 35_200], placement: 1 },
  });
  assert.equal(rivalFinish.status, 201, JSON.stringify(rivalFinish.json));
  assert.equal(rivalFinish.json.personalBest.bestLapCar, 'noctis');
  const raceBoard = await call('GET', '/api/leaderboard?difficulty=pro&board=race&limit=10');
  assert.equal(raceBoard.json.cached, false);
  const ids = raceBoard.json.entries.map((e: any) => e.playerId);
  assert.ok(ids.indexOf(rival.player.id) < ids.indexOf(racer.player.id));
  assert.equal(raceBoard.json.entries.find((e: any) => e.playerId === rival.player.id).timeMs, 108_500);
  const lapBoard = await call('GET', '/api/leaderboard?difficulty=pro&board=lap&limit=10');
  assert.ok(lapBoard.json.entries.findIndex((e: any) => e.playerId === rival.player.id) < lapBoard.json.entries.findIndex((e: any) => e.playerId === racer.player.id));
  assert.equal(lapBoard.json.entries.find((e: any) => e.playerId === rival.player.id).carId, 'noctis');

  const mine = await call('GET', '/api/leaderboard/me?difficulty=pro', { token: racer.token });
  assert.equal(mine.status, 200);
  assert.equal(mine.json.standing.raceRank, 2);
  assert.equal(mine.json.standing.lapRank, 2);
  assert.equal(mine.json.personalBest.bestRaceMs, 111_000);
  assert.equal(mine.json.personalBest.bestLapMs, 35_900);
  const recent = await call('GET', '/api/races/recent?limit=5', { token: racer.token });
  assert.equal(recent.status, 200);
  assert.equal(recent.json.races.length, 2);
  assert.equal(recent.json.races[0].totalTimeMs, 114_000);
  assert.deepEqual(recent.json.races[1].lapTimesMs, [38_500, 36_200, 35_900]);
});

test('registered account upgrade keeps coins, stats and preferences across login', async () => {
  const guest = await newGuest('准备升级的车手');
  const raceId = await startTicket(guest.token, 'stratos', 'pro');
  now += 115_000;
  const finish = await call('POST', '/api/races/finish', {
    token: guest.token,
    payload: validResult(raceId, { coinsCollected: 47, nitroCollected: 4 }),
  });
  assert.equal(finish.status, 201, JSON.stringify(finish.json));
  assert.equal(finish.json.result.coinsCollected, 47);
  assert.equal(finish.json.result.nitroCollected, 4);
  assert.deepEqual(finish.json.player.wallet, { coins: 47, totalCollected: 47 });
  assert.deepEqual(finish.json.wallet, { coins: 47, totalCollected: 47 });

  const tooManyCoins = await call('POST', '/api/races/start', { token: guest.token, payload: { trackId: 'costa-rosa', carId: 'noctis', difficulty: 'legend' } });
  now += 120_000;
  const rejected = await call('POST', '/api/races/finish', {
    token: guest.token,
    payload: validResult(tooManyCoins.json.raceId, { carId: 'noctis', difficulty: 'legend', coinsCollected: 999 }),
  });
  assert.equal(rejected.status, 400);

  const prefs = await call('PATCH', '/api/me/preferences', { token: guest.token, payload: { selectedCar: 'noctis', difficulty: 'legend', muted: true } });
  assert.equal(prefs.status, 200);
  assert.deepEqual(prefs.json.player.preferences, { selectedCar: 'noctis', difficulty: 'legend', muted: true });
  const badPrefs = await call('PATCH', '/api/me/preferences', { token: guest.token, payload: { selectedCar: 'hovercraft' } });
  assert.equal(badPrefs.status, 400);
  const emptyPrefs = await call('PATCH', '/api/me/preferences', { token: guest.token, payload: {} });
  assert.equal(emptyPrefs.status, 400);

  const upgraded = await call('POST', '/api/auth/upgrade', {
    token: guest.token,
    payload: { username: 'Apex_Driver', password: 'strong-password-88', nickname: '正式车手' },
  });
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.json));
  assert.equal(upgraded.json.player.id, guest.player.id);
  assert.equal(upgraded.json.player.kind, 'registered');
  assert.equal(upgraded.json.player.username, 'apex_driver');
  assert.equal(upgraded.json.player.nickname, '正式车手');
  assert.equal(upgraded.json.player.stats.races, 1);
  assert.equal(upgraded.json.player.stats.bestRaceMs, 111_000);
  assert.equal(upgraded.json.player.wallet.coins, 47);
  assert.deepEqual(upgraded.json.player.preferences, { selectedCar: 'noctis', difficulty: 'legend', muted: true });
  const again = await call('POST', '/api/auth/upgrade', { token: upgraded.json.token, payload: { username: 'second_name', password: 'another-pass-99' } });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'ALREADY_REGISTERED');
  const taken = await call('POST', '/api/auth/upgrade', { token: (await newGuest('另一个游客')).token, payload: { username: 'apex_driver', password: 'another-pass-99' } });
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'USERNAME_TAKEN');

  const login = await call('POST', '/api/auth/login', { payload: { username: 'apex_driver', password: 'strong-password-88' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  assert.equal(login.json.player.id, guest.player.id);
  assert.equal(login.json.player.wallet.coins, 47);
  assert.equal(login.json.player.wallet.totalCollected, 47);
  assert.deepEqual(login.json.player.preferences, { selectedCar: 'noctis', difficulty: 'legend', muted: true });
  const me = await call('GET', '/api/me', { token: login.json.token });
  assert.equal(me.json.player.stats.races, 1);
  assert.equal(me.json.player.wallet.coins, 47);
  const recent = await call('GET', '/api/races/recent', { token: login.json.token });
  assert.equal(recent.json.races[0].coinsCollected, 47);
  assert.equal(recent.json.races[0].nitroCollected, 4);
  const out = await call('POST', '/api/auth/logout', { token: login.json.token });
  assert.equal(out.status, 200);
  assert.equal((await call('GET', '/api/me', { token: login.json.token })).status, 401);
});

test('complete user data snapshot persists best lap, stats, wallet and preferences', async () => {
  const guest = await newGuest('存档车手');
  const id = await startTicket(guest.token, 'solaris', 'legend');
  now += 120_000;
  const finish = await call('POST', '/api/races/finish', {
    token: guest.token,
    payload: validResult(id, { carId: 'solaris', difficulty: 'legend', bestLapMs: 33_400, lapTimesMs: [36_100, 34_800, 33_400], totalTimeMs: 104_500, coinsCollected: 23, nitroCollected: 2 }),
  });
  assert.equal(finish.status, 201, JSON.stringify(finish.json));

  // 模拟在另一台设备重新登录：所有用户数据都应从云端恢复，包括个人最快圈速
  const data = await call('GET', '/api/me/data', { token: guest.token });
  assert.equal(data.status, 200);
  assert.equal(data.json.player.stats.bestLapMs, 33_400);
  assert.equal(data.json.player.stats.bestRaceMs, 104_500);
  assert.equal(data.json.player.stats.races, 1);
  assert.equal(data.json.player.wallet.coins, 23);
  assert.equal(data.json.personalBests.length, 1);
  assert.equal(data.json.personalBests[0].difficulty, 'legend');
  assert.equal(data.json.personalBests[0].bestLapMs, 33_400);
  assert.equal(data.json.personalBests[0].bestLapCar, 'solaris');
  assert.equal(data.json.recentRaces.length, 1);
  assert.equal(data.json.recentRaces[0].bestLapMs, 33_400);
  assert.deepEqual(data.json.recentRaces[0].lapTimesMs, [36_100, 34_800, 33_400]);
  assert.equal(data.json.recentRaces[0].coinsCollected, 23);
  assert.equal(data.json.recentRaces[0].nitroCollected, 2);
});

test('leaderboard query validation and not found handler', async () => {
  assert.equal((await call('GET', '/api/leaderboard?difficulty=hardcore')).status, 400);
  assert.equal((await call('GET', '/api/leaderboard?board=top')).status, 400);
  assert.equal((await call('GET', '/api/leaderboard?limit=999')).status, 400);
  assert.equal((await call('GET', '/api/leaderboard?trackId=unknown')).status, 400);
  const missing = await call('GET', '/api/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, 'NOT_FOUND');
});

test('redis-backed fixed-window rate limiting returns 429', async () => {
  const limited = await makeApp({ AUTH_RATE_LIMIT_PER_MINUTE: '2' });
  try {
    const send = () => limited.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
    assert.equal((await send()).statusCode, 201);
    assert.equal((await send()).statusCode, 201);
    const third = await send();
    assert.equal(third.statusCode, 429);
    assert.equal(third.json().code, 'RATE_LIMITED');
  } finally {
    await limited.close();
  }
});

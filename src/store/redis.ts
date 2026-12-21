import { Redis } from 'ioredis';
import type { RaceTicket } from '../domain/types.js';
import type { CacheStore } from './interfaces.js';

const INCR_WITH_TTL = `
local value = redis.call('INCR', KEYS[1])
if value == 1 and tonumber(ARGV[1]) > 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return value
`;

const GET_AND_DELETE = `
local value = redis.call('GET', KEYS[1])
if value then
  redis.call('DEL', KEYS[1])
end
return value
`;

const COMPARE_AND_DELETE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export class RedisCacheStore implements CacheStore {
  readonly kind = 'redis';
  private readonly redis: Redis;
  private readonly prefix: string;

  constructor(url: string, prefix = 'vesper:') {
    this.prefix = prefix;
    this.redis = new Redis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      connectTimeout: 5000,
      enableReadyCheck: true,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    });
    // 避免无人监听的 error 事件导致进程崩溃；具体请求失败会正常 reject 并由上层处理。
    this.redis.on('error', () => {});
  }

  private k(key: string): string {
    return this.prefix + key;
  }

  async init(): Promise<void> {
    if (this.redis.status === 'wait') await this.redis.connect();
    await this.redis.ping();
  }

  async close(): Promise<void> {
    try { await this.redis.quit(); } catch { this.redis.disconnect(); }
  }

  async ping(): Promise<void> {
    await this.redis.ping();
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(this.k(key));
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(this.k(key), value, 'EX', ttlSeconds);
  }

  async del(key: string): Promise<void> {
    await this.redis.del(this.k(key));
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const result = await this.redis.eval(INCR_WITH_TTL, 1, this.k(key), String(ttlSeconds ?? 0));
    return Number(result);
  }

  async getdel(key: string): Promise<string | null> {
    const result = await this.redis.eval(GET_AND_DELETE, 1, this.k(key));
    return result === null || result === undefined ? null : String(result);
  }

  async delIfEquals(key: string, expected: string): Promise<boolean> {
    const result = await this.redis.eval(COMPARE_AND_DELETE, 1, this.k(key), expected);
    return Number(result) === 1;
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

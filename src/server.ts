import 'dotenv/config';
import { buildApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import { MemoryCacheStore, MemoryDataStore } from './store/memory.js';
import { createMysqlPool, MySqlDataStore } from './store/mysql.js';
import { RedisCacheStore } from './store/redis.js';
import type { CacheStore, DataStore } from './store/interfaces.js';

async function createStores(config: AppConfig): Promise<{ store: DataStore; cache: CacheStore }> {
  if (config.storeMode === 'memory') {
    return { store: new MemoryDataStore(), cache: new MemoryCacheStore(config.clock) };
  }
  const store = new MySqlDataStore(createMysqlPool(config.databaseUrl));
  const cache = new RedisCacheStore(config.redisUrl, config.redisPrefix);
  try {
    await Promise.all([store.init(), cache.init()]);
  } catch (err) {
    await Promise.allSettled([cache.close(), store.close()]);
    throw err;
  }
  return { store, cache };
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (config.storeMode === 'memory') {
    console.warn('[vesper-api] STORE_MODE=memory：使用内存存储，仅供开发/测试，重启后数据会丢失');
  }
  const { store, cache } = await createStores(config);
  const app = await buildApp({ store, cache, config });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down VESPER API');
    try { await app.close(); process.exit(0); } catch { process.exit(1); }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ mode: config.storeMode, port: config.port, host: config.host }, 'VESPER API ready');
  } catch (err) {
    app.log.error(err);
    await app.close().catch(() => {});
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[vesper-api] 启动失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});

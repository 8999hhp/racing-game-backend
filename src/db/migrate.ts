import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { parseMysqlUrl } from '../store/mysql.js';

/**
 * 轻量 SQL 迁移器：按文件名顺序执行 sql/*.sql，并记录在 schema_migrations。
 * 每个迁移文件只执行一次；请勿修改已执行过的迁移，新增变更请追加新文件。
 */
export async function runMigrations(databaseUrl: string, sqlDir: string): Promise<string[]> {
  const conn = await mysql.createConnection({ ...parseMysqlUrl(databaseUrl), multipleStatements: true });
  const appliedNow: string[] = [];
  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id VARCHAR(128) NOT NULL,
        applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    const [rows] = await conn.query<RowDataPacket[]>('SELECT id FROM schema_migrations');
    const applied = new Set(rows.map((r) => String(r.id)));
    const files = fs.readdirSync(sqlDir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = fs.readFileSync(path.join(sqlDir, file), 'utf8');
      await conn.beginTransaction();
      try {
        await conn.query(sql);
        await conn.execute('INSERT INTO schema_migrations (id) VALUES (?)', [file]);
        await conn.commit();
        appliedNow.push(file);
      } catch (err) {
        await conn.rollback();
        throw new Error(`迁移 ${file} 执行失败: ${(err as Error).message}`);
      }
    }
  } finally {
    await conn.end();
  }
  return appliedNow;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('缺少 DATABASE_URL');
  const here = path.dirname(fileURLToPath(import.meta.url));
  // 源码运行（src/db）与编译后运行（dist/db）都在 backend 根目录下寻找 sql/
  const sqlDir = path.resolve(here, '../../sql');
  const applied = await runMigrations(databaseUrl, sqlDir);
  if (applied.length === 0) console.log('[migrate] 数据库结构已是最新，无需迁移');
  else console.log(`[migrate] 已应用迁移: ${applied.join(', ')}`);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch((err) => {
    console.error('[migrate] 失败:', err.message);
    process.exit(1);
  });
}

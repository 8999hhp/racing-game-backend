# VESPER Racing Backend · 暮星极速后端 API

为网页 3D 赛车游戏 **VESPER · 暮星极速** 提供在线能力的生产级后端：

**Fastify 5 + TypeScript + MySQL 8 + Redis**。负责正式账号与游客身份、全量用户存档、赛事票据、成绩校验、金币资产、个人最佳、全球排行榜与最近战绩。

前端仓库：配套的 `racing-game-frontend`

## 核心设计

```text
浏览器（VESPER 前端）
   │  HTTPS 同源 /api/*
   ▼
Nginx ──静态资源──▶ /var/www/vesper/frontend/dist
   │ proxy_pass http://127.0.0.1:3000
   ▼
Fastify API（127.0.0.1:3000，systemd: vesper-api）
   ├── MySQL 8：players / race_results / personal_bests（唯一事实来源，事务写入）
   └── Redis：一次性赛事票据、固定窗口限流、JWT 注销黑名单、排行榜缓存与版本号
```

- **账号与全量存档**：支持免注册游客（自动创建、可改昵称）与正式账号（注册 / 登录 / bcrypt 哈希 / JWT HS256 / 注销吊销）。玩家表持久化昵称、累计完赛/夺冠、个人最佳、金币余额与累计金币、当前座驾、难度与静音偏好；`race_results` 持久化每场圈速、排名、车辆、难度及金币/氮气拾取数；`personal_bests` 持久化各难度最佳。`POST /api/auth/upgrade` 可把当前游客原地升级为正式账号，保留同一车手 ID 的全部数据。换设备登录后 `/api/me` 返回全部当前档案与偏好，`/api/races/recent` 返回最近战绩。
- **金币资产入账**：`POST /api/races/finish` 接受 `coinsCollected`（0–300）与 `nitroCollected`（0–60），只在通过票据、时长、圈速校验后于同一事务累加 `players.coins`、`players.total_coins_collected` 并写入 `race_results`。金币余额为整数，未来可用于商店消费；氮气只影响当场可玩资源，不进入钱包。
- **一次性赛事票据**：前端点击「立即发车」时调用 `POST /api/races/start`，后端把 `raceId`、车手、赛道、车辆、难度、发车时间写入 Redis 并设置 TTL（默认 1 小时）。结算时必须携带同一张票据，消费即销毁，防止重放。
- **服务端成绩校验**：
  - 票据归属、有效期、票面配置（车辆 / 难度 / 赛道）一致；
  - 固定 3 圈、每圈都是整数毫秒；
  - 每圈不得低于合理下限 `MIN_LAP_MS`（默认 20s）或超过上限；
  - `bestLapMs` 必须等于三圈中的最小值；
  - `totalTimeMs` 必须等于三圈之和加上从发车到首次过线的耗时（允许 ±2ms 舍入与最多 `MAX_LINE_DELTA_MS`）；
  - 真实经过时间必须与上报的比赛时长匹配（默认允许 10% 与 2.5s 的设备性能余量），瞬间伪造的成绩会被拒绝。
- **事务与个人最佳**：`POST /api/races/finish` 在单个 MySQL 事务内插入 `race_results`、累加车手完赛/夺冠次数、按赛道+难度分别更新完赛最佳与最快圈最佳（两者可来自不同车辆/场次）。
- **排行榜**：完赛总用时榜 / 最快单圈榜，支持 `rookie / pro / legend` 三档独立排名。热点榜单 JSON 缓存在 Redis，只有刷新个人最佳才递增版本号使旧缓存失效，MySQL 始终是事实来源。
- **限流**：认证、发车、结算、排行榜分别按 IP 或车手 ID 在 Redis 中做固定窗口计数，超限返回 `429 RATE_LIMITED`。
- **优雅降级**：前端在 API 不可达时自动退回离线模式，单机游戏与本地记录不受影响。

## 快速开始

环境要求：Node.js ≥ 20，推荐 pnpm 10/11（`corepack enable` 或 `npm i -g pnpm`）。

### 方式 A：本地无依赖体验（内存适配器，仅供开发/测试）

```bash
pnpm install
NODE_ENV=development STORE_MODE=memory pnpm dev
# Windows PowerShell:
# $env:NODE_ENV='development'; $env:STORE_MODE='memory'; pnpm dev
```

启动后访问 `http://127.0.0.1:3000/api/health`。此模式数据保存在内存，重启丢失。前端在 `frontend/` 下执行 `pnpm dev` 后会把 `/api` 代理到本机 3000 端口。

### 方式 B：真实 MySQL + Redis

```bash
pnpm install
cp .env.example .env      # 填写 DATABASE_URL / REDIS_URL / JWT_SECRET
pnpm db:migrate           # 执行 sql/*.sql，创建表结构
pnpm dev                  # 或 pnpm build && pnpm start
```

`pnpm db:migrate` 的迁移记录保存在 `schema_migrations`，可重复执行；新增结构变更请追加 `sql/002_xxx.sql`，不要修改已应用的迁移。

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | tsx watch 开发模式 |
| `pnpm typecheck` | TypeScript 严格类型检查 |
| `pnpm test` | 运行 `tests/api.test.ts`，覆盖认证、票据、作弊校验、PB、排行榜缓存、限流 |
| `pnpm build` | 编译到 `dist/` |
| `pnpm start` | 运行编译产物 `dist/server.js` |
| `pnpm db:migrate` / `pnpm db:migrate:prod` | 源码 / 编译产物执行数据库迁移 |

## API 一览

所有响应均为 JSON。错误格式统一为 `{ "error": "中文说明", "code": "MACHINE_CODE" }`。需要登录的接口使用 `Authorization: Bearer <JWT>`。

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/health` | 否 | 服务与 MySQL / Redis 健康状态，依赖异常返回 503 |
| POST | `/api/auth/guest` | 否 | 创建游客车手，body 可带 `nickname`；返回 `{token,expiresIn,player}` |
| POST | `/api/auth/register` | 否 | 注册正式车手 `{username,password,nickname?}`；用户名 3–20 位字母数字下划线，密码 8–72 位 |
| POST | `/api/auth/upgrade` | 是（游客） | 将当前游客升级为正式账号 `{username,password,nickname?}`，保留原车手 ID 的金币、战绩、最佳与偏好 |
| POST | `/api/auth/login` | 否 | 登录 `{username,password}`，返回完整档案 `{token,expiresIn,player}` |
| POST | `/api/auth/logout` | 是 | 将当前 JWT 的 `jti` 写入 Redis 黑名单直至过期 |
| GET | `/api/me` | 是 | 当前车手档案：`stats` 累计统计、`wallet` 金币资产、`preferences` 偏好 |
| GET | `/api/me/data` | 是 | 完整云端存档：`player`、`personalBests`（各难度最佳完赛/最快圈）、`recentRaces`（含逐圈成绩与最快圈） |
| PATCH | `/api/me` | 是 | 修改昵称 `{nickname}`（2–16 字符） |
| PATCH | `/api/me/preferences` | 是 | 保存偏好，至少一个字段：`{selectedCar?,difficulty?,muted?}` |
| POST | `/api/races/start` | 是 | 申请一次性赛事票据 `{trackId,carId,difficulty,laps?}` |
| POST | `/api/races/finish` | 是 | 提交成绩与 `coinsCollected/nitroCollected` 并结算；成功返回 201、记录、个人最佳、当前排名、`wallet` 与最新 `player` |
| GET | `/api/races/recent?limit=6` | 是 | 当前车手最近完赛记录（1–30），包含金币与氮气拾取数 |
| GET | `/api/leaderboard?trackId=costa-rosa&difficulty=pro&board=race&limit=20` | 否 | 全球排行榜；`difficulty=rookie\|pro\|legend`，`board=race\|lap`，`limit=1..100` |
| GET | `/api/leaderboard/me?difficulty=pro` | 是 | 当前车手在该难度下的个人最佳与双榜名次 |

合法游戏内容 ID：`trackId=costa-rosa`，`carId=stratos|solaris|noctis`，`difficulty=rookie|pro|legend`，固定 3 圈、6 车。

### 请求示例

```bash
# 1) 创建游客车手
curl -s -X POST http://127.0.0.1:3000/api/auth/guest \
  -H 'Content-Type: application/json' -d '{"nickname":"暮光车手"}'
# 记录返回的 token，下面用 $TOKEN 表示

# 2) 发车申请票据
curl -s -X POST http://127.0.0.1:3000/api/races/start \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"trackId":"costa-rosa","carId":"stratos","difficulty":"pro"}'

# 3) 冲线提交（totalTimeMs 从 GO 开始，lapTimesMs 为三个完整圈；placement 为 1–6）
curl -s -X POST http://127.0.0.1:3000/api/races/finish \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"raceId":"<上一步返回的 raceId>","trackId":"costa-rosa","carId":"stratos","difficulty":"pro","totalTimeMs":113467,"bestLapMs":36817,"lapTimesMs":[37300,36817,36850],"placement":6}'

# 4) 查看职业组完赛榜
curl -s 'http://127.0.0.1:3000/api/leaderboard?difficulty=pro&board=race&limit=20'
```

### 结算响应示例

```json
{
  "ok": true,
  "raceId": "…",
  "records": { "race": true, "lap": true, "previousBestRaceMs": null, "previousBestLapMs": null },
  "personalBest": { "trackId": "costa-rosa", "difficulty": "pro", "bestRaceMs": 113467, "bestRaceCar": "stratos", "bestLapMs": 36817, "bestLapCar": "stratos" },
  "standing": { "raceRank": 1, "lapRank": 1, "totalPlayers": 1 },
  "player": { "id": "…", "kind": "guest", "nickname": "暮光车手", "stats": { "races": 1, "wins": 0, "bestRaceMs": 113467, "bestLapMs": 36817 } }
}
```

## 项目结构

```text
backend/
├─ src/
│  ├─ server.ts              启动入口：加载配置、建立 MySQL/Redis、监听与优雅退出
│  ├─ app.ts                 Fastify 应用、CORS、安全响应头、全部路由、统一错误处理
│  ├─ config.ts              环境变量校验与游戏合法 ID 常量
│  ├─ services/
│  │  ├─ authService.ts      游客/注册/登录、JWT 签发校验、注销吊销、改名
│  │  ├─ raceService.ts      赛事票据签发、成绩防作弊校验、结算响应
│  │  └─ leaderboardService.ts 榜单缓存、我的排名、最近战绩
│  ├─ store/
│  │  ├─ interfaces.ts       DataStore / CacheStore 抽象
│  │  ├─ mysql.ts            MySQL 持久化（事务更新 PB）
│  │  ├─ redis.ts            Redis Lua 原子操作、票据、限流、缓存
│  │  └─ memory.ts           测试与本地演示用内存实现
│  ├─ domain/types.ts        领域类型
│  ├─ lib/errors.ts          HttpError 与错误工厂
│  └─ db/migrate.ts          SQL 迁移器
├─ sql/001_init.sql          初始表结构（players / personal_bests / race_results）
├─ sql/002_user_data.sql     正式账号数据扩展：金币钱包、累计金币、偏好与每场拾取数
├─ tests/api.test.ts         后端 API 测试
├─ deploy/                   Nginx、systemd、部署脚本
├─ .env.example
└─ ecosystem.config.cjs      PM2 可选配置
```

## 测试

```bash
pnpm typecheck
pnpm test
pnpm build
```

测试使用 `STORE_MODE=memory` 与可控时钟，不依赖本机安装 MySQL/Redis：覆盖游客与正式账号、账号注册/升级/登录/注销、金币入账与上限、偏好保存与校验、套票重放、配置不符、虚假完赛时间、圈速与总用时校验、票据盗用、个人最佳更新、Redis 榜单缓存命中与失效、排行榜排序与分页校验、429 限流。共 8 项 API 测试全部通过。

> 生产适配器（`store/mysql.ts`、`store/redis.ts`）与内存适配器实现同一接口；上线前建议在测试用 MySQL/Redis 实例执行一次迁移与冒烟测试。SQL 使用 MySQL 8.0+ 语法（InnoDB / utf8mb4 / JSON / `FOR UPDATE` 行锁）。

## 部署到云主机

云主机已具备 Nginx、MySQL、Redis 时，完整的从零上线步骤、目录规划、HTTPS、升级回滚与排障见 **[deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md)**。

快速命令（在云主机仓库目录内）：

```bash
bash deploy/deploy-backend.sh
```

健康检查：`curl -fsS https://你的域名/api/health` 应返回 `ok: true` 且 `mysql: up`、`redis: up`。

## 安全说明

- `.env`、私钥、数据库密码永远不要提交到 Git；仓库只包含 `.env.example` 占位符。
- 生产必须设置至少 32 字符的随机 `JWT_SECRET`；更换该密钥会使所有已签发 JWT 立即失效。
- 建议 Redis `bind 127.0.0.1` 并设置 `requirepass`；MySQL 仅监听内网/本机，安全组只开放 22、80、443。
- 当前校验能挡住重放票据、改配置、明显不合理的圈速和秒交成绩，金币/氮气拾取数限制在物理可达范围内并与合法完赛一起入账；但单机成绩与拾取路径最终由客户端上报，无法达到专业反作弊级别。若未来加入回放/输入轨迹，可在 `raceService.finishRace` 中接入服务端复算。

# VESPER 暮星极速 · 云主机上线指南

本指南面向一台已经装有 **Nginx、MySQL、Redis** 的 Linux 云主机（Ubuntu 22.04/24.04 或 Debian 12 为例，root/sudo 权限），把两个 GitHub 仓库部署为同域 HTTPS 站点：

- 前端仓库：`racing-game-frontend` → Nginx 直接托管静态文件
- 后端仓库：`racing-game-backend` → systemd 常驻 `vesper-api`，Nginx 将 `/api/` 反向代理到 `127.0.0.1:3000`

```text
互联网 ──443/80──▶ Nginx (game.example.com)
                     ├─ /            → /var/www/vesper/frontend/dist （Vite 静态站点）
                     ├─ /assets/*    → 长缓存 immutable
                     └─ /api/*       → http://127.0.0.1:3000 （Fastify）
                                           ├─ MySQL 127.0.0.1:3306  vesper_game
                                           └─ Redis 127.0.0.1:6379  db0
```

> 下文所有 `game.example.com`、`CHANGE_ME_xxx` 请替换为你的真实域名与强密码。切勿把 `.env`、数据库密码或 SSH 私钥提交进 Git。

---

## 0. 上线前检查清单

| 项目 | 要求 |
| --- | --- |
| 域名 | 已将 `game.example.com` 的 A 记录解析到云主机公网 IP（国内节点域名需完成 ICP 备案） |
| 安全组 / 防火墙 | 公网只放行 22、80、443；**不要**放行 3000、3306、6379 |
| 软件 | Nginx ≥ 1.18、MySQL ≥ 8.0、Redis ≥ 6、Node.js ≥ 20、pnpm 10/11、Git、curl、certbot |
| 内存 | 2 GB 起步即可运行本游戏；MySQL 与 Redis 按云主机已有配置调优 |
| 时区 | 建议统一 UTC；代码全部使用 UTC 毫秒时间戳，`mysql2` 配置 `timezone: 'Z'`，不依赖本机时区 |

```bash
# 以 Ubuntu 为例，仅安装缺失的软件；若 MySQL/Redis 由云厂商托管可跳过对应行
sudo apt update
sudo apt install -y git curl nginx mysql-server redis-server certbot python3-certbot-nginx
# Node.js 20 LTS（NodeSource 示例，已安装可跳过）
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pnpm@10.28.2
node -v && pnpm -v && nginx -v && mysql --version && redis-server --version
```

---

## 1. 初始化 MySQL：数据库、专用账号、表结构

### 1.1 创建数据库与最小权限账号

```bash
sudo mysql <<'SQL'
CREATE DATABASE IF NOT EXISTS vesper_game
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
-- 请替换为高强度随机密码；只允许本机连接
CREATE USER IF NOT EXISTS 'vesper_app'@'127.0.0.1' IDENTIFIED BY 'CHANGE_ME_DB_PASSWORD';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON vesper_game.* TO 'vesper_app'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
```

> 上述权限同时用于首次迁移和运行。若希望更严格，可用管理员账号执行一次迁移后，把运行账号收敛为 `SELECT, INSERT, UPDATE, DELETE`。

### 1.2 拉取后端代码并安装依赖

```bash
sudo mkdir -p /opt/vesper
sudo chown -R "$USER":"$USER" /opt/vesper
cd /opt/vesper
# 把 <your-github-username> 替换为实际托管账号；不要把真实账号写进文档或代码
git clone https://github.com/<your-github-username>/racing-game-backend.git backend
cd backend
pnpm install --frozen-lockfile
```

### 1.3 配置环境变量

```bash
cp .env.example .env
chmod 600 .env
# 生成 JWT 密钥（把输出填到 .env 的 JWT_SECRET）
openssl rand -hex 32
nano .env
```

`.env` 关键项：

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
STORE_MODE=mysql-redis
DATABASE_URL=mysql://vesper_app:CHANGE_ME_DB_PASSWORD@127.0.0.1:3306/vesper_game?charset=utf8mb4
REDIS_URL=redis://:CHANGE_ME_REDIS_PASSWORD@127.0.0.1:6379/0
REDIS_PREFIX=vesper:
JWT_SECRET=<openssl rand -hex 32 的输出>
CORS_ORIGIN=https://game.example.com
TRUST_PROXY=true
MIN_LAP_MS=20000
RACE_TICKET_TTL_SECONDS=3600
```

如果数据库/Redis 密码包含 `@ : / # ? %` 等字符，请先 URL 编码（例如用 Python：`python3 -c "import urllib.parse;print(urllib.parse.quote('密码',safe=''))"`）。前后端同域经 Nginx 代理时浏览器不跨域，`CORS_ORIGIN` 仅作为安全白名单；若前端单独走 CDN 域名，把该源写进去（多个用逗号分隔）。

### 1.4 构建并执行迁移

```bash
pnpm typecheck
pnpm test          # 内存模式单元测试，不需要数据库
pnpm build
pnpm db:migrate:prod
```

迁移器会依次执行 `sql/001_init.sql` 与 `sql/002_user_data.sql`：创建 `players`、`race_results`、`personal_bests`、`schema_migrations` 四张表，并为 `players` 增加金币余额/累计金币/座驾/难度/静音偏好字段，为 `race_results` 增加每场金币与氮气拾取数。已上线旧库无需重建，重新构建并运行 `pnpm db:migrate:prod` 即可增量升级；建议执行前照例做一次数据库备份。验证：

```bash
mysql -h127.0.0.1 -uvesper_app -p vesper_game -e 'SHOW TABLES;'
```

---

## 2. 加固并验证 Redis

`/etc/redis/redis.conf` 建议：

```conf
bind 127.0.0.1 ::1
protected-mode yes
requirepass CHANGE_ME_REDIS_PASSWORD
port 6379
```

```bash
sudo systemctl enable --now redis-server
sudo systemctl restart redis-server
redis-cli -h 127.0.0.1 -a 'CHANGE_ME_REDIS_PASSWORD' ping   # 应返回 PONG
```

Redis 用途：`vesper:ticket:*`（一次性赛事票据，TTL 1h）、`vesper:rl:*`（限流计数，TTL 60s）、`vesper:revoked:*`（注销 JWT 黑名单）、`vesper:lb:version:*` 与 `vesper:lb:data:*`（榜单缓存，TTL 30s）。**Redis 丢数据不会丢成绩**，MySQL 是事实来源；若未来启用持久化，可自行开启 AOF。

---

## 3. 用 systemd 常驻后端 API

```bash
# 创建专用低权限用户（不能登录 shell）
sudo useradd --system --home /opt/vesper --shell /usr/sbin/nologin vesper 2>/dev/null || true
sudo chown -R vesper:vesper /opt/vesper/backend
sudo install -m 644 /opt/vesper/backend/deploy/vesper-api.service /etc/systemd/system/vesper-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now vesper-api
sudo systemctl status vesper-api --no-pager
curl -fsS http://127.0.0.1:3000/api/health
```

预期健康检查：

```json
{"ok":true,"service":"vesper-api","version":"1.0.0","mode":"mysql-redis","dependencies":{"mysql":"up","redis":"up"}}
```

若启动失败：`sudo journalctl -u vesper-api -n 80 --no-pager`。常见原因是 `.env` 未填、数据库密码错误、Redis 未启动或 `JWT_SECRET` 太短。`vesper` 用户必须有权限读取 `/opt/vesper/backend/.env`（`chown vesper:vesper .env && chmod 600 .env`）。

> 若更习惯 PM2：`npm i -g pm2 && pm2 start ecosystem.config.cjs --env production && pm2 save && pm2 startup`，但不要同时启用 systemd 与 PM2 两套进程。

---

## 4. 构建并发布前端静态站点

```bash
cd /opt/vesper
git clone https://github.com/<your-github-username>/racing-game-frontend.git frontend
cd frontend
pnpm install --frozen-lockfile
pnpm build
sudo mkdir -p /var/www/vesper/frontend
sudo cp -r dist /var/www/vesper/frontend/dist
sudo chown -R www-data:www-data /var/www/vesper/frontend
```

前端默认请求同源相对路径 `/api`，因此无需在前端写死云主机 IP，也无需重新编译即可换域名。若确需把 API 放到独立域名，可在构建前设置 `VITE_API_BASE_URL=https://api.example.com/api`，同时后端 `.env` 配置对应的 `CORS_ORIGIN`。

---

## 5. 配置 Nginx、域名与 HTTPS

### 5.1 先启用 HTTP 站点（申请证书前）

```bash
sudo mkdir -p /var/www/certbot
sudo cp /opt/vesper/backend/deploy/nginx/vesper-bootstrap.conf /etc/nginx/sites-available/vesper.conf
sudo sed -i 's/game.example.com/你的真实域名/g' /etc/nginx/sites-available/vesper.conf
sudo ln -sf /etc/nginx/sites-available/vesper.conf /etc/nginx/sites-enabled/vesper.conf
# 如默认站点占用 80 冲突，可移除默认站点链接
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

此时 `http://你的域名/` 已经能打开游戏，`http://你的域名/api/health` 能访问后端。

### 5.2 申请 Let's Encrypt 证书并启用 HTTPS

```bash
sudo certbot certonly --webroot -w /var/www/certbot -d 你的真实域名 --email 你的邮箱 --agree-tos --no-eff-email
# 替换为最终的 HTTPS 配置
sudo cp /opt/vesper/backend/deploy/nginx/vesper.conf /etc/nginx/sites-available/vesper.conf
sudo sed -i 's/game.example.com/你的真实域名/g' /etc/nginx/sites-available/vesper.conf
sudo nginx -t && sudo systemctl reload nginx
```

Certbot 的 apt 包会自动安装 systemd timer 续期，可用 `sudo certbot renew --dry-run` 验证。完成后：

```bash
curl -I https://你的域名/                     # 200，index.html no-cache
curl -fsS https://你的域名/api/health          # ok:true mysql:up redis:up
curl -s 'https://你的域名/api/leaderboard?difficulty=pro' 
```

安全组/UFW 只开放 80、443、22（或自定义 SSH 端口）：

```bash
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable
```

---

## 6. 日常更新与回滚

### 6.1 手动更新（推荐脚本）

```bash
# 后端
cd /opt/vesper/backend
git pull --ff-only origin main
bash deploy/deploy-backend.sh     # 安装→测试→构建→迁移→重启→健康检查
sudo journalctl -u vesper-api -f  # 查看日志

# 前端
cd /opt/vesper/frontend
git pull --ff-only origin main
bash deploy/deploy-frontend.sh    # 构建并原子切换 dist，reload nginx
```

脚本使用 `pnpm-lock.yaml` 冻结安装，可复现构建。首次使用请 `chmod +x deploy/*.sh`（Git 提交已保留可执行位则无需）。

### 6.2 回滚

```bash
# 后端：切回上一个提交重新构建并重启
cd /opt/vesper/backend && git log --oneline -5
git checkout <上一个稳定 commit>
pnpm install --frozen-lockfile && pnpm build && sudo systemctl restart vesper-api

# 前端（deploy-frontend.sh 保留了上一版目录）
sudo rm -rf /var/www/vesper/frontend/dist && sudo mv /var/www/vesper/frontend/dist.prev /var/www/vesper/frontend/dist
```

数据库迁移只做增量追加；`001` 为初始建表，`002_user_data.sql` 只对现有表 `ADD COLUMN`（新列均有默认值），旧代码可向后兼容。新后端依赖 `002` 的钱包与偏好列，回滚前端或旧后端不影响新增账号数据；回滚到不识别新列的旧后端后再上线新后端时，重新执行迁移即可。

### 6.3 GitHub Actions

两个仓库都包含 `.github/workflows/ci.yml`：推送到 `main` 或提交 PR 时自动安装依赖、运行测试/构建，保证远端始终可构建。服务器尚未提供 SSH 凭据前不启用自动部署；需要 CD 时可在 Actions Secrets 配置 `HOST / USER / SSH_KEY / BACKEND_PATH / FRONTEND_PATH` 并复用上述两个部署脚本。

---

## 7. 监控、备份与排障

```bash
# 服务与日志
sudo systemctl status vesper-api nginx mysql redis-server
sudo journalctl -u vesper-api -n 100 --no-pager
sudo tail -n 80 /var/log/nginx/vesper.error.log

# 备份 MySQL（建议每日 cron + 上传对象存储，定期恢复演练）
mysqldump --single-transaction --routines --triggers -uvesper_app -p vesper_game | gzip > /var/backups/vesper-$(date +%F).sql.gz

# 验证写链路（真实浏览器完成一场比赛后查询）
mysql -uvesper_app -p vesper_game -e 'SELECT COUNT(*) AS races FROM race_results; SELECT id,nickname,total_races,total_wins,best_race_ms FROM players ORDER BY total_races DESC LIMIT 10;'
redis-cli -a 'CHANGE_ME_REDIS_PASSWORD' --scan --pattern 'vesper:lb:*'
```

| 现象 | 排查方向 |
| --- | --- |
| 页面 502 Bad Gateway | 后端未启动/崩溃：`systemctl status vesper-api`、`journalctl -u vesper-api`；确认 `HOST=127.0.0.1 PORT=3000` |
| `/api/health` 返回 503 | `dependencies.mysql/redis` 哪个为 down 查哪个；确认 `.env` 密码 URL 编码、Redis `requirepass` 一致 |
| 游戏右上角显示灰点/离线模式 | 浏览器 Network 看 `/api/auth/guest`；Nginx `/api/` 代理路径、HTTPS 混合内容、CORS 域名配置 |
| 完赛提示「成绩未被接受」 | 查看浏览器 Network 返回的 `code`：票据过期/重放、上报时长明显短于真实时间、每圈低于 `MIN_LAP_MS` 等 |
| 新成绩没出现在榜单 | 只有刷新**个人最佳**才改变名次；相同或更慢成绩仍会写入 `race_results` 与最近战绩，但不会覆盖 PB |
| 修改了昵称榜单没变 | 榜单缓存 TTL 30s，等待刷新或改名后等下一个缓存周期（缓存按版本号失效，不含昵称） |
| 1 核 1G 内存不足 | 为 MySQL 限制 `innodb_buffer_pool_size=128M`，Redis `maxmemory 64mb` + `allkeys-lru`，或升级到 2G |

### 可选：配置正式车手账号

游戏前端默认以游客车手自动登录即可上榜。后端同时提供正式账号 API：`POST /api/auth/register`、`POST /api/auth/login`；可用 curl 或未来扩展的前端登录界面调用。密码仅以 bcrypt 哈希保存，JWT 注销会写入 Redis 黑名单。

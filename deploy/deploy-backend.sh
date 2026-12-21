#!/usr/bin/env bash
# 在云主机上的 backend 仓库目录内执行：bash deploy/deploy-backend.sh
# 作用：安装锁定依赖 → 类型检查与测试 → 构建 → 数据库迁移 → 重启 systemd 服务。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "缺少 .env，请先 cp .env.example .env 并填写 MySQL / Redis / JWT_SECRET" >&2
  exit 1
fi

echo "[1/5] 安装依赖（严格使用 pnpm-lock.yaml）"
pnpm install --frozen-lockfile

echo "[2/5] 类型检查与 API 测试"
pnpm typecheck
pnpm test

echo "[3/5] 构建 TypeScript"
pnpm build

echo "[4/5] 执行 MySQL 迁移"
pnpm db:migrate:prod

echo "[5/5] 重启 API 服务"
sudo systemctl restart vesper-api
sudo systemctl --no-pager --lines=0 status vesper-api
curl -fsS http://127.0.0.1:3000/api/health && echo

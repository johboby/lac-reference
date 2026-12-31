#!/usr/bin/env bash
# 一键启动 LAC 服务（成品入口）
set -euo pipefail
cd "$(dirname "$0")/.."
node -e "const n=Number(process.versions.node.split('.')[0]);if(n<20){console.error('需要 Node >= 20');process.exit(1)}"
if [[ ! -d node_modules/ag-psd ]]; then echo "首次运行，安装依赖…"; npm ci --no-audit --no-fund; fi
PORT="${LAC_PORT:-8787}"
echo "启动 LAC 服务：http://127.0.0.1:${PORT}/  （控制台）"
echo "健康检查：curl -s http://127.0.0.1:${PORT}/health"
echo "对外部署请设置 LAC_TOKEN 与 LAC_HOST=0.0.0.0"
exec npm run serve

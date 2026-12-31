#!/usr/bin/env bash
# 本地等价 CI：与 .github/workflows/ci.yml 同一套顺序，缺工具时如实降级
set -euo pipefail
cd "$(dirname "$0")/.."
echo "[1/12]  npm ci";            npm ci --no-audit --no-fund
echo "[2/12]  npm test";          npm test
echo "[3/12]  demos";             npm run demo:p0 && npm run demo:p2 && npm run demo:p5 && npm run demo
echo "[4/12]  npm run audit";     npm run audit
echo "[5/12]  doctor";            npm run doctor
echo "[6/12]  doctor (bare)";     node cli/lac-doctor.js --simulate=bare --json > /tmp/lac-doctor-bare.json || true
echo "[7/12]  external build";    npm run build:run -- \
  --ir examples/quickstart/project.ir.json \
  --tokens examples/quickstart/tokens.json \
  --out build/quickstart
echo "[8/12]  partial + no-wipe"; node cli/lac-build.js \
  --ir examples/quickstart/project.ir.json \
  --tokens examples/quickstart/tokens.json \
  --out build/partial --targets pptx,exr,semantics --no-smoke && \
  npm run audit build/partial && \
  node cli/lac-build.js --ir examples/quickstart/project.ir.json \
  --tokens examples/quickstart/tokens.json \
  --out build/partial --targets semantics --no-smoke --no-wipe && \
  npm run audit build/partial
echo "[9/12]  serve:smoke"; npm run serve:smoke
echo "[10/12]  handoff";     npm run handoff
echo "[11/12]  landing";     npm run landing:audit
echo "[12/12]  source-audit"; npm run audit:source
echo "本地 CI 全链路通过"

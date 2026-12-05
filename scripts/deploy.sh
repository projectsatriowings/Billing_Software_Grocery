#!/bin/bash
set -e

echo "🚀 [Deploy] Pulling latest changes from main..."
git pull origin main

echo "📦 [Deploy] Installing dependencies (skipping Electron desktop binary)..."
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install --no-audit --no-fund

echo "📦 [Deploy] Building client bundle..."
npm run build

echo "🔄 [Deploy] Restarting PM2 process cleanly..."
pm2 startOrRestart ecosystem.config.cjs --update-env
pm2 save || true

echo "⏳ [Deploy] Verifying server health..."
PORT=$(grep -E '^PORT=' .env 2>/dev/null | tail -n1 | cut -d'=' -f2 | tr -d '\r"' | xargs || true)
PORT=${PORT:-3000}
for i in {1..30}; do
  if curl -s "http://127.0.0.1:${PORT}/api/health" | grep -q '"ok":true'; then
    echo "✅ [Deploy] Server is live and healthy on port ${PORT}! No 502 Bad Gateway."
    exit 0
  fi
  sleep 1
done

echo "❌ [Deploy] Server failed health check on port ${PORT}. Recent PM2 status & logs:"
pm2 status || true
pm2 logs billing-textile --lines 40 --nostream || true
exit 1

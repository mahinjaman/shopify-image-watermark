#!/usr/bin/env bash
# Starts a Cloudflare quick tunnel + `shopify app dev` with the tunnel URL.
# Usage: bash scripts/dev-tunnel.sh
set -euo pipefail
cd "$(dirname "$0")/.."

echo "Stopping old shopify app dev / tunnel (if running)..."
pkill -f "shopify app dev" 2>/dev/null || true
pkill -f "cloudflared tunnel --url http://localhost:443" 2>/dev/null || true
sleep 2

LOG="$(mktemp)"
cloudflared tunnel --url http://localhost:443 >"$LOG" 2>&1 &
TUNNEL_PID=$!
trap 'kill $TUNNEL_PID 2>/dev/null || true; rm -f "$LOG"' EXIT

echo "Waiting for tunnel URL..."
URL=""
for _ in $(seq 1 40); do
  URL="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" | head -1 || true)"
  [ -n "$URL" ] && break
  sleep 1
done

if [ -z "$URL" ]; then
  echo "Could not get tunnel URL. cloudflared output:"
  cat "$LOG"
  exit 1
fi

echo "Tunnel URL: $URL"
sleep 3 # give the new tunnel a moment to become reachable
shopify app dev --tunnel-url "$URL:443"

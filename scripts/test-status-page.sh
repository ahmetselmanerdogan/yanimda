#!/usr/bin/env bash
# Durum sayfası yayın testi (CI "infra" işi; Docker gerekir): GERÇEK infra/caddy/Caddyfile, arkasında her isteğe 200 dönen
# sahte bir "uptime-kuma" ile çalıştırılır. status.<DOMAIN> yalnız durum sayfasını ve push ucunu geçirmeli; yönetim
# arayüzü, ilk kurulum, metrikler ve Socket.IO dışarıdan 404 olmalı (README "Durum sayfası").
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
image=$(sed -nE 's/^FROM (caddy:[^ ]+-alpine)$/\1/p' "$ROOT/infra/caddy/Dockerfile")
net="status-page-test-$$"
trap 'docker rm -f "$net-caddy" "$net-kuma" >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true' EXIT
docker network create "$net" >/dev/null
docker run -d --name "$net-kuma" --network "$net" --network-alias uptime-kuma "$image" \
  caddy respond --listen :3001 --status 200 kuma >/dev/null
# DOMAIN=localhost → Caddy sertifikayı kendi yerel CA'sından üretir (ağa çıkmaz)
docker run -d --name "$net-caddy" --network "$net" -e DOMAIN=localhost -e ACME_EMAIL=ci@example.test \
  -v "$ROOT/infra/caddy/Caddyfile":/etc/caddy/Caddyfile:ro -p 127.0.0.1::443 "$image" >/dev/null
port=$(docker port "$net-caddy" 443/tcp | sed -n '1s/.*://p')

code() { # yöntem yol
  curl -sk -m 10 -o /dev/null -w '%{http_code}' -X "$1" --path-as-is \
    --resolve "status.localhost:$port:127.0.0.1" "https://status.localhost:$port$2" || true
}
for _ in $(seq 1 30); do
  [ "$(code GET /status/x)" = 200 ] && break
  sleep 1
done

failures=0
expect() { # beklenen yöntem yol
  got=$(code "$2" "$3")
  [ "$got" = "$1" ] && return
  echo "BAŞARISIZ: $2 $3 → $got (beklenen $1)"
  failures=$((failures + 1))
}
for p in / /status/yanimda /api/status-page/yanimda /api/status-page/heartbeat/yanimda /api/entry-page \
  '/api/push/token?status=up' /assets/index.js /upload/logo1.png /icon.svg /favicon.ico /manifest.json; do
  expect 200 GET "$p"
done
for p in /dashboard /setup /setup-database /setup-database-info /settings/security /metrics /api/badge/1/status \
  '/socket.io/?EIO=4&transport=polling' '//socket.io/?EIO=4&transport=polling' '/SOCKET.IO/?EIO=4' \
  '/status/../socket.io/?EIO=4' '/status/%2e%2e/socket.io/?EIO=4' '/assets/../dashboard'; do
  expect 404 GET "$p"
done
expect 404 POST /status/yanimda
expect 404 POST /api/push/token

[ "$failures" -eq 0 ] || exit 1
echo "durum sayfası: açık ve kapalı yollar beklendiği gibi"

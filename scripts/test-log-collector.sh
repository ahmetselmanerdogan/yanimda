#!/usr/bin/env bash
# Log toplama testi (CI "altyapı" işi; Docker gerekir): GERÇEK izleme compose'undaki Alloy + Loki, örnek kaplarla.
# yanimda ve yanimda-monitoring kaplarının her satırı bir kez gelmeli, başka projenin satırı gelmemeli; TLS hata sayacı
# doğru saymalı; Alloy kabı yenilenince satırlar yeniden okunmamalı ve arada yazılanlar kaybolmamalı.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="log-test-$$"
tmp=$(mktemp -d)
# Compose dosyasının zorunlu değişkenleri (bu iki servis kullanmaz)
export DOMAIN=ci.example.test GRAFANA_ADMIN_PASSWORD=ci PG_EXPORTER_DSN=ci REDIS_EXPORTER_ADDR=ci
cat >"$tmp/test.yml" <<YML
services:
  # Depo bellekte: Loki, diski %90 dolu makinede yazmayı kendisi durdurur; test buna takılmasın
  loki:
    ports: ['127.0.0.1::3100']
    healthcheck: { interval: 2s, start_period: 60s }
    tmpfs: ['/loki:mode=1777']
    volumes: !override ['$ROOT/infra/monitoring/loki-config.yml:/etc/loki/loki-config.yml:ro']
  alloy: { ports: ['127.0.0.1::12345'], healthcheck: { interval: 2s, start_period: 60s } }
networks:
  default: !override { name: $T }
YML
dc() { docker compose -p "$T" -f "$ROOT/infra/monitoring/docker-compose.monitoring.yml" -f "$tmp/test.yml" "$@"; }
cleanup() {
  docker rm -f "$T-api" "$T-izleme" "$T-yabanci" >/dev/null 2>&1 || true
  dc down -v >/dev/null 2>&1 || true
  docker network rm "$T-2" >/dev/null 2>&1 || true
  rm -r "$tmp"
}
trap cleanup EXIT

dc up -d --wait --wait-timeout 90 loki alloy >/dev/null 2>&1 || { dc logs alloy loki | tail -30; dc ps; exit 1; }
loki="http://$(dc port loki 3100)"

# 200 satır + stderr'de 4 TLS hatası + "ara"; /devam görünce 50 satır daha. "ara" 2 sn sonra: Alloy konumu saniye
# hassasiyetinde tutar, son saniyenin satırlarını yeniden okur (Loki aynı satırı tekilleştirir, sayaç tekilleştirmez)
# shellcheck disable=SC2016 # kap içinde açılır
gen='say() { while [ "$1" -le "$2" ]; do
  echo "[Nest] 1  - 01/01/2027, 10:00:00 AM     LOG [Olay] satır $1"
  [ $(($1 % 50)) -ne 0 ] || echo "[Nest] 1  - 01/01/2027, 10:00:00 AM   ERROR [Db] Error(SELF_SIGNED_CERT_IN_CHAIN) $1" >&2
  set -- $(($1 + 1)) "$2"; done; }
say 1 200; sleep 2; echo ara; until [ -e /devam ]; do sleep 0.2; done; say 201 249; echo bitti; sleep 600'
start() { # ad proje servis
  docker run -d --name "$T-$1" --network "$T" --expose 3000 --expose 9464 --label com.docker.compose.project="$2" \
    --label com.docker.compose.service="$3" alpine:3.20 sh -c "$gen" >/dev/null
}
start api yanimda api
start izleme yanimda-monitoring grafana
start yabanci baska-proje gizli
# İki ağ × iki port: keşif aynı kabı dört hedef olarak verir; satırlar yine bir kez okunmalı
docker network create "$T-2" >/dev/null
docker network connect "$T-2" "$T-api"

failures=0
check() { # açıklama beklenen gelen
  [ "$2" = "$3" ] && return
  echo "BAŞARISIZ: $1 → '$3' (beklenen '$2')"
  failures=$((failures + 1))
}
count() { # LogQL seçici (yalnız bu testin kapları)
  curl -sf -m 10 "$loki/loki/api/v1/query" --data-urlencode "query=sum(count_over_time($1[1h]))" |
    sed -nE 's/.*"value":\[[0-9.]+,"([0-9]+)"\].*/\1/p'
}
wait_count() { # açıklama seçici beklenen
  for _ in $(seq 1 45); do
    [ "$(count "$2")" = "$3" ] && return
    sleep 1
  done
  echo "BAŞARISIZ: $1 45 sn'de '$(count "$2")' (beklenen '$3')"
  dc logs alloy loki | tail -20
  exit 1
}
metric() { # regex → toplam
  curl -sf -m 10 "http://$(dc port alloy 12345)/metrics" | awk -v re="$1" '$0 ~ re { s += $NF } END { print s + 0 }'
}
api="{project=\"yanimda\", service=\"api\", container=\"$T-api\"}"
mon="{project=\"yanimda-monitoring\", service=\"grafana\", container=\"$T-izleme\"}"

wait_count "api satırları" "$api" 205
wait_count "izleme satırları" "$mon" 205
check "seviye etiketi" 4 "$(count "${api%\}}, level=\"ERROR\"}")"
check "TLS hata sayacı (api)" 4 "$(metric "^yanimda_log_backend_tls_errors_total.*$T-api")"
check "yabancı proje" "" "$(count "{container=\"$T-yabanci\"}")"

# Alloy kabı yenilenir (sürüm yükseltmesi gibi); yokken yazılanlar konum kaydından tamamlanır, eskiler yeniden okunmaz
dc rm -sf alloy >/dev/null 2>&1
docker exec "$T-api" touch /devam
sleep 2
dc up -d --wait --wait-timeout 60 alloy >/dev/null 2>&1 || { dc logs alloy | tail -30; exit 1; }
wait_count "yenileme sonrası api satırları" "$api" 255
check "yenileme sonrası TLS sayacı artmaz" 0 "$(metric "^yanimda_log_backend_tls_errors_total.*$T-")"

[ "$failures" -eq 0 ] || { dc logs alloy | tail -20; exit 1; }
echo "log toplama: satırlar eksiksiz ve bir kez, yabancı proje yok, TLS sayacı doğru"

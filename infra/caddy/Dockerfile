# T-083 dış ters vekil imajı (docker-compose.prod.yml "caddy"; `up -d --build` VPS'te kurar). Konsol imajıyla
# (infra/console/Dockerfile) AYNI Caddy sürümü ve aynı yöntem: resmi 2.11.9 ikilisindeki golang.org/x/net
# (CVE-2026-78661 ve CVE-2026-97044, HIGH, düzeltme 0.64.0) ve klauspost/compress (CVE-2026-116591, HIGH, düzeltme
# 1.20.2) nedeniyle ikili xcaddy ile güncel bağımlılıklarla yeniden derlenir. Caddy yeni sürüm çıkarınca --replace'ler
# kaldırılır (Dependabot docker güncellemesi, /infra/caddy). Haftalık Trivy: .github/workflows/image-scan.yml.
FROM caddy:2.11.9-builder-alpine AS build
RUN xcaddy build v2.11.9 --output /usr/bin/caddy \
      --replace golang.org/x/net=golang.org/x/net@v0.64.0 \
      --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.5

FROM caddy:2.11.9-alpine
# Güvenlik (Trivy): taban imaj yeniden yayımlanana kadar işletim sistemi paketlerini yamala (openssl, busybox).
RUN apk upgrade --no-cache
COPY --from=build /usr/bin/caddy /usr/bin/caddy
# Resmi imajdaki gibi (libcap tabanda kurulu): kopyalama dosya yetkisini düşürür, yeniden verilir.
RUN setcap cap_net_bind_service=+ep /usr/bin/caddy && caddy version

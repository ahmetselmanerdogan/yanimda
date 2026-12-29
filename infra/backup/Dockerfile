# T-083 yedek kabı: pg_dump 16 (sunucu sürümü ≥ istemci olmamalı; RDS PG 16 ile aynı ana sürüm) + aws CLI.
# restore-drill.sh da kopyalanır: haftalık tatbikat dökümü bu kapla indirir (DRILL_FETCH_DIR; aws CLI burada).
FROM postgres:16.16-alpine3.25
# Trivy: Alpine paketlerini yamala; gosu'yu kaldır (kap doğrudan "postgres" kullanıcısıyla çalışır, giriş betiği onu
# yalnız root'ken çağırır; açıkların çoğu gosu'nun eski Go derlemesindeydi).
RUN apk upgrade --no-cache \
 && apk add --no-cache aws-cli bash curl coreutils \
 && rm -f /usr/local/bin/gosu
COPY pg-backup.sh restore-drill.sh schedule.sh /opt/backup/
RUN chmod 0755 /opt/backup/*.sh
USER postgres
WORKDIR /tmp
CMD ["/opt/backup/schedule.sh"]

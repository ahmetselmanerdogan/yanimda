# Üçüncü taraf imaj güncellemeleri

T-083. Tarih: 2026-12-29. Haftalık tarama (`.github/workflows/image-scan.yml`, Trivy 0.56.2, düzeltmesi olan
HIGH/CRITICAL) 2026-11-23'ten beri her hafta kalıyordu; bu belge o birikimin nasıl kapatıldığını, neyin neden açık
kaldığını ve sıradaki kararları anlatır. Kural `sdlc.md` "Bağımlılık" satırındadır: ana sürüm atlanmaz, planlı yükseltilir.

## Sonuç

"Önce" sütunu 2026-12-28 koşusudur (52317301252); "sonra" yeni sürümün aynı Trivy sürümüyle taramasıdır (HIGH + CRITICAL
toplamı; amd64, yalnız yedek ve TimescaleDB imajları yerelde arm64).

| İmaj | Eski → yeni | Önce | Sonra | Durum |
| --- | --- | --- | --- | --- |
| `yanimda-backup` (taban `postgres`) | 16.4-alpine3.20 → 16.16-alpine3.25 | 95 | 0 | geçiyor |
| `redis` | 7.4-alpine → 7.4-bookworm | 13 | 0 | geçiyor |
| `oliver006/redis_exporter` | v1.66.0 → v1.100.0 | 32 | 0 | geçiyor |
| `quay.io/keycloak/keycloak` | 26.0 → 26.8.4 | 126 | 0 | geçiyor |
| `timescale/timescaledb` | 2.17.2-pg16 → 2.32.3-pg16 | 710 | 52 | yayın bekliyor (A) |
| `prom/alertmanager` | v0.27.0 → v0.35.1 | 118 | 14 | yayın bekliyor (A) |
| `prom/pushgateway` | v1.10.0 → v1.11.5 | 58 | 8 | yayın bekliyor (A) |
| `prom/node-exporter` | v1.8.2 → v1.13.1 | 56 | 6 | yayın bekliyor (A) |
| `prom/blackbox-exporter` | v0.25.0 → v0.30.0 | 60 | 6 | yayın bekliyor (A) |
| `quay.io/prometheuscommunity/postgres-exporter` | v0.16.0 → v0.21.1 | 56 | 6 | yayın bekliyor (A) |
| `grafana/loki` | 3.2.1 → 3.7.11 | 68 | 5 | yayın bekliyor (A) |
| `node` | 26-alpine (değişmedi) | 25 | 25 | karar (B) |
| `prom/prometheus` | v2.55.1 (değişmedi) | 125 | – | karar (C) |
| `grafana/grafana` | 11.3.0 (değişmedi) | 167 | – | karar (C) |
| `louislam/uptime-kuma` | 1.23.15 → 2.5.13-slim-rootless (2026-12-30) | 221 | 158 | yayın bekliyor (F) |
| `grafana/promtail` → `grafana/alloy` | 3.2.1 → v1.23.0 (2027-01-01) | 125 | 3 | yayın bekliyor (D) |
| `bitnamilegacy/minio` | 2024.10.13 (değişmedi) | 361 | – | karar (E) |

## Açık kalanlar

**A. Resmî yayın bekleyenler.** Hepsi kendi projesinin en yeni kararlı sürümünde. Kalan bulgular Go 1.27.5 / 1.26.12
standart kitaplık yamasıdır (2026-12-10'da duyuruldu: CVE-2026-97044, 97048, 97049, 97050, 97053) ve bazı imajlarda
`golang.org/x/net`; bu imajlar yamadan önce derlenmiş, düzeltilmiş sürüm henüz yayımlanmadı. İzleme imajlarının
hiçbirinde CRITICAL yok ve hiçbiri genel ağa açık değil (Alertmanager yalnız 127.0.0.1, diğerleri compose ağı). Öneri:
kendi imajımızı derlemeyip sonraki sürümü beklemek, Dependabot PR'ı gelince birleştirmek. 2027-01-31'e kadar çıkmazsa
`infra/caddy/Dockerfile` yöntemiyle (yamalı Go ile yeniden derleme) yeniden değerlendirilir.

**TimescaleDB** (yine A): kalan 52 bulgunun 30'u (1 CRITICAL) `gosu`'nun eski Go derlemesinde, 12'si Alpine paketlerinde,
10'u yardımcı araçlarda (`timescaledb-tune`, `-parallel-copy`); `gosu` yalnız kap açılırken kullanıcı değiştirir, ağ
dinlemez. Bu imaj üretimde yoktur (yönetilen RDS); RDS eklentiyi desteklemezse imaj yedek kabındaki gibi yamalanmalıdır.

**B. `node:26-alpine`** (sentetik sonda; compose ve Helm). 25 bulgunun 22'si imajla gelen npm'in `tar` paketinde, 3'ü
busybox'ta. Sonda npm çalıştırmaz. API ve konsol imajları aynı tabandan kurulur ama npm silinip Alpine yamalandığı için
geçiyor. Öneri: sondayı, taranmış ve imzalı API imajıyla çalıştırmak (Node ve `sh` içinde var, ek imaj gerekmez).

**C. Ana sürüm yükseltmesi isteyenler.** Bu serilerde düzeltilmiş sürüm çıkmıyor.

| İmaj | Durum | Öneri | Dikkat |
| --- | --- | --- | --- |
| Prometheus 2.55.1 | 2.x'in son minör sürümü | 3.13.x (uzun destek, 2027-07-31'e kadar) | v3 verisini yalnız 2.55+ okur; 2.55.1'den geçiş ve geri dönüş açık. PromQL ve scrape protokolü değişiklikleri için `alerts.yml` denenmeli |
| Grafana 11.3.0 | 11.6'nın desteği 2026-06-25'te bitti; son sürümü 11.6.16'da 3'ü CRITICAL 115 bulgu var | 13.x | Panel (`konsol.json`) ve veri kaynağı provizyonu denenmeli; `grafana_data` önce yedeklenir |

Henüz canlı veri olmadığı için ikisinin de en ucuz zamanı ilk aboneden öncedir.

**D. Promtail → Grafana Alloy v1.23.0** (2027-01-01). Promtail'in ömrü 2026-03-02'de dolmuştu. Alloy'da kalan 3 HIGH
bulgunun ikisi Ubuntu'nun `login`/`passwd` paketinde (kapta oturum açılmaz), biri `golang.org/x/net`'te; ikisi de sonraki
imajla kapanır, Dependabot PR'ı gelince birleştirilir. Geçişte bulunan ve düzeltilen kusurlar:

- **Promtail hiçbir kabı toplamıyordu.** Docker aynı anahtarlı iki etiket süzgecini VE ile birleştirir; yapılandırma iki
  proje adını birden istiyordu. Loki boş, `BackendTlsErrors` kördü. Artık proje seçimi Alloy'da, `scripts/test-log-collector.sh`
  bunu CI'da denetler, `LogCollectionStalled` canlıda uyarır.
- Loki 8 dakikadan uzun kapalı kalırsa satırlar atılırdı; artık okuma bekler (hızlandırılmış denemede 400 satırın 400'ü
  geldi, eski sınırla 262'si).
- Okuma konumu kabın içindeydi; her yenilemede günlük baştan okunur, TLS sayacı eski hataları yeniden sayardı. Artık
  `alloy_data` biriminde.
- Tek bir TLS hatası uyarıyı tetiklemiyordu (`increase()` yeni doğan seriyi görmez); `alerts.test.yml`.

Geçiş: `up -d --remove-orphans` eski `promtail` kabını kaldırır; taşınacak veri yok. Geri alma önerilmez.

**E. MinIO.** `minio/minio` deposu arşivlendi, `bitnamilegacy` güncellenmeyen bir arşiv. Yalnız geliştirme, CI ve
staging'de çalışır; `validate.yaml` üretimde kümeye MinIO kurulmasını reddeder. Dependabot'un önerdiği 2024.12.18 ve
2025.x etiketleri de aynı arşivdendir, sorunu çözmez. Öneri: staging'i de yönetilen kovaya (OBS) almak ve
`minio.enabled=false` yapmak; geliştirme/CI için bakımı süren, `COMPLIANCE` nesne kilidini destekleyen bir S3 sunucusu
ayrı görevde denenmeli (kayıtlar bu kilitle yazılır, desteklemeyen sunucu testleri bozar).

**F. Uptime Kuma 2.5.13** en yeni kararlı sürümdür (3.0 beta). Yükseltme taramayı **geçirmez**: 158 bulgu, 9 CRITICAL
(1.23.15: 221; 1.23.17: 209, 14 CRITICAL). Dağılım: uygulama bağımlılıkları 62 (6 CRITICAL), çalıştırılmayan npm 36
(1), yalnız kap içinde çalışan sağlık denetimi ikilisi 35 (2), Debian paketleri 25. Bu yüzden asıl önlem maruziyettir:

- `status.<domain>` yalnız durum sayfasını ve push ucunu yayınlar. engine.io'nun giriş istemeyen iki DoS açığı
  (CVE-2026-137200, CVE-2026-144306) Socket.IO dışarıya kapalı olduğu için genel ağdan erişilemez; yönetici oturumu
  isteyen yollar (2026'daki RCE düzeltmeleri, JSONata ve MongoDB izleyicileri) da yalnız SSH tünelindedir.
- `slim`: gömülü Chromium ve MariaDB yok. `rootless`, `cap_drop: ALL`, `no-new-privileges`.
- `UPTIME_KUMA_DB_TYPE=sqlite`: verilmezse 2.x boş kurulumda "veritabanı seç" ekranında bekler.

Kalan bulgular sonraki 2.5.x sürümleriyle kapanır (ayda birkaç kez çıkıyor); Dependabot PR'ı gelince birleştirilir.
Geçiş, yedek ve geri alma: `infra/README.md` "Durum sayfası".

## Sürüm değişikliğinin gerektirdiği ayarlar

- **Loki ≥ 3.6**: imajda kabuk ve `wget` yok. Compose sağlık denetimi `loki -health` oldu.
- **postgres_exporter**: `PG_EXPORTER_EXTEND_QUERY_PATH` 0.22'de kalkıyor, `--extend.query-path` bayrağına geçildi. Özel
  sorgu dosyasının kendisi de "deprecated"; kalkarsa `yanimda_*` metrikleri için `sql_exporter` benzeri bir araç gerekir.
- **Redis**: yalnız taban değişti (Alpine → Debian), Redis 7.4.12 aynı. Alpine ile yazılmış AOF/RDB Debian'da okunur.
- **Yedek imajı**: Alpine paketleri yamalanır, `gosu` silinir (kap doğrudan `postgres` kullanıcısıyla çalışır).

## Keycloak 26.0 → 26.8.4

Yerelde denendi: geliştirme kipi; üretim kipi (`start`, PostgreSQL 16, `sslRequired=all`); Helm'deki gibi salt okunur kök.
İki realm içe aktarıldı, `sync-realms.mjs` üç kipte de çalıştı, tema ve parola gücü göstergesinin seçicileri yerinde,
kara liste reddediyor, operatör parola + OTP ile konsola dönüyor, `refreshTokenMaxReuse=1` aynı davranıyor.

- **Yükseltme**: 26.0 veritabanı ilk açılışta kendiliğinden taşınır (boş sayılır veritabanında 42 sn). Yükseltmeden önce
  açılmış çevrimdışı oturum (mobil aile uygulaması) çalışmaya devam eder. Taşıma sırasında istekler 503 alır; trafiği
  `/health/ready` açar.
- **Geri alma**: Keycloak taşınmış veritabanında eski sürümü desteklemez. Yükseltmeden hemen önce `keycloak`
  veritabanının dökümünü alın; geri dönüş = Keycloak'ı durdur, dökümü geri yükle, `KEYCLOAK_IMAGE`'ı eski sürüme çevir.
  ```sh
  pg_dump --format=custom --file keycloak-oncesi.dump "$KC_DATABASE_URL"
  # geri alma: boş "keycloak" veritabanına
  pg_restore --no-owner --exit-on-error --dbname "$KC_DATABASE_URL" keycloak-oncesi.dump
  ```
- **Davranış farkı** (denendi): çevrimdışı token'ın `refresh_expires_in` değeri artık 0 değil 15552000 (180 gün); sunucudaki süre
  aynı. Geçiş notlarına göre başarısız girişler artık veritabanında tutulur, kilit yeniden başlatmada silinmez.
- **Takip**: `Full scope allowed` istemci anahtarı kalkacak; 26.8 bu istemciler için token başına WARN yazar.

## TimescaleDB 2.17.2 → 2.32.3

Adımlar ve geri alma: `infra/README.md` "TimescaleDB yükseltme ve geri alma". Özet: imaj değişikliği tek başına geri
alınabilir; `ALTER EXTENSION` sonrası geri dönüş yalnız dökümdendir. Eski dökümler yeni imaja yüklenmez.

## Yeniden birikmesin

Bu yükseltmelerin çoğu için Dependabot 2026-11-17/18'den beri PR açıktı ama birleştirilmedi; haftalık tarama zorunlu
kontrol olmadığı için kırmızı kaldığı görülmedi. Pazartesi taraması kaldığında o haftanın Dependabot imaj PR'ları aynı
gün ele alınmalı; Keycloak ve TimescaleDB PR'ları bu belgedeki adımlarla birleştirilir.

Kaynaklar: [Promtail ömrü](https://grafana.com/docs/loki/latest/send-data/promtail/),
[Promtail'den Alloy'a geçiş](https://grafana.com/docs/alloy/latest/set-up/migrate/from-promtail/),
[Grafana destek takvimi](https://grafana.com/docs/grafana/latest/upgrade-guide/when-to-upgrade/),
[Prometheus 3 geçişi](https://prometheus.io/docs/prometheus/latest/migration/),
[Uptime Kuma 2 geçişi](https://github.com/louislam/uptime-kuma/wiki/Migration-From-v1-To-v2),
[Bitnami arşivi](https://github.com/bitnami/charts/issues/35164),
[Keycloak yükseltme](https://www.keycloak.org/docs/latest/upgrading/).

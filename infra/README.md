# infra — staging / üretim altyapısı (T-083)

Basit ama sağlam: **1 VPS + yönetilen Postgres/Redis + S3 uyumlu kova**, tek compose ile uygulama, tek compose ile
izleme. Faz 3'te aynı bileşenler Helm chart'ı ile Kubernetes'e taşınır. Bu dizindeki hiçbir şey gerçek bir bulut
hesabında **çalıştırılmadı**; yalnız statik doğrulama yapıldı (aşağıda "Doğrulama").

```
                 Internet ── DNS (api|console|auth|aile|status).<domain>
                                   │ 80/443 (tcp+udp)
 ┌──────────────── VPS 4 vCPU / 8 GB (ECS, tr-west-1) ─────────────────────────────────────────┐
 │ caddy (ACME TLS) ─┬─ api ×2 (outbox yedeği) ─────┐        izleme (ayrı compose, aynı ağ):  │
 │                   ├─ console (statik)            │        prometheus · alertmanager ·      │
 │                   ├─ family-web (profil, kapalı) │        grafana · loki/alloy ·           │
 │                   ├─ keycloak                    │        pushgateway · uptime-kuma ·      │
 │                   └─ uptime-kuma (status.)       │        node/pg/redis/blackbox exporter  │
 │ worker (OUTBOX_WORKER=on, kira) ─────────────────┤                                          │
 │ synthetic (5 dk TEST)     · backup (günlük pg_dump → OBS)                                   │
 └──────────────────────────────────────────────────┼──────────────────────────────────────────┘
          VPC iç ağ                                  │
   RDS PostgreSQL 16 HA (2 AZ, PITR) · DCS Redis HA · OBS: recordings (WORM) + backups (yaşam döngüsü)
```

| Yol                                                       | İçerik                                                                                                                                                                                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terraform/modules/yanimda-env`                           | VPC, güvenlik grupları, ECS + veri diski + EIP, RDS PG (HA, yedek/PITR, hesap, veritabanı, `timescaledb`/`pgcrypto`, yalnız `hostssl`), DCS Redis (TLS + ACL hesapları), OBS kovaları, DNS, KMS anahtarı (disk/RDS/OBS şifreleme), chrony |
| `terraform/envs/staging`                                  | Staging kökü (S3/OBS uzak durum, `terraform.tfvars.example`, `backend.hcl.example`)                                                                                                                                                       |
| `docker-compose.prod.yml`, `caddy/`, `.env.prod*.example` | Uygulama süreçleri, tek seferlik `migrate`, TLS (dış Caddy imajı), sağlık kontrolleri; servis başına ortam dosyası şablonları (ön kontrol: `scripts/prod-preflight.sh`)                                                                   |
| `console/`                                                | Konsol imajı (Vite statik → Caddy, root değil, :8080; `entrypoint.sh` yapılandırma doğrulaması + CSP)                                                                                                                                     |
| `monitoring/`                                             | İzleme compose'u, Prometheus kuralları, Alertmanager, Loki/Alloy, Grafana provizyonu, postgres_exporter iş sorguları                                                                                                                      |
| `backup/`                                                 | `pg-backup.sh`, `restore-drill.sh`, yedek kabı                                                                                                                                                                                            |
| `synthetic/probe.mjs`                                     | Sentetik sonda (bağımlılıksız Node 20)                                                                                                                                                                                                    |
| `helm/yanimda`                                            | Faz 3 chart'ı (API, worker, konsol, aile web, Keycloak, Timescale, Redis, MinIO, CronJob, Ingress, NetworkPolicy, PDB, ServiceMonitor)                                                                                                    |

## Bulut seçimi: Huawei Cloud İstanbul (`tr-west-1`)

KVKK veri yerleşimi için Türkiye bölgesi gerekir. Huawei Cloud İstanbul bölgesi gereken her yönetilen hizmeti (ECS,
RDS for PostgreSQL HA + PITR, DCS Redis, OBS S3 uyumlu + WORM, DNS) tek sağlayıcıda ve resmi Terraform sağlayıcısıyla
sunuyor. Sağlayıcıya özgü kod yalnız `terraform/`'dadır; compose ve Helm sağlayıcıdan bağımsızdır (başka bir TR bölgesi
için yalnız modül yeniden yazılır).

**Apply öncesi doğrulanacaklar** (hesap olmadan doğrulanamadı):

1. **TimescaleDB**: RDS PG 16'da `timescaledb` eklentisinin bu bölgede desteklendiği ve sürümünün (dev: 2.32.3) uyumlu
   olduğu. Değilse `enable_timescaledb=false` + Timescale'i ayrı ECS/EVS üzerinde (`timescale/timescaledb:2.32.3-pg16`,
   WAL-G ile S3'e sürekli arşiv) çalıştırın.
2. **OBS WORM**: `huaweicloud_obs_bucket` (sağlayıcı 1.100) nesne kilidi argümanı sunmuyor. API her kaydı
   `x-amz-object-lock-mode=COMPLIANCE` ile yazar; kovada kilit yoksa yazım başarısız olur. Kayıt kovasını önce S3 API ile
   kilitli oluşturup içe aktarın:
   ```sh
   aws --endpoint-url https://obs.tr-west-1.myhuaweicloud.com s3api create-bucket \
     --bucket yanimda-staging-recordings --object-lock-enabled-for-bucket
   terraform import module.env.huaweicloud_obs_bucket.recordings yanimda-staging-recordings
   aws ... s3api get-object-lock-configuration --bucket yanimda-staging-recordings   # Enabled olmalı
   ```
3. EIP hat tipi (`eip_type`, varsayılan `5_bgp`), ECS/RDS/DCS flavor'larının bölgede bulunması (veri kaynakları
   `plan`'da boş dönerse değişkenleri ayarlayın), Ubuntu 22.04 imaj adı.
4. RDS'te `pg_read_all_data` / `pg_monitor` rollerinin yedek ve izleme kullanıcılarına verilebildiği.
5. T-081: `huaweicloud_rds_pg_hba` (yalnız `hostssl` + SCRAM, alt ağdan) RDS'in kendi yönetim girdilerini bozmuyor;
   DCS flavor'ı `ssl_enable` ve ACL hesaplarını (`huaweicloud_dcs_account`) destekliyor; KMS anahtarı ECS/EVS/RDS/OBS
   tarafından kullanılabiliyor (DEW yetkileri). RDS ve DCS CA sertifikaları konsoldan indirilip `INTERNAL_CA_FILE`'a
   birleştirilir.

## Terraform (çalıştırılmadı)

```sh
cd infra/terraform/envs/staging
cp backend.hcl.example backend.hcl && cp terraform.tfvars.example terraform.tfvars   # ikisi de git dışı
export HW_ACCESS_KEY=… HW_SECRET_KEY=…                 # sağlayıcı
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=…     # OBS durum kovası (S3 backend)
export TF_VAR_db_password=… TF_VAR_db_app_password=… TF_VAR_redis_password=…
terraform init -backend-config=backend.hcl && terraform plan -out tf.plan && terraform apply tf.plan
```

- **PITR / RPO**: RDS otomatik tam yedek (günlük, `db_backup_keep_days`) + sürekli WAL arşivi → saniye hassasiyetinde
  zamana geri dönüş; `archive_timeout=300` en geç 5 dk'da bir WAL kapatır → **RPO ≤ 15 dk** (hedef ≈ 5 dk). HA
  `semisync`: birincil düşerse bekleme farklı AZ'de devralır (RPO ≈ 0).
- **Günlük döküm** (`backup/pg-backup.sh`): sağlayıcıdan bağımsız ikinci kopya; RDS hesabı/bölgesi kaybına karşı ve
  tatbikat girdisi. OBS `backups` kovası: sürümleme + `backup_retention_days` sonra silme.
- Prod: `envs/prod` aynı modülle (`db_backup_keep_days ≥ 14`, `db_ha_replication_mode = "sync"` değerlendirilmeli).

## Uygulama dağıtımı (VPS, compose — çalıştırılmadı)

```sh
# VPS'te (cloud-init Docker'ı kurar). Depo yalnız infra/ ve scripts/ için gerekir; imajlar kayıt deposundan.
scripts/prod-preflight.sh --init      # eksik infra/.env.prod* dosyalarını şablondan 0600 oluşturur (var olana dokunmaz)
#   → değerleri sır yöneticisinden doldurun (aşağıda "Sırlar"); API_IMAGE / CONSOLE_IMAGE digest ile
# Her dağıtımda: ön kontrol geçmeden compose çalışmaz (CHANGE_ME, boş zorunlu, kısa sır, izin, paylaşılan sır eşliği)
scripts/prod-preflight.sh && \
  docker compose --env-file infra/.env.prod -f infra/docker-compose.prod.yml up -d --build
scripts/prod-preflight.sh && \
  docker compose --env-file infra/.env.prod --env-file infra/.env.prod.monitoring \
    -f infra/monitoring/docker-compose.monitoring.yml up -d
# İsteğe bağlı imza doğrulaması (Helm yolunda Kyverno zorlar; compose'da elle — docs/security/sdlc.md D-2):
cosign verify "$API_IMAGE" --certificate-identity-regexp 'https://github.com/ahmetselmanerdogan/yanimda/.github/workflows/release-image.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

- **Sağlık**: kimliksiz `GET /v1/health` (canlılık, bağımlılığa bakmaz) ve `GET /v1/ready` (veritabanı yoksa 503;
  Redis yoksa 200 "degraded"). Kap sağlık kontrolü, Helm yoklamaları ve sentetik izleme `/v1/ready` kullanır. Caddy iki API kopyasını Docker DNS'ten dinamik çözer, yanıt vermeyeni 30 sn dışarıda tutar.
- **Outbox işçisi**: `worker` servisi (`OUTBOX_WORKER=on`) ve sıcak yedek olarak API kopyaları
  (`API_OUTBOX_WORKER`, varsayılan `on`, T-104). `event.outbox_lease` kirası bölüm başına tek etkin işçi seçer; biri
  ölürse öteki ≤ 30 sn'de devralır. `off` yalnız `worker`'ı bırakır: o ölürse SOS kuyruğa düşmez.
  `signal_to_screen_seconds` vb. geçiş metrikleri yalnız kirayı tutan süreçte ölçülür (Prometheus `api` ve `worker`'ı
  kazır).
- **İmajlar**: API ve konsol imajları `release-image.yml`'de **bir kez** kurulur ve etiketsiz digest olarak itilir;
  Trivy o digest'i tarar, geçerse cosign ile anahtarsız imzalanır (SBOM tasdikli) ve ancak sonra etiketlenir.
  `API_IMAGE`/`CONSOLE_IMAGE` digest'e sabitlenir (ön kontrol değilse uyarır). Konsol **tek imaj**: ortam bilgisi
  derlemeye gömülmez, kap ortamından (`CONSOLE_OIDC_AUTHORITY`, `CONSOLE_OIDC_CLIENT_ID`, `CONSOLE_API_BASE`) Caddy
  `/config.json` üretir, konsol açılmadan okur (`apps/console/src/lib/config.ts`). `console/entrypoint.sh` değerleri
  doğrular (boş/geçersiz `CONSOLE_OIDC_AUTHORITY`, tırnak/ters bölü/satır sonu → kap açılmaz) ve CSP kökenlerini aynı
  değerlerden türetir; güvenlik başlıkları (CSP, `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`,
  `Referrer-Policy`, `Permissions-Policy` — mikrofon yalnız aynı köken, softphone) imajdadır, compose ve Helm aynıdır.
  Dış Caddy `caddy/Dockerfile` ile yerelde kurulur (konsolla aynı Caddy sürümü, `golang.org/x/net` ve `klauspost/compress` yamalı).
- **Migration**: tek seferlik `migrate` servisi (`node dist/db/cli.js migrate`, API ile aynı imaj), `api`/`worker`
  ondan sonra açılır (`service_completed_successfully`); api/worker'da `DB_MIGRATE_ON_START=false`. Ayrıntı ve geri
  dönüş: aşağıda "Migration ve geri dönüş".
- **Sürüm kapısı: API ile konsol birlikte (T-105)** — birleştirme ve yayın engeli. API, yakın / komşu / anahtar sahibi
  adımındaki "iyi"yi ancak konsol `withPerson: true` gönderirse teyit sayar. Yayından önce üçü de işaretlenir:
  - [ ] Bu sürümün `CONSOLE_IMAGE`'ı "Kişinin yanında mı?" sorusunu soruyor ve `withPerson` gönderiyor (deneme olayında
        yakın adımı → yanında → iyi → olay durumu "İyi").
  - [ ] API ve konsol aynı dağıtımda çıkıyor; açık konsol sekmeleri yenileniyor (eski sekme alanı göndermez).
  - [ ] API tek başına çıkmak zorundaysa `.env.prod.api`'de `CHAIN_REQUIRE_WITH_PERSON=off`; konsol çıkınca silinir.
- **Sırlar** (en az yetki): her servis yalnız kendi dosyasını görür. `.env.prod` dağıtım değişkenleridir (alan adı,
  imajlar, CIDR, CA yolu; **sır yok**, hiçbir kaba `env_file` değil). `.env.prod.api` → api/worker/migrate;
  `.env.prod.keycloak` → keycloak (DB, yönetici, SMTP, hizmet hesabı istemci sırları); `.env.prod.synthetic` →
  sonda; `.env.prod.backup` → yedek (S3 + yedek DB kullanıcısı); `.env.prod.monitoring` → izleme compose'unun ikinci
  `--env-file`'ı (Grafana parolası ve dışa aktarıcı hesapları; her değer yalnız onu anan kaba). Paylaşılan iki sır
  aynı değeri iki dosyada taşır: `KEYCLOAK_SIGNUP_CLIENT_SECRET` (api) = `YANIMDA_SIGNUP_CLIENT_SECRET` (keycloak),
  `SYNTHETIC_CLIENT_SECRET` (sonda) = `YANIMDA_SYNTHETIC_CLIENT_SECRET` (keycloak); ön kontrol eşliği denetler.
  Dosyalar sır yöneticisinden (Huawei CSMS / Vault) üretilmeli; değerlerde `$` kullanılmaz (compose `env_file`
  değerlerini de çözer).
- **Telefoni webhook adresi**: `CPAAS_WEBHOOK_BASE` (Helm'de boşsa `https://api.<domain>`) telefoni açıkken zorunludur;
  boşsa API üretimde açılmaz. SMS teslimi, sesli bildirimin tuş onayı ve "sıradaki yakını ara" zinciri bu adrese gelen
  imzalı çağrılarla çalışır (T-106).
- **Keycloak**: aynı RDS'te `keycloak` veritabanı + kullanıcı. Ayrıntı aşağıda "Keycloak (T-081)". Yönetim konsolu
  Caddy'de `KC_ADMIN_ALLOW_CIDRS` dışına 403.
- **İç TLS** (T-081): `INTERNAL_CA_FILE` (RDS + DCS sunucu CA'ları, PEM) tüm Postgres/Redis istemcilerine bağlanır;
  `DATABASE_URL`/`KC_DB_URL`/`BACKUP_DATABASE_URL`/`PG_EXPORTER_DSN` `sslmode=verify-full`, `REDIS_URL` `rediss://` +
  DCS ACL hesabı. API kaplarında ayrıca `PGSSLMODE=verify-full` (URL'de sslmode unutulsa da TLS).

## Migration ve geri dönüş

Şema değişikliği **uygulama kopyalarından ayrı**, tek seferlik bir adımda ve uygulamayla aynı imajla çalışır:
compose'da `migrate` servisi, Helm'de `templates/migrate-job.yaml` (pre-install/pre-upgrade kancası; Argo CD'de Sync
kancası, dalga -1 — ExternalSecret'lar dalga -2). Başarısız migration yeni sürümü durdurur; eski kopyalar çalışmayı
sürdürür. API pod'larında `DB_MIGRATE_ON_START=false` (staging/production değerleri; production'da Job zorunlu,
`validate.yaml`).

**Genişlet / daralt kuralı** (geri dönüşü mümkün kılan tek şey): her sürümün migration'ı **bir önceki uygulama
sürümüyle de çalışmalıdır**.

1. Genişlet (sürüm N): yalnız ekle — yeni tablo/sütun (NULL'a izinli veya varsayılanlı), yeni dizin (`CONCURRENTLY`
   değil: migration'lar işlem içinde), yeni enum değeri. Eski kod yeni şemayla çalışır.
2. Geçiş (N, N+1): kod iki şekli de okur/yazar; gerekiyorsa veri taşıma ayrı, yeniden çalıştırılabilir bir adım.
3. Daralt (en erken N+2, N'in geri alınma ihtimali kalmayınca): eski sütun/tablo silme, `NOT NULL`, yeniden adlandırma.

Aynı sürümde "ekle + sil" veya yeniden adlandırma yapılmaz. PR incelemesinde migration'ın önceki sürümle uyumu sorulur.

**Uygulama geri dönüşü** (migration'a dokunmadan, önce bu): önceki **digest**'e dön.

```sh
# compose: .env.prod'da API_IMAGE / CONSOLE_IMAGE'ı önceki digest'e çevir (release-image.yml özeti / GHCR)
scripts/prod-preflight.sh && docker compose --env-file infra/.env.prod -f infra/docker-compose.prod.yml up -d
#   migrate yine çalışır: eski imajın bilmediği migration'lar zaten uygulanmış → "uygulandı: (yok)"; eski kod
#   genişletilmiş şemayla çalışır (kural 1).
# Helm: önceki sürüme dön (migration kancası pre-install/pre-upgrade'dir, rollback'te koşmaz; gerekmez de) veya
# digest'i açıkça ver (upgrade → kanca koşar, no-op)
helm history yanimda -n yanimda-staging
helm rollback yanimda <REVISION> -n yanimda-staging
helm upgrade yanimda infra/helm/yanimda -n yanimda-staging -f infra/helm/yanimda/values-staging.yaml \
  --set api.image.digest=sha256:<önceki> --set console.image.digest=sha256:<önceki>
# Argo CD: git'te değerleri önceki digest'e çeviren commit (selfHeal elle rollback'i geri alır)
```

**Şema geri alma** son çaredir. Her migration'ın `down.sql`'i vardır (`apps/api/drizzle/migrations/*/down.sql`,
`pnpm --filter @yanimda/api db:rollback [adım]` / imajda `node dist/db/cli.js rollback <adım>`), ama `down.sql`
genişletmede eklenen sütunu/tabloyu **siler** (o aradaki veri kaybolur) ve kanca/Job bunu ASLA otomatik çalıştırmaz.
Yalnız: (a) uygulama önceki digest'e alınmış, (b) yeni şemaya yazılmış veri gözden geçirilmiş ve yedeklenmiş
(`pg_dump` veya RDS anlık görüntüsü), (c) bakım penceresi açılmışsa elle çalıştırılır. Veri bozan bir migration'da
tercih edilen yol ileri düzeltme (yeni migration) veya RDS PITR ile zamana dönüştür (RPO ≤ 15 dk; aşağıda "Yedek").

**0041 (T-103) öncesi sayım**: bu migration hiç sinyal göndermemiş, son 7 günde eşleşmiş ve koruması etkin kişilere
"kapsama yok" satırı açar; Galaxy Watch'ı olan kişilerin kapsaması aile onayına kadar TAM'dan TEMEL'e iner ve sahibine
F-FALL-CONFIRM gider. Dağıtımdan önce say (salt okur; yalnız sayı döner) ve sonucu vardiya amirine bildir: `yeni`
kişiler için uyanık 20. dakikada otomatik arama, 45. dakikada aile bildirimi, 60. dakikada operatör olayı başlar.
`yeni` bir vardiyanın kaldırabileceğinden büyükse dağıtımı böl ya da ertele.

```sql
WITH d AS (
  SELECT d.protected_person_id AS pp, max(d.enrolled_at) AS son,
         bool_or(d.kind = 'WEAROS_WATCH' AND d.model ~* '^sm-[rl][0-9]|galaxy|samsung') AS galaxy,
         EXISTS (SELECT 1 FROM event.coverage_state c WHERE c.protected_person_id = d.protected_person_id::text) AS satir
  FROM device.device d
  WHERE d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL AND d.retired_at IS NULL GROUP BY d.protected_person_id)
SELECT count(*) FILTER (WHERE NOT satir AND son > now() - interval '7 days') AS yeni, -- üst sınır: aboneliği bitenler düşer
       count(*) FILTER (WHERE NOT satir AND son <= now() - interval '7 days') AS eski_dokunulmaz,
       count(*) FILTER (WHERE galaxy) AS galaxy_onayi
FROM d;
```

**0048 ve 0050 (T-113)**: yalnız sütun ve dizin ekler, önceki sürümle birlikte çalışır. 0048 ödeme tablolarına
toparlama alanlarını, 0050
`event.event`'e alarm sayacını ekler ve yalnız açık alarm olaylarının satırını günceller. 0047 ve 0049 numaralı dosya
yoktur; `migrate` çıktısında görünmemeleri hata değildir. 0051, kapanmış olaylar üzerinde kısmi bir dizin ekler (kaybolan
takip aramasını telafi eden tarama için).

**`DISPATCH_SWEEP_MS`** (isteğe bağlı, varsayılan 60000): 112'si aranmış ama takip süreci açılamamış olayları toparlayan
tarama.

**API'nin açılmadığı ayarlar**: `NODE_ENV` `development` ya da `test` değilse (staging ve tanımsız dahil) aşağıdakilerden
biri API'yi açılışta durdurur; yeni sürümü dağıtmadan önce ortam dosyasını denetle.

| Değişken              | API açılmaz                                                                    | Doğrusu                                      |
| --------------------- | ------------------------------------------------------------------------------ | -------------------------------------------- |
| `ADMIN_TOKEN`         | doluysa                                                                        | tanımlama; yönetici uçları yalnız OIDC ADMIN |
| `SIGNUP_TOKEN_SECRET` | yoksa ya da 32 karakterden kısaysa                                             | bütün kopyalarda aynı, en az 32 karakter     |
| `BILLING_SWEEP_MS`    | `0`, sayı değil ya da 1000–3600000 dışındaysa (sayı olmayan değer her ortamda) | `60000`                                      |

Bunlara ek olarak `DEVICE_TOKEN_SECRET` yoksa ve telefoni açıkken `CPAAS_WEBHOOK_BASE` boşsa API açılmaz.

**Geri alma veri siler**: `0040` geri alınırsa olaya bağlı olmayan amir uyarıları, `0046` geri alınırsa hesap sahibine
yazılmış bildirim satırları silinir. Geri almadan önce yedek al. Migration, tablo kilidini 15 saniyede alamazsa geri
sarılır ve dağıtım durur; yoğun olmayan saatte yeniden dene.

Staging'de `PAYMENT_PROVIDER=fake` kullanılıyorsa `FAKE_PAYMENT_SECRET` de zorunludur (depodaki varsayılan kabul edilmez).

**Üretici ortaklara duyuru**: `POST /v1/webhooks/partners/{ortak}` çağrısının her yeniden denemesinde zaman damgası,
nonce ve imza yenilenir, üretici olay kimliği aynı kalır. Aynı imzayla yapılan deneme 5 dakikadan sonra 401 alır ve
içindeki SOS işlenmez (docs/07 S2).

**Helm ilk kurulum**: sırlar sürümün kendi ExternalSecret'larından geliyorsa düz `helm install` anında API Secret'ı
henüz yoktur ve pre-install kancası bekler. İlk kurulumda kanca atlanır ve migration açılışta bir kez çalışır:

```sh
helm install yanimda infra/helm/yanimda -n yanimda-staging -f infra/helm/yanimda/values-staging.yaml \
  --no-hooks --set api.env.DB_MIGRATE_ON_START=true
# sonraki her sürüm: helm upgrade … (kanca Job'u migration'ı koşturur)
```

Argo CD'de buna gerek yoktur (dalga sırası Secret'ı Job'dan önce hazırlar).

## Keycloak (T-081)

- **Realm yer tutucuları**: `realm-*.json` içindeki `${YANIMDA_*:varsayılan}` değerleri Keycloak içe aktarmada ortam
  değişkeninden çözülür. Varsayılanlar geliştirme adresleridir (localhost); prod compose ve Helm bunları
  `https://console.<domain>`, `https://aile.<domain>`, uygulama şeması ve `sslRequired=all` ile verir — üretim
  realm'inde geliştirme adresi kalmaz (`keycloak.test.mjs` denetler; Keycloak 26.8.4'te doğrulandı).
- **Hizmet hesabı sırları**: `yanimda-signup` (API web kaydı) ve `yanimda-synthetic` (sentetik sonda) gizli
  istemcilerinin sırları `${YANIMDA_SIGNUP_CLIENT_SECRET:…}` / `${YANIMDA_SYNTHETIC_CLIENT_SECRET:…}` yer
  tutucularıyla ortamdan gelir (tıklamasız kurulum). Varsayılan `dev-only-*` yalnız geliştirmedir; prod compose
  (`.env.prod.keycloak`, ön kontrol boş/kısa değeri ve API/sonda dosyalarıyla eşleşmeyen değeri reddeder) ve Helm
  (`secretKeyRef`, koşulsuz) her zaman verir — `keycloak.test.mjs` denetler. API ve sonda aynı değeri kendi
  dosyalarındaki `KEYCLOAK_SIGNUP_CLIENT_SECRET` / `SYNTHETIC_CLIENT_SECRET`'tan okur.
- **İçe aktarma yalnız realm yoksa** çalışır (`--import-realm`, var olan realm atlanır). Var olan ortamda consumers
  çevrimdışı oturum süresi, "Parolamı unuttum" (T-107) ve `refreshTokenMaxReuse` (T-114) şöyle uygulanır; önce `--dry-run` farkı gösterir, üretimde
  `--settings-only` zorunludur (istemci içe aktarması geliştirme varsayılanlarını yazardı):
  `KEYCLOAK_URL=… KEYCLOAK_ADMIN_USER=… KEYCLOAK_ADMIN_PASSWORD=… node infra/keycloak/sync-realms.mjs --settings-only`.
  Diğer politika değişiklikleri (kara liste, SSO süreleri, `revokeRefreshToken`) yönetici API'siyle veya
  `kc.sh import --file … --override true` ile (bakım penceresinde) uygulanır.
  Geliştirmede realm dosyasına sonradan eklenen istemci/roller (ör. `family-web`, `yanimda-signup`) eski konteynere
  `KEYCLOAK_URL=… node infra/keycloak/sync-realms.mjs` ile eklenir; var olanlara dokunulmaz.
- **Giriş teması** `themes/yanimda` (keycloak.v2 üstüne): kayıt ve parola güncelleme sayfalarında parola gücü
  göstergesi; metinler `packages/messages/tr.json` "auth" kanalından `node infra/keycloak/generate.mjs` ile üretilir,
  CI `--check` ile kaymayı yakalar. Compose'da dizin, Helm'de ConfigMap olarak bağlanır.
- **Oturum süreleri** ve risk kabulü: `docs/security/altyapi-kanit.md` "Oturum süreleri".

### Kara liste

`password-blacklists/yanimda-blacklist.txt` (~36 bin girdi, ≥ 12 karakter, küçük harf) bu projenin kurallarından
üretilir (lisans sorunu yok): yaygın sözcük + yıl/rakam/simge, klavye yürüyüşleri, rakam dizileri, Türkçe yaygın
sözcükler. Keycloak parolayı küçük harfe çevirip arar. İki realm'de `passwordBlacklist(yanimda-blacklist.txt)`;
dosya `/opt/keycloak/data/password-blacklists/` altına bağlanır (dev/prod compose, Helm, CI). Dosya yoksa realm içe
aktarma başarısız olur.

Gerçek ihlal listesiyle genişletme (önerilir, sürüm hazırlığında bir kez; ağ gerektirir, repoya girmez):

```sh
# Kaynak: SecLists (MIT) — Passwords/Common-Credentials/10-million-password-list-top-1000000.txt, sabit commit.
# Alternatif: NCSC "PwnedPasswordsTop100k" (HIBP, CC BY 4.0). İndirilen dosyanın sha256'sı sürüm notuna yazılır.
curl -fsSLo /tmp/breached.txt "https://raw.githubusercontent.com/danielmiessler/SecLists/<commit>/Passwords/Common-Credentials/10-million-password-list-top-1000000.txt"
mkdir -p /srv/yanimda/password-blacklists
node infra/keycloak/generate.mjs --breached /tmp/breached.txt --out /srv/yanimda/password-blacklists/yanimda-blacklist.txt
# compose: KC_BLACKLIST_DIR=/srv/yanimda/password-blacklists
# Helm (≤ 1 MiB): kubectl create configmap yanimda-password-blacklist --from-file=/srv/yanimda/password-blacklists/yanimda-blacklist.txt
#                 --set keycloak.passwordBlacklist.existingConfigMap=yanimda-password-blacklist
```

≥ 12 karakter süzgecinden sonra milyonluk listeden kalan girdi sayısı sınırlıdır; ConfigMap 1 MiB sınırını aşarsa
dosya bir PVC/imaj katmanıyla bağlanır.

- `family-web`: `--profile family-web` ile; imaj hazır değil (yer tutucu).

## Sentetik izleme

`synthetic/probe.mjs` (compose'da 5 dk döngü, Helm'de `*/5` CronJob) her turda **gerçek cihaz yolunu** ölçer (T-104):
Keycloak well-known → `/v1/ready` → client-credentials token → sentetik telefonun cihaz token'ıyla
`POST /v1/signals` (`kind: TEST`, olay `isTest`) → `GET /v1/ops/synthetic/{idempotencyKey}` ile kuyruğa giriş → olayın
kendiliğinden kapandığının doğrulanması. Metrikler Pushgateway'e (`synthetic_success`,
`synthetic_signal_to_queue_seconds`, `synthetic_last_run_timestamp`, `synthetic_interval_seconds`,
`synthetic_check_success{check="oidc|api|token|signal|cleanup"}`) ve isteğe bağlı Uptime Kuma push izleyicisine.
Token/sır/kişi verisi log'a yazılmaz. `node probe.mjs --dry` ağsız yapılandırma denetimi.

**Operatör kuyruğu dolmaz:** API `SYNTHETIC_PERSON_IDS` kişilerinin TEST olayını kuyruk görünümünden (REST + WS) ve
otomatik atamadan düşürür, kuyruğa girdikten ~1 sn sonra `system:synthetic` adıyla `TEST` sonucuyla kapatır. Yalnız
`isTest` olaylar: listeye yanlışlıkla gerçek bir kişi yazılsa bile SOS / düşme görünür kalır ve kapatılmaz. Kişi API'nin
listesinde değilse sonda 404 alır ve sinyal **göndermez**.

Uyarılar: `SyntheticFailing` 2 ardışık turda (8 dk), `SyntheticStale` iki tur kaçınca (eşik sondanın bildirdiği
aralıktan: `2 × SYNTHETIC_INTERVAL_SEC + 120 sn`). Aralığı değiştirirseniz
`SyntheticFailing` `for` süresini de "aralık + 3 dk" yapın.

Kurulum (bir kez, ortam başına):

1. Keycloak `consumers` realm'indeki gizli istemci `yanimda-synthetic` realm içe aktarmasıyla gelir
   (`realm-consumers.json`: yalnız _Service accounts_, servis hesabına yalnız `FAMILY`, `aud=yanimda-api` eşleyicisi).
   Sırrı `openssl rand -hex 32` ile üretip sır yöneticisine yazın; compose'da aynı değer `.env.prod.synthetic`
   `SYNTHETIC_CLIENT_SECRET` ve `.env.prod.keycloak` `YANIMDA_SYNTHETIC_CLIENT_SECRET` (ön kontrol eşler; Helm:
   `synthetic.existingSecret`). Realm zaten varsa
   istemci içe aktarılmaz: yönetici API'si `partialImport` (`ifResourceExists: SKIP`) veya bakım penceresinde
   `kc.sh import --override true` ile ekleyin.
2. Bu istemcinin token'ıyla kişiyi oluşturun (servis hesabı OWNER olur):
   `curl -X POST https://api.$DOMAIN/v1/protected-persons -H "authorization: Bearer $T" -H 'content-type: application/json' -d '{"displayName":"SENTETIK 1"}'`
   → dönen `id` `SYNTHETIC_PERSON_IDS`. Kişiye telefon numarası ve yakın **eklemeyin**: hiçbir bildirim gerçek kişiye gitmesin.
3. Sentetik telefonu eşleyin: `POST /v1/protected-persons/{id}/invite` (aynı token) → 6 haneli kod →
   `POST /v1/devices/enroll` (`kind: ANDROID_PHONE`, `deviceId`: `uuidgen | tr A-Z a-z`). `deviceId` →
   `SYNTHETIC_DEVICE_ID`, dönen token → `.env.prod.synthetic` `SYNTHETIC_DEVICE_TOKEN` (Helm: aynı Secret). Token 1 yıl
   geçerlidir; bitişe 30 gün kala `POST /v1/devices/{id}/token` ile yenileyin (süresi dolarsa `SyntheticFailing` yanar).
4. API ve `worker`'ı yeniden başlatın (listeyi açılışta okurlar).

Sınırlar: sonda VPS içinden çalışır (dış erişimi blackbox ve dış deadman izler) ve kuyruğa girişi ölçer, WS ile ekrana
yayını değil (operatör realm'i OTP ister). Sonda uzun süre durursa sentetik telefon da susmuş sayılır ve kişide kapsama
olayı açılabilir; bu olay gizlenmez, operatör kapatır.

## Yedek ve geri yükleme tatbikatı

- `backup` kabı her gün `BACKUP_AT` (UTC) `pg-backup.sh`: `pg_dump -Fc` → `s3://$BACKUP_S3_BUCKET/$PREFIX/YYYY/MM/DD/`
  - `.manifest` (sha256, boyut, döküm öncesi/sonrası satır sayımları). `backup_last_success_timestamp_seconds` →
    Pushgateway (`BackupStale` > 26 saat). Kullanıcı: `CREATE ROLE yanimda_backup LOGIN PASSWORD '…'; GRANT pg_read_all_data TO yanimda_backup;`
- `restore-drill.sh` (VPS'te haftalık, ör. systemd timer `OnCalendar=Sun 04:00`): en yeni dökümü indirir, ağsız geçici
  `timescale/timescaledb:2.32.3-pg16` kabına `timescaledb_pre_restore()`/`post_restore()` ile geri yükler,
  `schema_migrations` + `event.event`/`signal.signal`/`event.transition` sayımlarını manifest aralığıyla karşılaştırır,
  süreyi yazar; **> 3600 sn veya uyuşmazlıkta çıkış 1** ve `restore_drill_*` metrikleri. Betik içindeki beklenmeyen
  her hata (indirme, `docker cp`, `pg_restore -l` …) EXIT tuzağıyla `restore_drill_success 0` iter; betik dışındaki
  hatalar (compose, docker) için systemd birimi `OnFailure=yanimda-restore-drill-failed.service` aynı metriği iter ve
  journald'a `err` yazar (`terraform/modules/yanimda-env/user_data.sh.tftpl`). Pushgateway da düşmüşse
  `RestoreDrillStale` (8 gün) ve `PushgatewayDown` yakalar.
- PITR tatbikatı (RDS'te yeni örneğe zamana geri dönüş) çeyrekte bir elle; RTO hedefi < 1 saat.

## TimescaleDB yükseltme ve geri alma

Yalnız kendi çalıştırdığımız kap için (geliştirme, staging, `enable_timescaledb=false` ise ayrı ECS). Yönetilen RDS'te
eklenti sürümünü sağlayıcı belirler. 2.17.2 → 2.32.3 (PG 16.6 → 16.16) yerelde bu adımlarla denendi: 60 bin sinyal, 7
parça, satır özeti önce ve sonra aynı.

Yeni imaj eski eklenti sürümünün kitaplığını da taşır; bu yüzden imaj ve eklenti **iki ayrı adımda** yükseltilir:

1. Yazan servisleri durdurun (`api`, `worker`), eski imajla döküm alın ve sürümü not edin:
   `psql -XAtc "SELECT extversion FROM pg_extension WHERE extname='timescaledb'"`.
2. İmaj etiketini değiştirip kabı yeniden başlatın. Eklenti hâlâ eski sürümdedir ve çalışır; `signal.signal` sayımını ve
   bir yazmayı denetleyin. **Buraya kadar geri dönüş yalnız eski etikete dönmektir.**
3. Eklentiyi kurulu olduğu her veritabanında güncelleyin; komut oturumdaki ilk komut olmalı (`-X`). İmaj eklentiyi
   `template1` ve `postgres`'e de kurar:
   ```sh
   for d in template1 postgres yanimda; do
     docker compose -f infra/docker-compose.yml exec -T postgres \
       psql -X -v ON_ERROR_STOP=1 -U yanimda -d "$d" -c 'ALTER EXTENSION timescaledb UPDATE'
   done
   ```
   `job history configuration modified` uyarısı beklenir. 2. adımdaki denetimi yineleyin, servisleri açın, yeni döküm alın.

**3. adımdan sonra geri alma**: eski imaj artık açamaz (`could not access file "$libdir/timescaledb-2.32.3"`), eklenti
sürümü düşürülemez. Tek yol 1. adımdaki dökümü **eski imajla açılmış boş** veritabanına yüklemek
(`timescaledb_pre_restore()` → `pg_restore` → `timescaledb_post_restore()`; `restore-drill.sh` ile aynı sıra). Aradaki
yazımlar kaybolur; bu yüzden servisler 3. adımın denetimi bitene kadar kapalı kalır.

**Eski dökümler**: döküm yalnız alındığı eklenti sürümüne yüklenir (2.17.2 dökümü 2.32.3'te
`column "schema_name" … does not exist` ile kalır). Yükseltmeden önceki dökümler için:
`DRILL_IMAGE=timescale/timescaledb:2.17.2-pg16 infra/backup/restore-drill.sh`. Üretimde `DRILL_IMAGE` her zaman RDS'teki
eklenti sürümüne eşitlenir.

## VPS kaybı: ikinci makinede açılış (T-104)

Uygulamanın tamamı tek VPS'tedir; veri (RDS, DCS, OBS) VPS dışındadır. VPS gidince durum kaybolmaz, hizmet durur.
**Hedef: RTO ≤ 30 dk** (karar 5 dk, açılış 15 dk, DNS 5 dk, doğrulama 5 dk), **RPO ≈ 0** (aynı veritabanı). Kesinti
boyunca hizmet yoktur: cihazlar sinyali tamponlar ve bağlanınca gönderir (P-SOS-QUEUED); sistem 112'yi kendisi aramaz.

Önceden hazır tutulacaklar (yoksa RTO tutmaz):

- İkinci ECS (tercihen başka AZ), Docker kurulu, **kapalı** bekler; RDS / DCS güvenlik grupları bu makineye de açık.
- Depo kopyası (`infra/`, `scripts/`), `.env.prod*` dosyaları sır yöneticisinden yazılmış (0600), `INTERNAL_CA_FILE`,
  imajlar önceden çekilmiş (aynı digest).
- DNS kayıtları TTL ≤ 60 sn (bugün Terraform'da 300: geçiş en az 5 dk).
- Caddy veri birimi kopyası (`caddy_data`: sertifika + özel anahtar). Yoksa Let's Encrypt yeni sertifika verir (anahtar
  değişir: SPKI sabitlemesi açıksa uygulamalar bağlanamaz, `docs/security/sertifika-sabitleme.md`).

Adımlar:

1. **Karar** (nöbetçi): dış deadman + `api.$DOMAIN/v1/ready` dışarıdan yok, sağlayıcı konsolunda makine açılmıyor. Eski
   makine geri gelirse diye önce onu **durdurun** (sağlayıcı konsolu).
2. İkinci makinede: `scripts/prod-preflight.sh`, sonra
   `docker compose --env-file infra/.env.prod -f infra/docker-compose.prod.yml up -d --build`. Aynı `DATABASE_URL` ve
   `REDIS_URL`; `migrate` değişiklik bulmaz. Eski işçinin outbox kirası ≤ 30 sn'de düşer, bekleyen sinyaller sırayla
   işlenir. İki makine kısa süre birlikte çalışsa da kira tek etkin işçi seçer.
3. DNS: `api`, `console`, `auth`, `aile`, `status` A kayıtlarını yeni IP'ye çevirin (EIP taşınabiliyorsa EIP'yi yeni
   makineye bağlayın: DNS beklemeden biter).
4. İzleme compose'unu açın; `heartbeat` ping'i ve dış izleyicinin yeşile döndüğünü görün.
5. **Doğrulama**: `curl https://api.$DOMAIN/v1/ready` 200 · operatör konsola girer, `GET /v1/ops/status`
   `operatorsAvailable ≥ 1`, `cpaas: up` · sentetik tur başarılı · kuyrukta bekleyen olayların hepsi üstlenildi ·
   Twilio webhook'ları (`CPAAS_WEBHOOK_BASE`, aynı alan adı) çalışıyor.
6. Kesinti süresince kuyruğa giren her P1'i amir tek tek gözden geçirir. İkinci makine artık birincildir; yenisini hazırlayın.

Tatbikat: staging'de çeyrekte bir, süre ölçülür. **Henüz yapılmadı**; hedef ölçülmüş bir değer değildir.

## TLS anahtarı (Caddy)

`tls_policy` içindeki `reuse_private_keys` yenilemede anahtarı korur (SPKI sabitlemesinin ön koşulu). Anahtar sızıntısı
ya da planlı rotasyonda: `caddy_data` biriminde ilgili alan adının `.crt`, `.key`, `.json` dosyalarını silip Caddy'yi
yeniden başlatın; sabitleme açıksa önce `docs/security/sertifika-sabitleme.md` §5.

## İzleme

`monitoring/alerts.yml` (promtool ile doğrulandı): müsait operatör yok (`NoOperatorAvailable`, 1 dk, critical), telefoni yok (`CpaasDown`, 2 dk, critical), kuyruk gecikmesi (`QueueWaitTooLong` gerçek olay > 20 sn,
`SignalToScreenSlow`, `OperatorClaimSlow`), outbox birikimi (`OutboxBacklog`, `OutboxStalled`, `OutboxDeadLetters`,
`OutboxWorkerDown`; kritik olmayan abone şeridi `OutboxSideStalled`, `OutboxSideDeadLetters`), CPaaS/bildirim hata oranı, disk (%15/%5, 24 saatte dolma), Postgres/Redis/API/Keycloak/Pushgateway/dış uç/TLS, sentetik,
yedek/tatbikat, duran abonelik taraması (`BillingSweepStalled`, warning). critical → PagerDuty + Telegram + e-posta, warning → Telegram + e-posta (`monitoring/alertmanager.yml`;
sırlar `monitoring/secrets/` dosyaları).

- **Ölü adam anahtarı**: `Watchdog` her zaman ateşler; Alertmanager onu yalnız `heartbeat` alıcısına (webhook,
  `secrets/heartbeat_url`) dakikada bir iletir. Alıcı **VPS dışındaki** bir deadman servisidir (ör. Healthchecks.io
  "period 1 dk, grace 1 dk" (T-104), bildirim kanalı PagerDuty + Telegram). Prometheus, Alertmanager, VPS veya ağ düşerse
  ping kesilir ve dış servis sayfalar — yığının kendi kendini izleyememe açığı kapanır. Kurulum:
  `monitoring/secrets/README.md`. K8s'te kube-prometheus-stack kendi `Watchdog`'unu da getirir; aynı yönlendirme.
- **`KeycloakDown`** (critical): `up{job="keycloak"}` (compose: `keycloak:9000`; Helm: ServiceMonitor `management`
  portu) veya iç hazırlık sondası. **`PushgatewayDown`** (warning): sentetik/yedek/tatbikat metriklerinin bayatlaması
  sessiz kalmasın.
- **Blackbox hedefleri depoda**: iç uçlar (`keycloak:9000/health/ready`, `api:3000/v1/ready`,
  `pushgateway:9091/-/healthy`) `prometheus.yml` `blackbox-internal` işinde sabit; dış uçlar
  `monitoring/targets/*.yml.tmpl` şablonlarından Prometheus açılışında `.env.prod` `DOMAIN`/`ENVIRONMENT` ile
  üretilir (elle kopyalanan örnek dosya yok). Ek hedef: `targets/blackbox-http-<ad>.yml`.

- **Kap günlükleri** (Grafana Alloy → Loki, 14 gün): `yanimda` ve `yanimda-monitoring` compose kapları, etiketler
  `project`, `service`, `container`, `level`. Grafana → Explore → Loki, ör. `{service="api", level="ERROR"}`. Loki kapalıyken
  satır atılmaz: okuma bekler, dönünce sürer (sınır Docker'ın kap başına 3 × 20 MB'ı). Loki, veri diski %90 dolunca yazmayı
  durdurur; `DiskSpaceLow` ondan önce çalar. **`LogCollectionStalled`** (warning): 30 dk hiç satır okunmadı ya da Alloy yok.
  Denetim: `alloy` kabının günlüğü; `yanimda` ağından `http://alloy:12345` (bileşen durumu, dışa kapalı).

Uygulamada outbox/CPaaS metriği olmadığı için bunlar `postgres_exporter` özel sorgularından gelir
(`monitoring/postgres-exporter-queries.yml`, yalnız sayım). İzleme kullanıcısı:

```sql
CREATE ROLE yanimda_monitor LOGIN PASSWORD '…';
GRANT pg_monitor TO yanimda_monitor;
GRANT USAGE ON SCHEMA event, telephony, notify TO yanimda_monitor;
GRANT SELECT ON event.outbox, event.outbox_dlq, event.outbox_side, event.event, telephony.call, notify.notification TO yanimda_monitor;
```

### Outbox DLQ

Outbox iki şeritlidir (0020): core (olay motoru, kuyruk, aile bildirimi planı) `event.outbox`'tan sırayla; kritik
olmayan aboneler (`metrics.sla`, `billing.trial`, `false-alarm.record`) `event.outbox_side`'tan abone başına sırayla.
5 denemede teslim edilemeyen core satırı `event.outbox_dlq`'ya taşınır (`OutboxDeadLetters`, critical: sinyal/olay
kaybı riski), side satırının `dead_at`'i dolar. Geçici altyapı hatası (Postgres bağlantısı/failover, sorgu zaman
aşımı) core satırında ayrı sayılır (`transient_attempts`, 0029): en çok 30 sn aralıkla ~1 saat denenir, bu sürede satır
kuyruğun başında bekler (`OutboxStalled`). `last_error` yalnız hata sınıfı + kod + kısıt adıdır (ör.
`[geçici] DrizzleQueryError <- DatabaseError(57P01)`); mesaj ve sorgu parametreleri (PII olabilir) yazılmaz.
Nedeni giderildikten sonra yeniden oynatma (aboneler idempotenttir):

```sql
-- core: satırı kuyruğun sonuna geri koy
WITH m AS (DELETE FROM event.outbox_dlq WHERE id = $1 RETURNING topic, envelope)
INSERT INTO event.outbox (topic, envelope) SELECT topic, envelope FROM m;
-- side: abonenin satırını yeniden dene
UPDATE event.outbox_side SET dead_at = NULL, attempts = 0, next_attempt_at = now() WHERE id = $1;
```

Grafana `127.0.0.1:3001` (SSH tüneli), `infra/grafana/konsol.json` otomatik yüklenir.

### Durum sayfası (Uptime Kuma)

`https://status.<domain>` **yalnız durum sayfasını** ve sentetik sondanın push ucunu yayınlar; yönetim arayüzü, ilk
kurulum, `/metrics`, rozetler ve Socket.IO dışarıdan 404'tür (`caddy/Caddyfile`, test: `scripts/test-status-page.sh`).
Yönetim SSH tüneliyle: `ssh -L 3002:127.0.0.1:3002 <vps>` → `http://127.0.0.1:3002`.

**İlk kurulum** (tünelden): yönetici hesabı ve 2FA → HTTP izleyiciler (konsol, auth well-known, API `/v1/ready` 200) +
sentetik için _Push_ izleyici (`UPTIME_KUMA_PUSH_URL`; sonda aynı ağdaysa `http://uptime-kuma:3001/api/push/<token>`) →
durum sayfası → Ayarlar / Genel'de giriş sayfası olarak bu sayfa seçilir (seçilmezse `https://status.<domain>/` 404
verir) ve ters vekil başlıklarına güven açılır.

**Yedek**: tek desteklenen yol veri biriminin kopyasıdır (2.x'te JSON dışa aktarma yok); kap durmuşken alınır.

**1.23'ten 2.5'e geçiş** (yerelde denendi: 5 izleyici, 30 gün, 216 bin kayıt, 74 sn; hesap, izleyiciler, durum sayfası,
duyuru, push adresi ve 30 günlük oranlar korundu). İmaj `rootless` olduğu için dosya sahipliği de değişir:

```sh
C="docker compose --env-file infra/.env.prod --env-file infra/.env.prod.monitoring -f infra/monitoring/docker-compose.monitoring.yml"
V=yanimda-monitoring_uptime_kuma_data; I=louislam/uptime-kuma:2.5.13-slim-rootless
$C stop uptime-kuma                                     # etiketi değiştirmeden önce
docker run --rm -u 0 -v "$V":/d:ro --entrypoint tar $I -czf - -C /d . > uptime-kuma-oncesi.tgz
tar -tzf uptime-kuma-oncesi.tgz | grep kuma.db          # yedek okunuyor mu
docker run --rm -u 0 -v "$V":/d --entrypoint chown $I -R 1000:1000 /d
$C up -d uptime-kuma && $C logs -f uptime-kuma          # "Aggregate Table Migration Completed" beklenir
```

Geçiş sürerken kabı **durdurmayın**; yarıda kalırsa yedekten yeniden başlanır. Yedekte parola özeti ve push token'ı var:
sır gibi saklanır.

**Geri alma** yalnız yedektendir. 1.23 geçirilmiş veriyi hatasız açar ve sağlıklı görünür ama eski kayıtlar özetlenip
silindiği için geçmişi yanlış gösterir (denemede %99,86 yerine %99,93). Yedek **yeni bir birime** açılır, geçirilmiş birim silinmeden kalır:

```sh
$C stop uptime-kuma; G=yanimda-monitoring_uptime_kuma_geri
docker volume create "$G"
docker run --rm -i -u 0 -v "$G":/d --entrypoint tar $I -xzf - -C /d < uptime-kuma-oncesi.tgz
# compose'da imajı 1.23.15'e, birimi uptime_kuma_geri'ye çevirin (volumes: altına da ekleyin), sonra: $C up -d uptime-kuma
```

Geçişten sonraki kayıtlar kaybolur.

## Helm (Faz 3)

```sh
kubectl create configmap yanimda-realms --from-file=infra/keycloak/realm-operations.json --from-file=infra/keycloak/realm-consumers.json
kubectl create configmap yanimda-internal-ca --from-file=ca.pem=/path/to/rds-dcs-ca.pem   # staging/prod (global.internalCa)
helm upgrade --install yanimda infra/helm/yanimda -n yanimda-staging -f infra/helm/yanimda/values-staging.yaml
```

- Sırlar **yalnız** `existingSecret` adlarıyla (`yanimda-api`, `yanimda-keycloak`, `yanimda-synthetic`, küme içi
  depolar açıksa `yanimda-timescaledb`/`-redis`/`-minio`); anahtar listesi `values.yaml` yorumlarında. API pod'ları
  ve migration Job'u yalnız `yanimda-api`'yi bağlar (Keycloak/yedek/Grafana sırları ayrı Secret'larda;
  `contract-parity.spec.ts` denetler). Keycloak ise API Secret'ından yalnız tek anahtarı
  (`KEYCLOAK_SIGNUP_CLIENT_SECRET`, `secretKeyRef`) okur.
- **Migration**: `migrations.job.enabled` (staging/production) → kanca Job'u, API pod'larında
  `DB_MIGRATE_ON_START=false`; ilk kurulum ve geri dönüş: "Migration ve geri dönüş". `api.image.digest` verilirse
  api/worker/migrate aynı digest'i kullanır.
  `externalSecrets.enabled=true` (staging/prod) → her biri için `ExternalSecret` (External Secrets Operator, Vault KV
  v2 `yanimda/<ad alanı>/<secret>`; `vault.create=true` ad alanında Kubernetes kimlik doğrulamalı `SecretStore`).
- `global.environment=production` (`values-production.yaml`) → `templates/validate.yaml` şunları zorlar: küme içi
  depolar kapalı, NetworkPolicy giriş+çıkış, External Secrets, iç CA, Keycloak `sslRequired=all`, JDBC
  `verify-full`, Keycloak salt okunur kök, MFA açık, simülatör kapalı, `force-ssl-redirect`, migration Job'u açık.
- Üretimde `timescaledb/redis/minio.enabled=false` → yönetilen hizmetler (`DATABASE_URL`/`REDIS_URL`/`S3_*` Secret'ta).
  `global.internalCa.configMap` bağlıysa API'de `PGSSLMODE=verify-full` + `NODE_EXTRA_CA_CERTS`. Küme içi Redis
  (geliştirme) varsayılan kullanıcısı kapalı, `redis.aclUsername` ACL kullanıcısı.
- NetworkPolicy: sürümde varsayılan red; HTTP yalnız ingress denetleyici ad alanından; Postgres/Redis/MinIO yalnız
  `api`/`worker`/`migrate`/`keycloak`'tan; metrik portları yalnız `monitoring` ad alanından. Ingress'te metrik yolu
  yok. `networkPolicy.egress.enabled` (staging/prod): çıkış yalnız DNS, veri depoları (`datastoreCidrs`), dış HTTPS,
  SMTP; migration Job'u yalnız Postgres.
- Giriş denetleyicisi TLS politikası: `helm/ingress-nginx-values.yaml`. Konsolun CSP/güvenlik başlıkları imajdan
  gelir (ingress-nginx eklemez). Küme düzeyi: `k8s/argocd-yanimda-staging.yaml` (GitOps, selfHeal),
  `k8s/kyverno-verify-images.yaml` (cosign imzasız yanimda-* imaj reddi), `k8s/kyverno-allowed-images.yaml` (izin
  listesi dışı imaj reddi: yanimda-* + chart'ın üçüncü taraf imajları; test `k8s/tests`).
- Pod'lar: `runAsNonRoot`, seccomp `RuntimeDefault`, `drop: [ALL]`, `allowPrivilegeEscalation: false`; salt okunur kök
  api/worker/konsol/sentetik/redis/Keycloak (Keycloak: initContainer Quarkus çıktısını emptyDir'e kopyalar).
- `files/` altındaki `probe.mjs`, `alerts.yml`, `konsol.json` tek kaynağa sembolik bağdır (Helm içeriği dahil eder).
- Prob'lar: API `/v1/health` (başlangıç + canlılık) ve `/v1/ready` (hazırlık), Keycloak `/health/*` (9000).

## Doğrulama (yerel, yalnız Docker)

```sh
R=$PWD   # repo kökü
docker run --rm -v "$R":/w -w /w/infra/terraform hashicorp/terraform:1.9.8 fmt -check -recursive
docker run --rm -v "$R":/w -w /w/infra/terraform/envs/staging hashicorp/terraform:1.9.8 init -backend=false -input=false
docker run --rm -v "$R":/w -w /w/infra/terraform/envs/staging hashicorp/terraform:1.9.8 validate
docker run --rm -v "$R/infra":/infra -w /infra/helm alpine/helm:3.16.2 lint yanimda --strict
docker run --rm -v "$R/infra":/infra -w /infra/helm alpine/helm:3.16.2 lint yanimda --strict -f yanimda/values-staging.yaml
docker run --rm -v "$R/infra":/infra -w /infra/helm alpine/helm:3.16.2 lint yanimda --strict -f yanimda/values-production.yaml
docker run --rm -v "$R/infra":/infra -w /infra/helm alpine/helm:3.16.2 template yanimda yanimda -f yanimda/values-staging.yaml \
  | docker run --rm -i ghcr.io/yannh/kubeconform:v0.6.7 -strict -summary -ignore-missing-schemas -kubernetes-version 1.29.0 -
cat infra/k8s/*.yaml | docker run --rm -i ghcr.io/yannh/kubeconform:v0.6.7 -strict -summary -ignore-missing-schemas -
node infra/keycloak/generate.mjs --check && node --test infra/keycloak/keycloak.test.mjs
docker run --rm -v "$R/infra/monitoring":/m -v "$R/infra/monitoring/alerts.yml":/etc/prometheus/alerts.yml \
  --entrypoint promtool prom/prometheus:v2.55.1 check config /m/prometheus.yml
docker run --rm -v "$R/infra/monitoring":/m --entrypoint promtool prom/prometheus:v2.55.1 check rules /m/alerts.yml
docker run --rm -v "$R/infra/monitoring":/m --entrypoint promtool prom/prometheus:v2.55.1 test rules /m/alerts.test.yml
docker run --rm -v "$R/infra/monitoring":/m --entrypoint amtool prom/alertmanager:v0.35.1 check-config /m/alertmanager.yml
docker run --rm -v "$R/infra/monitoring":/m grafana/loki:3.7.11 -config.file=/m/loki-config.yml -verify-config
docker run --rm -v "$R/infra/k8s":/k8s:ro ghcr.io/kyverno/kyverno-cli:v1.12.5 test /k8s/tests
scripts/test-prod-preflight.sh     # ön kontrol: şablonlar reddedilir, üretilmiş geçerli set geçer + compose config
scripts/test-console-runtime.sh    # konsol kabı: geçersiz yapılandırma reddi, CSP/başlıklar, /config.json
scripts/test-status-page.sh        # Caddy: status.<domain> yalnız durum sayfasını yayınlar
scripts/test-log-collector.sh      # Alloy → Loki: satırlar eksiksiz ve bir kez, yalnız yanimda kapları
docker run --rm -v "$R/infra":/mnt koalaman/shellcheck:v0.10.0 backup/pg-backup.sh backup/restore-drill.sh backup/schedule.sh console/entrypoint.sh
node --check infra/synthetic/probe.mjs
```

**Doğrulanmadı** (gerçek ortam yok): `terraform plan/apply` (sağlayıcı API'si, flavor/imaj/EIP tipleri, RDS
`timescaledb` eklentisi, OBS WORM), ACME sertifikası alımı, Keycloak `start` ile üretim kipi, konsol imajının tam
derlemesi, Kubernetes'e kurulum (ServiceMonitor/PrometheusRule CRD şemaları kubeconform'da atlandı), Alertmanager'ın
gerçek kanallara gönderimi, Uptime Kuma yapılandırması (arayüzden).

## Takip

Tamamlananlar (önceki listeden): `/v1/health` + `/v1/ready` uçları ve prob'lar; Keycloak `yanimda-synthetic`
istemcisi realm dosyasında; CI'da imaj imzalama (cosign + SBOM, API ve konsol) ve Trivy; External Secrets şablonları
(Helm); ayrı migration adımı; servis başına sır dosyaları.

Açık:

- Uygulama metrikleri: **outbox birikimi/yaşı, DLQ, işçi kirası sahibi**, **CPaaS istek/hata sayaçları** (sağlayıcı ve
  durum etiketiyle), bildirim kanal hataları — şimdilik postgres_exporter sorgularıyla.
- **İkinci makine tatbikatı** ("VPS kaybı" adımları) yapılmadı; RTO hedefi ölçülmedi. DNS TTL'i Terraform'da 300 sn, 60'a
  indirilmesi gerekir (`terraform/modules/yanimda-env/main.tf`).
- Küme içi mTLS (servis ağı) ve Prometheus→metrik TLS; çıkışta sağlayıcı bazlı (FQDN) izin listesi (Cilium/Calico
  FQDN politikası) — bugün dış HTTPS 443'e CIDR ile açık.
- `terraform/envs/prod` yok; Terraform hiçbir ortamda uygulanmadı. Vault kurulumu ve ESO `SecretSynced` doğrulaması.
- Ayrı migrator veritabanı rolü (DDL yetkisi yalnız migration Job'unda; `docs/security/sirlar.md` §6.2).
- Compose dağıtımında `cosign verify` zorunlu adım değil (Helm'de Kyverno zorlar; `docs/security/sdlc.md` D-2).

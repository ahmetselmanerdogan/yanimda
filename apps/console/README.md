# Operatör konsolu (React + Vite)

T-023. Düzen: üst bar, sol sütun (kuyruk + görüşme notu, 264 px), olay, kişi paneli (340 px), alt bar (telefon + olay
düğmeleri); 1400 px altında 240 / 304 px. Çalışma alanında tek büyük düğme vardır: sıradaki iş ("Üstlen", "Ara",
"Ulaşıldı", kayıtlı kişi yoksa "Atla"). Dolgu renginin anlamı tektir: buz mavisi sıradaki iş, yeşil iyi, kırmızı 112
ve acil, kehribar uyarı. Metinler `packages/messages` kataloğundan (O-*), renkler ve yazı boyları
`packages/ui-tokens/tokens.json`'dan (`color.console`, `typography.console`). Yazı tipi Atkinson Hyperlegible (OFL-1.1,
`@fontsource-variable`), uygulamayla birlikte sunulur; dışarıdan yüklenmez. Giriş Keycloak
`operations` realm'i (PKCE, OTP zorunlu); API ve canlı kuyruk (`/v1/ws/queue`) operatör token'ıyla.

```bash
cp apps/console/.env.example apps/console/.env.local   # gerekirse adresleri düzenleyin
pnpm --filter @yanimda/console dev                      # http://localhost:5173
```

Klavye: ↑ ↓ seç · Enter üstlen · A ara · 1 ulaşıldı (sonra 1 iyi / 2 acil / 3 devam) · 2 cevap yok · 3 meşgul ·
4 yanlış numara · 5 atla (gerekçe; kayıtlı kişi yoksa sorulmaz) · 6 ses yok · N not · C kapat · D devret · Ctrl+1 doğrudan 112 (1/2/3 gerekçe) · Esc vazgeç.
Yakın adımında "ulaşıldı"dan sonra E / H: kişinin yanında mı.

## Kesinti ve vardiya davranışı (T-108)

- **Bantlar:** `GET /v1/ops/status` 5 sn'de bir. Operatör yok, telefon yok, kimlik sunucusu yok, elde olay varken
  bekleyen acil olay. Kapatılamaz; neden düzelince kalkar. Uç yoksa (eski API) çizilmez.
- **Tekrar çalan alarm** (`lib/ring.ts`): üstlenilmemiş ya da sahipsiz kalmış P1/P2 olay ve eldeki olayda geçen 112
  sınırı iki ayrı tonla çalar. İlk ses hemen, sonra 6 sn'de bir; görüşme sürerken 30 sn'de bir ve kısık. Masa hattından
  112 görüşmesi ("Sabit hattan aradım") en çok 3 dk görüşme sayılır.
- **Hoparlör testi:** oturumda bir kez, "Müsait" olmadan önce; onay aynı oturumun sekmelerinde ortaktır. Yapılmazsa
  sekme 30 sn göründükten sonra mola. Son müsait operatörü sunucu Müsait tutar (409); 30 sn'de bir yeniden denenir.
  Tarayıcı sesi askıya aldıysa "Sesi aç" bandı; sayfadaki ilk dokunuş ya da tuş sesi açar.
- **Yanıt vermeyen operatör:** iki teklifi kaçıran operatör müsait sayılmaz (`notResponding`); konsolda bant çıkar,
  "Müsait" seçince ya da bir olayda işlem yapınca kalkar. Amir panosunda kartında yazar.
- **Kimlik sunucusu yok:** ağ hatasında oturum 15 dk korunur (`lib/auth.ts`, API'nin `AUTH_GRACE_SEC` süresiyle aynı).
  Reddedilen yenileme (`invalid_grant`) uzatılmaz.
- **`/konsol?event=<id>`:** olayı seçer; bildirim ve amir panosu bu adresi açar (`?missed=1` cevapsız aramaları). Açık sekmede sayfa yenilenmez: yenileme
  süren görüşmeyi koparırdı.
- **Pano öndeyken konsol (T-113):** konsoldan amir panosuna ya da yönetime geçince konsol sökülmez, arkada gizli kalır
  (`App.tsx` `Workspace`): kilit yenilenir, görüşme kopmaz, alarm çalar. Üstteki şerit eldeki ve bekleyen olayı söyler;
  teklif ve gelen arama konsolu öne getirir. Doğrudan açılan pano konsolu kurmaz.
- **Cihaz komutları (T-113):** "Çaldır / Sor / Konum iste" bütün cihazlara gider; sonuç cihaz başına yazar.
- **Devir ve çıkış:** elde açık olay varken önce devir (konsol, amir panosu ve yönetim panelinde aynı). Acil
  teyitli olay kuyruğun başına döner; satırda ve kartta "acil teyitli" yazar. "İyi" teyitli ve 112 süreci başlamış olay
  kuyruğa dönmez: müsait operatör varsa hedef zorunlu, yoksa sahipsiz kalacağı açıkça seçilir. Hedefler
  `GET /v1/operators/available`'dan; uç yoksa yalnız amirde, panodan dolar (`lib/handover.ts`).
- **Kapanırken gelen alarm (T-113):** kapanış isteği ekrandaki kaynak sayısını (`seenSources`) taşır. Pencere açıkken alarm
  gelirse ya da sunucu `O-ERR-NEW-ALARM-SINCE` (409) dönerse pencere kapanmaz: uyarı çıkar, seçilen sonuç silinir, not
  kalır, operatör yeniden seçer. Yinelenen alarm sayısı (`repeatCount`) satırda ve kartta yazar.
- **Meşgul çıkan yakın (T-113):** sıra 112'ye gelince bir kez "Yeniden ara" önerilir, satırındaki düğme kalır
  (`lib/card.ts` `busyBefore112`). 112 sınırı geçtiyse ya da 112 aranıyorsa önerilmez.
- **"Hastanede" modu (T-113):** sunucu önerirse (`hospitalModeSuggestion`) 112 sürecinde yazar; modu aile açar.
- **Kapanış kuralları** (`lib/card.ts`) sunucununkiyle aynıdır; `close-rules.test.ts` sunucu kaynağını çalıştırıp
  karşılaştırır. Yeni amir uyarısı kodu `ALERT_TONE` tablosuna eklenir (`alert-codes.test.ts` sunucuyu tarar).

## Eğitim modu (T-026)

`http://localhost:5173/?training=1`: giriş yok, ağ isteği yok, yerel sahte olaylarla tatbikat. Üretim derlemesinde yoktur.

## Tarayıcı testleri (yığın gerekmez)

`PW_CHANNEL=chrome pnpm --filter @yanimda/console test:layout`: eğitim modunda düzen ve akış, taklit API ile eski ve yeni
sunucu yanıtları (`e2e-layout/api.spec.ts`), sahte saatle alarm ve bırakma davranışı (`e2e-layout/alarm.spec.ts`),
paketler arası akışlar (`e2e-layout/integration.spec.ts`).

## Uçtan uca testler

Gerçek Keycloak (realm'ler `infra/keycloak`, kullanıcılar `infra/keycloak/dev-users.mjs`) ve API yığını gerekir:

```bash
KEYCLOAK_URL=http://localhost:8080 STACK_API_PORT=3000 STACK_TIME_SCALE=0.1 pnpm --filter @yanimda/api stack:local
KEYCLOAK_DEV_PASSWORD=... KEYCLOAK_DEV_OTP_SECRET=... VITE_OIDC_AUTHORITY=http://localhost:8080/realms/operations \
  CONSOLE_API_PROXY=http://127.0.0.1:3000 PW_CHANNEL=chrome pnpm --filter @yanimda/console test:e2e
```

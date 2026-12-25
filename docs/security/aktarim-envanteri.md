# Aktarım envanteri: hangi alan hangi dış servise gider

T-106. Koddan çıkarıldı (2026-12); hukuk görüşünün ve aydınlatma metninin teknik girdisidir. "Ülke" sütunu servisin
varsayılan işleme yeridir ve sözleşmeyle doğrulanmalıdır: kod bölge seçmez. Dış servise yeni alan ya da yeni servis
ekleyen görev bu tabloya satır ekler; `apps/api/test/catalog-transfer.spec.ts` kaynak kodda geçen dış adreslerin burada
yazılı olduğunu denetler.

## 1. Üretim aktarımları

| Sağlayıcı (adres) | Amaç | Giden alanlar | Gitmeyen | Ülke | Kaynak |
| --- | --- | --- | --- | --- | --- |
| Google FCM (`fcm.googleapis.com`, `oauth2.googleapis.com`) | Aile uygulamasına bildirim | Cihaz token'ı; bildirim metni (**korunan kişinin görünen adı** + olay türü: "… düşmüş olabilir"); kod, bildirim / olay / kişi kimliği (UUID) | Adres, konum, telefon, tıbbi özet, ölçüm değeri | ABD / küresel | `notify/notify.service.ts` `sendPush`, `notify/fcm-client.ts` |
| Google FCM | Yaşlının Android telefonuna ve saatine push | Cihaz token'ı; katalog kodu ve değişkensiz metin; olay ve cihaz kimliği; süre | Ad, adres, konum | ABD / küresel | `device/device-push.ts` |
| Apple APNs (`api.push.apple.com`, `api.sandbox.push.apple.com`) | Yaşlının iPhone'una push | Cihaz token'ı; değişkensiz katalog metni; olay kimliği | Ad, adres, konum | ABD / küresel | `device/device-push.ts` `toApns`, `device/apns/apns-client.ts` |
| Twilio (`api.twilio.com`) | Aileye SMS ve sesli bildirim | Alıcının telefon numarası (yakın ya da hesap sahibi); metin (**kişinin görünen adı** + olay türü); sesli aramada açan kişinin bastığı tuş ve telesekreter algılama için aramanın ilk saniyelerindeki **ses** (kaydedilmez) | Adres, konum, tıbbi özet | ABD (varsayılan bölge) | `telephony/twilio.ts` `sendSms`, `ttsCall`; metin `notify.service.ts` `render` |
| Twilio | Operatör görüşmesi, konferans | Aranan / arayan numara; görüşme sesi; **görüşme kaydı** (kendi depomuza alınca Twilio'dan silinir) | Kişi adı, adres (yalnız konuşmada geçerse seste) | ABD (varsayılan bölge) | `telephony/twilio.ts` `call`, `conference`, `fetchRecording`, `deleteRecording` |
| Twilio + konuşma tanıma alt işleyeni | Otomatik sesli ön eleme | Yaşlının numarası; **cevabın sesi**, dökümü Twilio üretir; ipucu sözleri | Ad, olay türü. Döküm bizde saklanmaz, yalnız eşleşen katalog sözü (`event.voice_screening.matched`) | ABD (varsayılan bölge) | `telephony/cpaas.ts` `screenTwiml`; `autoVoiceScreening.speech: false` ses tanımayı kapatır (yalnız tuş) |
| Twilio | Kayıt ve davet kodu SMS'i | Telefon numarası; tek kullanımlık kod | Ad | ABD (varsayılan bölge) | `billing/billing.service.ts` (S-SIGNUP-CODE); davet metnini aile kendi telefonundan gönderir |
| Google Geocoding (`maps.googleapis.com`) | Adresten harita noktası | **Yaşlının açık adresi** (satır, ilçe, il); ülke | Ad, kişi kimliği, telefon | ABD / küresel | `profile/geocoder.ts`; yalnız `GOOGLE_GEOCODING_KEY` tanımlıysa ve haritada nokta seçilmediyse |
| iyzico (`api.iyzipay.com`, `sandbox-api.iyzipay.com`) | Türkiye aboneliği | Ödeyenin adı, soyadı, e-postası, telefonu, fatura adresi; abonelik kimliği | Korunan kişinin bilgisi, kart (kart iyzico formuna girilir, bize gelmez) | Türkiye | `billing/providers/iyzico.ts` |
| Stripe (`api.stripe.com`) | Yurt dışı aboneliği | Ödeyenin e-postası; abonelik kimliği | Ad, telefon, korunan kişinin bilgisi, kart | ABD / İrlanda | `billing/providers/stripe.ts` |
| Tarayıcı push servisi (Google / Mozilla / Apple; adres abonelikten gelir) | Amire uyarı | Abonelik adresi; şifreli gövde: uyarı metni, olay türü ve kimliği | Kişi adı, numara | ABD / küresel | `webpush/webpush.service.ts` |
| E-posta sunucusu (Keycloak SMTP, kurulumda seçilir) | Hesap doğrulama, parola | Hesap sahibinin e-postası, adı, bağlantı | Korunan kişinin bilgisi | Kurulumda belirlenir | `billing/consumer-accounts.ts` `sendSetupEmail`; `infra/helm/yanimda/templates/keycloak.yaml` |

Kendi altyapımız (Postgres, Redis, Keycloak, kayıt deposu, Loki, Prometheus) üçüncü tarafa aktarım değildir; barındırma
sağlayıcısı veri işleyendir. OEM ortak bulutu bize veri **gönderir**; dayanağı bağlantı başına tutulur
(`tehdit-modeli.md`).

## 2. Kurallar

1. **Adres hiçbir bildirimde yok.** `{address}` yalnız operatör metninde (`O-*`) kullanılabilir;
   `catalog-language.spec.ts` denetler. Aile adresi oturumla açılan olay ekranında görür.
2. **Bildirim metninde ad + olay türü birlikte gider.** Bu, sağlık durumu çağrıştırabilir ("düşmüş olabilir").
   Alıcı kim için uyarıldığını bilmeden işe yarar tepki veremez; birden çok kişiyi izleyen ailelerde ad şarttır.
   Aktarım dayanağı ve metni (açık rıza / standart sözleşme) **hukuk kararı bekliyor**.
3. **Numara satırda ve log'da yok.** Yakının numarası rehberden, hesap sahibininki Keycloak'tan gönderim anında okunur;
   `notify.notification` yalnız alıcı kimliğini tutar. Sahibin numarası yalnız SMS ile doğrulanmışsa kullanılır.
4. **Ödeme ve üyelik bildirimi yalnız hesap sahibine** gider (`policy.ts` `OWNER_ONLY`).
5. **Ölçüm değeri** (nabız, oksijen) hiçbir dış servise gitmez.

## 3. Açık kararlar

| Konu | Bugün | Seçenek |
| --- | --- | --- |
| Sesli ön elemede yurt dışı ses tanıma | Açık (`speech: true`) | `packages/rules/tr.yaml` `speech: false`: yalnız tuş; dokunmatikte zorlanan yaşlı için cevap oranı düşer |
| Adresin Google Geocoding'e gitmesi | Anahtar tanımlıysa gider | Anahtarı boş bırakıp haritadan nokta seçtirmek ya da yurt içi adres servisi |
| Twilio bölgesi | Varsayılan (ABD) | AB bölgesi (IE1) + Netgsm / Verimor SIP hattı (`docs/telefoni-tr.md`) |

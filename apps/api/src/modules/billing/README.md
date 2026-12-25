# billing modülü (T-060, C-01)

Web abonelik: kayıt, ödeme sağlayıcısı, webhook, deneme / ödeme bekleme / askı, tek tık iptal.

- `launch-gate.ts` — canlı kapısı (T-107): üretimde aydınlatma sürümü "taslak-", yasal metinlerde (telefondaki
  P-CONSENT-BODY dahil) "[YER TUTUCU]" ya da taslak fiyat varken kayıt, davetli kaydı, uygulamadan kişi ekleme ve ödeme
  503 F-ERR-SIGNUP-OFF; başka uç etkilenmez.
- `legal-texts.ts` — yasal metinlerin sürümü ve sha256'sı; onaylar `profile.consent`'e bunlarla yazılır.
- `lifecycle.ts` — saf durum kuralları (tablo testli). TRIAL 30 gün; erken yalnız operatöre ulaşan gerçek SOS / düşme
  bitirir, olay kapandıktan 24 saat (acil durumda 72 saat) sonra ("iyiyim" ile kapanan bitirmez). Ödeme yoksa PAST_DUE
  (7 gün koruma) → askıda (türetilmiş; koruma kapalı). Ödeme → ACTIVE. İptal: ödenmiş dönemde CANCELING (koruma dönem
  sonuna kadar), diğerlerinde hemen CANCELED. Süren olayda koruma hiçbir yoldan kapanmaz. Hesap sahibi başına bir
  deneme.
- `billing.service.ts` — kayıt (Keycloak hesabı + `ProfileService.create` + TRIAL), telefon OTP (Redis, sha256; girişten
  sonra da), checkout (iki ayrı sözleşme onayı), webhook uygulama (tek transaction: `profile.payment_webhook` tekrar
  ayıklama + durum + outbox bildirim + audit), iptal / geri alma / yeniden başlatma, tarama (`BILLING_SWEEP_MS`).
  Her ödeme sayfası `profile.checkout_session`'da: iki sekmede iki ödeme çift tahsilat işaretlenir, ikincisi sağlayıcıda
  kapatılır (iade elle; amire O-PAYMENT-REVIEW). Sonucu bilinmeyen iyzico sayfası 48 saat boyunca taramada sorulur
  (müşteri tarayıcıyı kapattı, sonuç okunamadı). 30 dakikada eşleşmeyen ödeme de O-PAYMENT-REVIEW olur. İade ve ters
  ibraz durumu değiştirmez, denetime `subscription.charge_reversed` yazılır. Yenileme haberi 3 gün gecikirse
  sağlayıcıya sorulur.
- `billing-metrics.ts` — taramanın son başarılı bitişi (`BillingSweepStalled`).
- `provider-cancel.ts` — sağlayıcı iptal kuyruğu (`profile.provider_cancel`; ulaşılamazsa artan aralıkla yeniden).
- `termination.service.ts` — hesabı kapatma (vefat, bakım evi, diğer); süren acil olay beklenir, 30 gün sonra kişisel
  veri silinir. Vefatta aileye hiçbir bildirim gitmez.
- `member-signup.service.ts`, `contact-notice.service.ts`, `support.ts` — hesabı olmayan davetli kaydı; aranacak kişiye
  bilgi SMS'i ve "Beni çıkar"; destek / satıcı bilgisi.
- `providers/` — `PaymentProvider` soyutlaması: `iyzico.ts` (Abonelik Checkout Form, IYZWSv2, X-IYZ-SIGNATURE-V3),
  `stripe.ts` (Checkout Session, Stripe-Signature), `fake.ts` (geliştirme/test; `/odeme/sahte`), `registry.ts`
  (TR → iyzico, US → Stripe; `PAYMENT_PROVIDER=fake`).
- `consumer-accounts.ts` — Keycloak Admin REST (hizmet hesabı `yanimda-signup`) ve bellek içi sahte.
- `subscription-protection.ts` — cihaz config'in (`EnrollmentService.config`) okuduğu koruma etkisi.

Kart verisi hiç gelmez (sağlayıcının sayfası). Log'da yalnız kimlikler ve sağlayıcı olay türü; e-posta, telefon,
ad, fatura adresi, token yazılmaz. Gerçek iyzico/Stripe sandbox'ına karşı denenmedi — bkz. CHANGELOG.

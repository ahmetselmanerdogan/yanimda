# Aile web ve abonelik (Next.js)

T-060'ta oluşturuldu, T-107'de genişledi. Ödeme iyzico (TR) / Stripe (US); API aynı kökten `/v1/*`.

| Sayfa                                     | İş                                                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/kayit`                                  | paket → hesap → korunan kişi ve adresi (il, ilçe, açık adres zorunlu; sınırlar kutusu; rızalar) → telefon doğrulama → ödeme                                     |
| `/hesap`                                  | durum, paket ve tarihler, telefonu doğrula, ödeme, iptal / geri alma, yeniden başlatma, hesabı kapatma, aile üyeleri. `?kisi=<uuid>` o kişinin kartını öne alır |
| `/hesap/davet`                            | davet kodu; "Hesabım yok" ile hesap açıp katılma (kişi ve abonelik açılmaz)                                                                                     |
| `/cikar#k=…`                              | SMS'teki "Beni çıkar"; kod adresin `#` parçasında (sunucu günlüğüne düşmez), işlem yalnız düğmeyle                                                              |
| `/kvkk`, `/on-bilgilendirme`, `/sozlesme` | katalogdaki yasal metinler; taslakken uyarı gösterilir                                                                                                          |

- **Ödeme:** ön bilgilendirme ve sözleşme ayrı onaylanır; istek `GET /v1/plans` → `legal` özetlerini geri gönderir.
- **Oturum:** token'lar `sessionStorage`'da; erişim token'ı (5 dk) yenileme token'ıyla sessizce yenilenir
  (`src/lib/oidc.ts`), sınır Keycloak'ta: 30 dk boşta, 12 saat. Aynı hesapla ikinci sekme açılırsa sekmelerden biri
  yeniden "Giriş yap" gösterebilir (yenileme token'ı her kullanımda değişir); Keycloak oturumu açık olduğundan parola
  sorulmaz.
- **Metin:** yalnız `packages/messages/tr.json`.

Testler: `pnpm test` (birim); `pnpm test:a11y` (axe, API taklit; sistem Chrome'u için `PW_CHANNEL=chrome`).

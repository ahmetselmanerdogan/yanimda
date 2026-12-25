# Kişisel veri envanteri (taslak)

T-107. Tarih: 2026-12-25. **Taslak — hukuk onayı bekliyor.** VERBİS kaydına ve aydınlatma metnine (`F-WEB-KVKK-BODY`)
girdi olarak şemadan çıkarıldı. "İşleme sebebi" sütunu mühendislik önerisidir; hukuk görüşüyle kesinleşir. Saklama
süreleri ve silen işler [saklama.md](saklama.md)'dedir. Şemadaki her tablo burada geçer (`apps/api/test/account.spec.ts`
denetler): yeni tablo ekleyen görev buraya satır ekler.

İlgili kişiler: **korunan kişi**, **hesap sahibi**, **aile üyesi**, **aranacak kişi** (kendi hesabı yok), **personel**.

## 1. Kişisel veri içeren tablolar

| Tablo | Veri | Kimin | Amaç | İşleme sebebi (öneri) | Alıcı | Saklama |
| --- | --- | --- | --- | --- | --- | --- |
| `profile.protected_person` | görünen ad, ad soyad, doğum yılı, adres, konum, kapı notu (şifreli), işitme/konuşma güçlüğü | korunan kişi | acil durumda bulmak ve 112'ye tarif etmek | sözleşme; işitme/konuşma: açık rıza (sağlık) | olayı üstlenen operatör; 112 (operatör sözlü); Google Geocoding (yalnız adres) | hizmet + 30 gün |
| `profile.family_member` | OIDC `sub`, görünen ad, yakınlık, rol | hesap sahibi, aile üyesi | erişim yetkisi, üye listesi | sözleşme | aynı kişinin aile üyeleri | hizmet + 30 gün |
| `profile.contact` | ad, yakınlık, telefon, anahtar, varış süresi | aranacak kişi | acil durumda aramak | meşru menfaat (üçüncü kişinin hayati menfaati); kişi SMS'teki bağlantıyla çıkabilir | operatör; Twilio (arama, SMS) | hizmet + 30 gün; çıkan kişinin satırı pasif |
| `profile.invite`, `profile.member_invite` | kod özeti, yakınlık, kabul eden `sub` | aile üyesi | cihaz eşleştirme, aile daveti | sözleşme | — | geçerlilik + 30 gün |
| `profile.consent` | `sub` ya da cihaz kimliği, metin sürümü ve özeti, cevap, sunucu saati | hepsi | rızayı ve sözleşme onayını ispat | hukuki yükümlülük | — | silinmez (karar bekliyor) |
| `profile.subscription`, `profile.checkout_session`, `profile.provider_cancel`, `profile.payment_webhook` | plan, tarihler, tutar, sağlayıcı referansları (kart yok), deneme hakkını kullanan `sub` | hesap sahibi | ücretlendirme | sözleşme; hukuki yükümlülük (muhasebe) | iyzico (TR) / Stripe (US): ad, e-posta, telefon, fatura adresi | silinmez (karar bekliyor) |
| `profile.account_termination` | kapatma nedeni (vefat, bakım evi, diğer), isteyen `sub`, kapatılan ayarların önceki değeri | korunan kişi, hesap sahibi | hesabı kapatmak ve veriyi silmek | hukuki yükümlülük | — | silinmez |
| `profile.check_plan`, `event.check_call` | düzenli arama günleri, sonucu | korunan kişi | hatır sorma araması | sözleşme | operatör; Twilio | hizmet + 30 gün; arama kaydı olay gibi |
| `health.medical_summary` | hastalık, ilaç, alerji, kan grubu (şifreli) | korunan kişi | olayda 112'ye bildirmek | açık rıza | yalnız olayı üstlenen operatör; 112 (sözlü) | aile silene ya da hizmet + 30 güne kadar |
| `health.vital_sample`, `health.vital_daily`, `health.vital_baseline`, `health.vital_profile`, `health.vital_alert`, `health.vital_review`, `health.vital_silence` | nabız, SpO₂, cilt sıcaklığı ve türevleri (özellik kapalı) | korunan kişi | değer uyarısı | açık rıza | operatör (açık olayda), aile (haftalık eğilim) | 30 gün / 13 ay; hesap kapatılınca + 30 gün |
| `signal.signal` | düşme, SOS, hareket, pil, konum, nabız | korunan kişi | acil durumu algılamak | sözleşme; konum ve sağlık: açık rıza | operatör | 400 gün; konum 30 gün |
| `signal.daily_summary` | adım ve nabız özeti | korunan kişi | günlük özet, öğrenme | açık rıza | aile üyeleri | 400 gün |
| `device.device`, `device.vendor_link`, `device.pendant_maintenance`, `device.work_order` | cihaz adı, numarası, push token'ı, üretici hesap bağı (şifreli) | korunan kişi | cihazla haberleşmek, bakım | sözleşme | FCM / APNs; bağlı cihazın üreticisi | hizmet + 30 gün (ad, numara, token boşaltılır) |
| `event.event`, `event.transition`, `event.assignment`, `event.device_prompt`, `event.voice_screening`, `event.false_alarm`, `event.family_feedback`, `event.dispatch`, `event.dispatch_update` | olay türü, zamanlar, konum, operatör notu, sesli cevap sonucu, 112 süreci (vaka no, hastane, söylenen yer), aileye bırakılan özet, sistem notu kodları | korunan kişi, personel | acil müdahale ve kanıtı | sözleşme; hukuki yükümlülük / hakkın tesisi | operatör, aile üyeleri, 112 (sözlü) | silinmez (karar bekliyor) |
| `chain.chain_run`, `chain.chain_step` | aranan sıra, sonuç, değerlendirme, durum soruları, 112'ye söylenen yer, not | korunan kişi, aranacak kişi, personel | müdahale adımları | aynı | operatör, amir | olay gibi |
| `telephony.call`, `telephony.inbound_call` | arama zamanı, sonucu, süre, ses kaydı referansı; geri arama için arayanın numarası (şifreli) ve aday kişi kimlikleri | korunan kişi, aranacak kişi, personel | arama ve kanıtı | hukuki yükümlülük / hakkın tesisi | Twilio; ses kaydı S3 / OBS | olay gibi; ses kaydı 365 gün; arayan numarası ve adaylar en çok 24 saat |
| `event.protection_state`, `event.coverage_state`, `event.coverage_history`, `event.coverage_gap`, `event.charging_plan`, `event.threshold` | koruma durumu, uyku ve şarj penceresi | korunan kişi | koruma boşluğunu bulmak | sözleşme | operatör, aile üyeleri | hizmet süresince (S-5) |
| `notify.push_target` | `sub`, push token'ı | hesap sahibi, aile üyesi | bildirim | sözleşme | FCM / APNs | sağlayıcı geçersiz dedikçe |
| `notify.notification`, `event.outbox`, `event.outbox_side`, `event.outbox_dlq` | mesaj kodu ve değişkenleri (görünen ad, aranacak kişinin adı), alıcı kimliği; numara ve hazır metin yok | hepsi | iletim ve yeniden deneme | sözleşme | FCM / APNs, Twilio (SMS) | 365 gün; işlenmiş outbox 7 gün |
| `audit.log` | kim, neyi, ne zaman; kimlikler ve sayılar (ad, numara, sağlık yok) | hepsi | hesap verebilirlik | hukuki yükümlülük | — | silinmez (karar bekliyor) |
| `identity.operator`, `identity.web_push_subscription`, `event.supervisor_alert`, `event.supervisor_flag`, `event.oncall_call` | `sub`, ad, durum, tarayıcı aboneliği, nöbet telefonu (şifreli); olayı açılamayan alarmda korunan kişinin kimliği | personel, korunan kişi | vardiya, uyarı, nöbetçiyi aramak | sözleşme (iş) | tarayıcı push hizmeti; Twilio (nöbet araması) | görev süresince (ayrılan amir numarasını önce kaldırır); kişi kimliği hesap silinince boşalır |

## 2. Kişisel veri içermeyen tablolar

`chain.procedure_template`, `device.device_model`, `device.partner_delivery`, `device.partner_latency`,
`device.partner_status`, `event.outbox_lease`, `identity.jwks_cache` (kimlik sunucusunun açık anahtarları).

## 3. Veritabanı dışında

| Yer | Veri | Saklama |
| --- | --- | --- |
| Keycloak `consumers` (kendi sunucumuz) | ad, e-posta, telefon, parola özeti, giriş olayları | hesap silinene kadar; olaylar 90 gün |
| Keycloak `operations` | personel hesabı, OTP sırrı | görev süresince; olaylar 90 gün |
| Redis | SMS kodu özeti, hız sınırı, oturumsuz sayaçlar | dakikalar – 24 saat |
| S3 / OBS `recordings`, `backups` | görüşme kaydı; veritabanı yedeği | 365 gün; 35 gün |
| E-posta sunucusu (SMTP) | adres, doğrulama ve parola bağlantısı | sağlayıcıya göre |

## 4. Yurt dışına aktarım — karar bekliyor

Twilio, Google (FCM, Geocoding), Apple (APNs) ve Stripe yurt dışındadır (KVKK m.9: uygun güvence / standart sözleşme
gerekir). TR kurulumunda telefoninin yerel sağlayıcıya taşınması `docs/telefoni-tr.md`'dedir.

## Açık işler

| # | İş | Sahip |
| --- | --- | --- |
| E-1 | İşleme sebepleri ve aydınlatma / açık rıza metinleri (`F-WEB-KVKK-BODY`, `F-WEB-CONSENT-BODY`) | hukuk |
| E-2 | Yurt dışı aktarım güvenceleri; alıcılarla veri işleme sözleşmeleri | hukuk |
| E-3 | VERBİS kaydı (yükümlülük doğuyorsa) | ürün sahibi |
| E-4 | Rızanın geri alınması: bugün kayıt tutulur, veri akışını kesen kural kapalıdır (yönetim kurulu kararı) | ürün sahibi + hukuk |

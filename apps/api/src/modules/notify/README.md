# notify modülü (T-053, D-08, T-106)

- `policy.ts` — hangi geçişte hangi aile kodu, kodun teslim biçimi. Saf; tablo testi.
- `notify.service.ts` — planlama (outbox teslimi içinde, ağsız) ve arka plan dağıtımı (kira, yeniden deneme, yedekler),
  push hedefi kaydı, teslim onayı, SMS ve sesli arama raporu.
- `owner-contacts.ts` — hesap sahibinin doğrulanmış telefonu (Keycloak; gönderim anında okunur, saklanmaz).
- `fcm-client.ts` — FCM HTTP v1 (bağımlılıksız). Kişinin cihazlarına push `device/device-push.ts` üzerinden.
- `notify.controller.ts` — `/v1/me/push-target`, `/v1/notifications/{id}/ack`, `/v1/webhooks/notify/{sms,voice,voice-repeat}`.

Dağıtım iki bağımsız hatta yürür: hesap sahibi satırları (numara Keycloak'tan, en çok 1,5 sn beklenir) ayrı hattadır;
Keycloak yanıt vermezken yakınların SMS'i ve araması gecikmez. Satır gönderilmeden hemen önce kirası yenilenir, başka
API örneği aldıysa gönderilmez.

## Teslim sınıfları

| Sınıf        | Kodlar                                                               | Push              | SMS                                                       | Sesli arama                                  |
| ------------ | -------------------------------------------------------------------- | ----------------- | --------------------------------------------------------- | -------------------------------------------- |
| Acil         | F-EVT-FALL, F-EVT-SOS, F-EVT-112, F-EVT-UNREACHABLE, F-EVT-EMERGENCY | tüm aile          | tüm yakınlar + rehberde yoksa hesap sahibi                | 1. yakın; rehber boşsa sahip                 |
| Operatör yok | F-NO-OPERATOR (eski V-NO-OPERATOR)                                   | tüm aile          | acil gibi                                                 | 1. yakın; onaylamazsa sıradaki, en son sahip |
| Bilgi        | varsayılan                                                           | tüm aile          | 10 sn'de onay yoksa 1. yakın; rehber boşsa sahip          | yok                                          |
| İyi sonuç    | F-EVT-RESOLVED, F-EVT-FALSE                                          | tüm aile          | olayı SMS ya da aramayla öğrenen herkes; yoksa Bilgi gibi | yok                                          |
| Akış         | F-EVT-OK, F-DAILY …                                                  | tüm aile          | yok                                                       | yok                                          |
| Sahip        | `F-SUB-*`, `F-CANCEL-CONFIRM*`, `F-SETUP-INCOMPLETE`                 | sahibin cihazları | yalnız sahip                                              | yok                                          |
| Yaşlıya ses  | V-COVERAGE-NONE                                                      | yok               | yok                                                       | yaşlının numarası (tuş istenmez)             |

**Kapanış sonucu** (docs/07 S5.10). Yalnız operatörün kapattığı gerçek olayda; 112 süreci açıldıysa yinelenmez.
Hareketsizlik ve "saat takılı değil"de aileye kuyruk haberi gittiyse (`told`) sonucu da gider. İyi sonuç,
kişinin başka açık P1/P2 olayı varsa gönderilmez (`skipped`, `newer-alarm`).

**Sesli arama onayı.** Telesekreter ve operatör anonsu da aramayı "açar"; bu yüzden aile aramasında teslim yalnız
tuşla olur (1 duydum, 2 tekrar). Telesekreter algılama (`AnsweredBy`), cevapsız, meşgul ya da tuşsuz biten aramada
sıradaki yakın hemen, hiç sonuç gelmezse 60 sn'de aranır; açan kişiye mesajı dinlemesi için 60 sn daha tanınır. Olay
üstlenilince ya da kapanınca F-NO-OPERATOR'ın bekleyen satırları gönderilmez (`skipped`, `taken-over`). Sonuçlar
webhook'la gelir: `CPAAS_WEBHOOK_BASE` yoksa zincir kurulmaz, üretimde API açılmaz.

**Aileye ulaşılamadı.** Acil bildirimde "ulaştı" yalnız kanıtla sayılır: push'ta uygulama onayı, SMS'te teslim raporu,
aramada tuş. Alıcı yoksa ya da bütün kanallar başarısızsa hemen, "gönderildi" kalıp 60 sn'de hiçbiri teslim olmadıysa
taramayla `event.family_unreachable_at` yazılır (konsol metni O-NOTE-FAMILY-UNREACHABLE) ve denetime
`notify.undeliverable` düşer. Teslim sonradan gelirse işaret boşalır (`notify.reached_late`). İki değişimde de
`event.updated` yayınlanır (`FAMILY_UNREACHABLE`, `FAMILY_REACHED`). Sahip bildiriminde yalnız denetim.

Satırlarda metin ve telefon numarası yok; metin gönderim anında katalogdan, SMS ve ses için kanala özel metin
(`sms`, `voice`). Adres hiçbir kanala yazılmaz (`docs/security/aktarim-envanteri.md`). Log'a kod ve kimlik dışında bir
şey yazılmaz.

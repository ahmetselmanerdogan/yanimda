# notify modülü (T-053, D-08, T-106)

- `policy.ts` — hangi geçişte hangi aile kodu, kodun teslim biçimi. Saf; tablo testi.
- `notify.service.ts` — planlama (outbox teslimi içinde, ağsız) ve arka plan dağıtımı (kira, yeniden deneme, yedekler),
  push hedefi kaydı, teslim onayı, SMS ve sesli arama raporu.
- `owner-contacts.ts` — hesap sahibinin doğrulanmış telefonu (Keycloak; gönderim anında okunur, saklanmaz).
- `fcm-client.ts` — FCM HTTP v1 (bağımlılıksız). Kişinin cihazlarına push `device/device-push.ts` üzerinden.
- `notify.controller.ts` — `/v1/me/push-target`, `/v1/notifications/{id}/ack`, `/v1/webhooks/notify/{sms,voice,voice-repeat}`.

## Teslim sınıfları

| Sınıf        | Kodlar                                         | Push              | SMS                                              | Sesli arama                                                            |
| ------------ | ---------------------------------------------- | ----------------- | ------------------------------------------------ | ---------------------------------------------------------------------- |
| Acil         | F-EVT-FALL, F-EVT-SOS, F-EVT-112               | tüm aile          | tüm yakınlar + rehberde yoksa hesap sahibi       | 1. yakın; rehber boşsa sahip                                           |
| Operatör yok | F-NO-OPERATOR (eski V-NO-OPERATOR)             | tüm aile          | acil gibi                                        | 1. yakın; açmazsa (60 sn ya da meşgul/cevapsız) sıradaki, en son sahip |
| Bilgi        | varsayılan                                     | tüm aile          | 10 sn'de onay yoksa 1. yakın; rehber boşsa sahip | yok                                                                    |
| Akış         | F-EVT-OK, F-DAILY …                            | tüm aile          | yok                                              | yok                                                                    |
| Sahip        | F-SUB-_, F-CANCEL-CONFIRM_, F-SETUP-INCOMPLETE | sahibin cihazları | yalnız sahip                                     | yok                                                                    |
| Yaşlıya ses  | V-COVERAGE-NONE                                | yok               | yok                                              | yaşlının numarası                                                      |

Acil bildirim hiçbir alıcıya ulaşmadıysa `event.family_unreachable_at` yazılır (konsol metni O-NOTE-FAMILY-UNREACHABLE)
ve denetime `notify.undeliverable` düşer; sahip bildiriminde yalnız denetim.

Satırlarda metin ve telefon numarası yok; metin gönderim anında katalogdan, SMS ve ses için kanala özel metin
(`sms`, `voice`). Adres hiçbir kanala yazılmaz (`docs/security/aktarim-envanteri.md`). Log'a kod ve kimlik dışında bir
şey yazılmaz.

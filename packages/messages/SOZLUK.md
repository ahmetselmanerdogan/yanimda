# Sözlük

`tr.json` metinlerinde aynı şeye hep aynı ad verilir. Yeni metin yazmadan önce bu sayfaya bakın. Kuralların çoğunu
`apps/api/test/catalog-language.spec.ts` denetler.

| Kavram                          | Yaşlıya ve aileye              | Yazmayın                                                 | Konsolda        |
| ------------------------------- | ------------------------------ | -------------------------------------------------------- | --------------- |
| Yardım isteme                   | yardım düğmesi, yardım çağrısı | SOS, buton, alarm                                        | SOS             |
| Nabız, oksijen, sıcaklık değeri | ölçüm                          | okuma, değer, sinyal                                     | ölçüm           |
| Hizmetin çalışması              | koruma ("Koruma durdu")        | kapsama, güvende, "sizi koruyor" (yalnız telefon varken) | kapsama         |
| Aile üyesi çağırma              | davet kodu (10 karakter)       | eşleştirme kodu                                          | davet           |
| Telefonu kişiye bağlama         | eşleştirme kodu (6 hane)       | davet kodu                                               | eşleştirme kodu |
| Arayan insan                    | operatörümüz                   | merkezimiz, ekibimiz, sistem                             | operatör        |
| 112'nin gönderdiği              | 112 ekibi                      | ambulans (doğrulanmadan)                                 | 112 ekibi       |
| Yeniden yapma                   | yeniden deneyin                | tekrar deneyin                                           | yeniden deneyin |
| Yaşlının kendisi                | {name}, kendisi, yakınınız     | yaşlı, hasta, kullanıcı, abone                           | kişi            |

## Kurallar

1. **Yalnız bilineni söyleyin.** Olay kuyruğa düştüğünde operatör henüz aramamıştır: "Operatörümüz şimdi kendisini
   arayacak." 112 arandığında ekip yola çıkmamış olabilir: "112'yi aradı ve ekip istedi." Kişi düğmeye dokunduysa
   "iyi" değil, "İyiyim dedi".
2. **Çıkış yolu gösterin.** Koruma, bağlantı ya da hizmet yoksa metin "Acil durumda 112'yi arayın." ile biter.
   Yalnız telefon korurken düşme algılamanın kapalı olduğu söylenir.
3. **Ada ek getirmeyin.** "{name}'ın pili" her adda yanlış okunur. "{name}: saatin pili …" ya da "{name} için …" yazın.
4. **Kısa cümle, bir istek.** Tek cümlede iki soru sormayın. Tıbbi hüküm, garanti ve İngilizce söz yok.
5. **Alan adı göstermeyin.** Hata metninde ekrandaki ad yazılır: "Yatış ve kalkış saati gerekli".
6. **Süreler değişkendir** (`{hours}`, `{min}`), metne gömülmez.

## Kanallar

| Alan     | Ne zaman                                    | Biçim                                                                                    |
| -------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `text`   | push, ekran; başka alan yoksa her kanal     |                                                                                          |
| `sms`    | aynı bildirimin SMS'i                       | "Yanımda:" ile başlar; tek parça (Türkçe harfle 70 karakter), en çok 2 (134)             |
| `voice`  | aynı bildirimin sesli araması               | "Yanımda acil yardım servisinden arıyoruz." + ana cümle + "Tekrar ediyorum:" + ana cümle |
| `action` | düğme metni                                 | bir ya da iki kelime                                                                     |
| `dev`    | yalnız geliştirme ve sahte sağlayıcı ekranı | `true`; dil denetimine girmez                                                            |

Adres, telefon, sağlık bilgisi ve teşhis SMS, push ve ses metnine girmez (`docs/security/aktarim-envanteri.md`).
Var olan metni değiştirince istemci depolarında `scripts/sync-shared.sh` çalıştırılır; saat ve telefon metinleri
cihaz yapılandırmasıyla da gider, aile uygulaması gömülü kopyayı kullanır (yeni sürüm gerekir).

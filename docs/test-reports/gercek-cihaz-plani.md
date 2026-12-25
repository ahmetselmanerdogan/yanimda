# Gerçek cihaz deneme planı

Tarih: 25 Aralık 2026. Kapsam: Galaxy Watch, Android telefon, iPhone, aile uygulaması, operatör konsolu.

Amaç, gerçek cihazda hiç denenmemiş davranışları kanıtlamak ve ilk aboneye geçilip geçilmeyeceğine karar vermek.
Emülatör ölçümü ayrı belgededir: [e2e-protokol.md](e2e-protokol.md).

## Kısa bakış

| Aşama | Ne kanıtlanır                                          | Gereken                    | Kişi zamanı (kaba tahmin) |
| ----- | ------------------------------------------------------ | -------------------------- | ------------------------- |
| 0     | Cihazlar, hesaplar ve güvenlik önlemleri hazır         | Satın alma, hesap açma     | 1–2 hafta (bekleme dahil) |
| 1     | Saat, telefon ve sunucu birbirini görüyor              | Bu bilgisayar ve USB kablo | 1 gün                     |
| 2     | Aynısı internet üzerinden, her uygulamada çalışıyor    | Deneme sunucusu            | 2 gün                     |
| 3     | Yardım, düşme ve hareketsizlik doğru işliyor           | Aşama 2                    | 2 gün                     |
| 4     | Bağlantı kopunca kişi çaresiz kalmıyor                 | Aşama 2                    | 1 gün                     |
| 5     | Operatör gerçekten arıyor, aile haber alıyor           | Telefon hizmeti hesabı     | 1–2 gün                   |
| 6     | Saat gerçek düşmeyi yakalıyor                          | Minder, iki kişi           | yarım gün                 |
| 7     | Cihazlar günlük kullanımda uyumuyor, pil yetiyor       | 3 gönüllü                  | 7 gün takma               |
| 8     | Karar: ilk aboneye geçilir ya da düzeltilip yinelenir | Bütün sonuçlar             | yarım gün                 |

Bir aşamanın **zorunlu** maddeleri geçmeden sonrakine geçilmez. Aşama 1 hemen başlayabilir: sunucu, alan adı ve telefon
hesabı istemez.

## Güvenlik kuralları

Denemeden önce herkes okur.

1. **112 hiçbir denemede aranmaz.** Konsolda 112 adımı elle işaretlenir, telefon açılmaz. Uygulamadaki "112'yi ara" yalnız
   çevirme ekranını açar; ekran görülünce kapatılır.
2. **Samsung'un kendi acil durum özelliği ayrıca çalışır.** Saatin düşme algılaması açılınca Samsung da kendi SOS'unu
   gönderir ve bir acil kişi ister. Galaxy Wearable → Saat ayarları → Güvenlik ve acil durum bölümünde:
   - Acil kişi olarak yalnız deneme telefonu yazılır.
   - Acil arama seçeneği varsa kapatılır. Kapatılamıyorsa numara deneme telefonu yapılır; o da olmuyorsa Aşama 6 yapılmaz.
   - Yan tuşla SOS kapatılır (saatte ve telefonda).
3. **Gerçek yaşlı katılmaz.** Aşama 7'ye kadar yalnız ekip, Aşama 7'de bilgilendirilmiş gönüllüler. Kimse güvenliği için bu
   sisteme bel bağlamaz.
4. Kişi adı "Lab 1", "Lab 2" gibi takma addır. Yakın olarak yalnız denemeyi bilen kişilerin numarası girilir: sistem onlara
   gerçekten SMS ve sesli arama gönderir.
5. Düşme denemesi minder üzerinde, yanında ikinci kişiyle yapılır.

## Aşama 0 — Hazırlık

### Cihazlar

| Cihaz                               | Adet | Neden                                                                                              |
| ----------------------------------- | ---- | -------------------------------------------------------------------------------------------------- |
| Galaxy Watch (Watch7 ya da yenisi)  | 2    | Asıl ürün; biri denenirken öteki takılı kalır                                                      |
| Samsung Galaxy A serisi, Android 14+ | 1    | Yaşlılarda en olası telefon                                                                        |
| Xiaomi ya da Oppo telefon           | 1    | Uygulamaları arka planda en çok kapatan üreticiler                                                 |
| iPhone                              | 1    | iPhone kullanan yaşlı ve aile. Galaxy Watch iPhone'a bağlanmaz; iPhone tek başına denenir          |
| Aile telefonu (Android ya da iPhone) | 1    | Aile bildirimleri                                                                                  |
| SIM kart                            | 4    | Yaşlı, aile, ikinci yakın ve "merkez" rolündeki telefon                                            |

**Hatlı (LTE) saat şimdi alınmasın.** Türkiye'deki destek belirsiz: Samsung topluluğundaki kullanıcılar Türkiye'de satılan
saatlerde eSIM olmadığını yazıyor, bir rehber ise Turkcell'in Galaxy Watch Ultra desteğini duyurduğunu söylüyor. Önce
operatöre model numarasıyla yazılı sorun. Destek çıkarsa hatlı saat maddeleri (4.4) o zaman eklenir.

### Hesaplar

| Hesap                              | Hangi aşama | Olmazsa ne denenemez                                                                       |
| ---------------------------------- | ----------- | ------------------------------------------------------------------------------------------ |
| Google Firebase                    | 2           | Android'de sunucudan soru, çaldırma, uyandırma; aile bildirimi                             |
| Apple Developer (ücretli üyelik)   | 2           | iPhone'a kurulum: uygulama push ve sağlık yetkileri istiyor                                |
| Sunucu ve alan adı (HTTPS)         | 2           | Cihazların bilgisayardan bağımsız çalışması                                                |
| Telefon ve SMS sağlayıcısı         | 5           | Operatör araması, sesli bildirim, SMS                                                      |

### Kim ne yapar

- **Siz:** cihaz ve SIM alımı, hesapların açılması, gönüllüler, son karar.
- **Claude:** yazılımın derlenip kurulması, kayıtların izlenmesi, sürelerin ölçülmesi, bulunan hataların düzeltilmesi.
- **Ekipten iki kişi:** biri yaşlı rolünde cihazları kullanır, öteki operatör ve aile ekranlarına bakar.

### Deneme sunucusu için bilinen engel

Canlı ayarıyla (`NODE_ENV=production`) kurulan sunucu, hukuk metinleri ve fiyat taslakken **yeni kişi kaydını kapatır**.
Hazır dağıtım dosyaları bu ayarı sabit yazıyor. Deneme sunucusu ayrı bir ayar dosyasıyla açılmalı:

- `NODE_ENV=staging`, `SIMULATOR_ENABLED=false`, `SIGNUP_DEV_CODE=off`, `LIVE_MODE=off`
- `ADMIN_TOKEN` tanımsız; `DEVICE_TOKEN_SECRET`, `SIGNUP_TOKEN_SECRET`, `FIELD_ENC_KEYS` dolu
- Sahte ödeme kullanılacaksa `FAKE_PAYMENT_SECRET` dolu

Bu dosya henüz yok; Aşama 2'den önce yazılacak.

## Aşama 1 — Masada, kabloyla

Sunucu bu bilgisayarda çalışır, Android telefon USB ile bağlanır. Saat, telefon üzerinden konuşur.

1. Saati Galaxy Wearable ile telefona eşleyin. Saate ekran kilidi koymayın (kilitli hali 7.4'te denenir).
2. Telefonda geliştirici seçeneklerini ve USB hata ayıklamayı açın, kabloyu takın, çıkan izni onaylayın.
3. Saatte Ayarlar → Saat hakkında → Yazılım bilgileri → Yazılım sürümüne 5 kez dokunun. Geliştirici seçeneklerinde ADB hata
   ayıklamayı ve kablosuz hata ayıklamayı açın. Saat ve bilgisayar aynı Wi-Fi'da olmalı.
4. "Telefon ve saat hazır" deyin; kurulumu ve sunucuyu Claude yapar (komutlar Ek A'da).

| No  | Deneme                                                | Beklenen                                                              | Zorunlu |
| --- | ----------------------------------------------------- | --------------------------------------------------------------------- | ------- |
| 1.1 | Telefonu davet koduyla eşleyin, sihirbazı bitirin     | "Hazırsınız"; eksik izin kartı yok                                    | Evet    |
| 1.2 | Sihirbazda "Kontrol et" ile saati bağlayın            | "Saatiniz bağlı."; saatte "Korunuyor"                                 | Evet    |
| 1.3 | Saatte YARDIM'ı 3 sn basılı tutun                     | "Yardım çağrılıyor", ardından "Yardım isteğiniz ulaştı"; konsolda SOS | Evet    |
| 1.4 | Telefonda YARDIM'ı 3 sn basılı tutun                  | Konsolda SOS                                                          | Evet    |
| 1.5 | Saatin test menüsünden "Sahte düşme"                  | Ton, titreşim, "Düşmüş olabilirsiniz"; 60 sn sonra konsolda düşme     | Evet    |
| 1.6 | Aynısını yapıp "İyiyim"e dokunun (ilk 2 sn sayılmaz)  | "İyi olduğunuzu ilettik"; olay kapanır, operatöre düşmez              | Evet    |
| 1.7 | YARDIM'a 1 sn basıp bırakın                           | Hiçbir şey gönderilmez                                                | Evet    |

Test menüsü yalnız deneme derlemesinde vardır: saatin ana ekranındaki durum yazısı 5 sn basılı tutulur.

**Geçiş ölçüsü:** 7 maddenin 7'si. 1.3 on kez yinelenir, onu da ulaşır.

## Aşama 2 — İnternet üzerinden kurulum

Deneme sunucusu açılır, dört uygulama onun adresiyle yeniden derlenir. Kurulumu yaşlı rolündeki kişi yardım almadan yapar;
takıldığı her ekran not edilir.

| No  | Deneme                                              | Beklenen                                                                     | Zorunlu |
| --- | --------------------------------------------------- | ---------------------------------------------------------------------------- | ------- |
| 2.1 | Aile uygulamasıyla hesap, kişi, iki yakın, davet    | Davet kodu çıkar; ana sayfada eksik kurulum kartı doğru                      | Evet    |
| 2.2 | Samsung telefon ve saat kurulumu                    | 1.1 ve 1.2 ile aynı                                                          | Evet    |
| 2.3 | Xiaomi / Oppo telefon kurulumu                      | Üreticinin pil ayarı adımı doğru ekranı açar                                 | Evet    |
| 2.4 | iPhone kurulumu                                     | İzinler tamam; konum "Her Zaman"                                             | Evet    |
| 2.5 | Saatte tüm izinler, arka plan konumu ve tam ekran   | Saatte izin uyarısı kalmaz                                                   | Evet    |
| 2.6 | Düşme algılamayı Galaxy Wearable'da "Her zaman" yapın | Ailede "Düşme algılamayı saatte açtım" onaylanınca kapsama tam görünür     | Evet    |
| 2.7 | Konsoldan "Çaldır", "Sor", "Konum iste"             | Saat ve telefon 30 sn çalar; soru ekranı açılır; konum gelir                 | Evet    |
| 2.8 | Ailede test çağrısı başlatın                        | Konsolda TEST; ailede "test tamamlandı"                                      | Evet    |

## Aşama 3 — Alarm davranışı

| No   | Deneme                                                         | Beklenen                                                                       | Zorunlu |
| ---- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------- |
| 3.1  | Saatten 20 SOS, telefon yanında                                | 20/20 ulaşır; %95'i 5 sn içinde                                                | Evet    |
| 3.2  | Android telefondan 20, iPhone'dan 20 SOS                       | Aynı ölçü                                                                      | Evet    |
| 3.3  | Saatten 20 sahte düşme, cevapsız                               | 20/20 tek olay; 60 sn'de operatörde                                            | Evet    |
| 3.4  | Düşme sorusunda "Yardım çağır"                                 | Süre beklenmeden SOS                                                           | Evet    |
| 3.5  | Saatin sorusuna telefondan "İyiyim"                            | Saatteki soru da kapanır; ikinci düşme gelmez                                  | Evet    |
| 3.6  | Saatin ekranı kapalıyken ve sinema / uyku modundayken düşme    | Ekran açılır, ton ve titreşim duyulur                                          | Evet    |
| 3.7  | Soru sesli okunuyor mu, 1 metreden anlaşılıyor mu              | Türkçe ses, 15 sn'de bir                                                       | Evet    |
| 3.8  | Titreyen elle YARDIM: hafif kaydırma, kısa kopma               | Sayaç sıfırlanmaz, SOS gider                                                   | Evet    |
| 3.9  | Eşik 20 dk iken saat takılı, 25 dk kıpırdamadan oturun         | Sessiz soru; 120 sn cevapsızsa hareketsizlik olayı. Soru bir kez sorulur       | Evet    |
| 3.10 | iPhone kilitliyken ve Odak açıkken sunucudan soru              | Bildirim Odak'ı aşar; sesli okuma yalnız uygulama açıkken                      | Evet    |
| 3.11 | Saat şarjdayken sarsın                                         | Düşme olayı açılmaz; YARDIM çalışır                                            | Evet    |
| 3.12 | Saati uygulamalar listesinden ve kilit üstünden YARDIM'la açın | Doğrudan yardım ekranı                                                         | Hayır   |

## Aşama 4 — Bağlantı kesilince

En tehlikeli bölüm: kişi, isteği ulaşmadığı hâlde ulaştı sanmamalı.

| No  | Deneme                                                                 | Beklenen                                                                                   | Zorunlu |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------- |
| 4.1 | Telefonda Wi-Fi ve mobil veri kapalı (arama hattı açık), telefondan SOS | 20 sn'de "ulaşmadı"; 5 sn geri sayım; merkez numarası kendiliğinden aranır                 | Evet    |
| 4.2 | Aynısı saatten                                                         | 20 sn'de saatte "Bağlantı yok", ayrı titreşim; telefon merkezi arar                        | Evet    |
| 4.3 | Telefon kapalı, saat Wi-Fi'da                                          | SOS saatin kendi Wi-Fi'ından ulaşır                                                        | Evet    |
| 4.4 | (Yalnız hatlı saat) telefon uzakta ya da internetsiz                   | SOS hücreselden gider; gitmezse saat merkezi kendisi arar                                  | Hayır   |
| 4.5 | iPhone uçak modunda SOS                                                | 20 sn'de "ulaşmadı" ekranı, "Operatörü ara" ve "112'yi ara" düğmeleri; kendiliğinden arama yok | Evet    |
| 4.6 | 4.1, 4.2 ve 4.5'ten sonra bağlantıyı açın                              | Bekleyen SOS kendiliğinden gider; konsolda tek olay; ekran "ulaştı"ya döner                | Evet    |
| 4.7 | Uçak modunda 10 karışık sinyal, sonra SOS, sonra bağlantı              | SOS önce varır; hiçbiri kaybolmaz, çiftlenmez                                              | Evet    |
| 4.8 | Merkez numarası açılmıyor (telefon kapalı)                             | Yedek numara düğmesi çıkar; açılan / açılmayan arama doğru ayırt edilir mi, süresi yazılır | Evet    |
| 4.9 | "Vazgeç"e basın, sonra "İsteği geri çek"                               | Arama başlamaz; istek onaydan sonra geri çekilir                                           | Hayır   |

4.8 özellikle ölçülmeli: Android karşı tarafın telefonu açtığını bildirmez, uygulama 20 sn'den kısa aramayı "açılmadı" sayar. Bu
eşik hiç gerçek hatta denenmedi.

## Aşama 5 — Operatör ve aile

Telefon sağlayıcısının deneme hesabı ve merkez numarası gerekir.

| No   | Deneme                                                 | Beklenen                                                                     | Zorunlu |
| ---- | ------------------------------------------------------ | ---------------------------------------------------------------------------- | ------- |
| 5.1  | SOS'tan sonra operatör konsoldan kişiyi arar           | İki yönlü ses; telefonda hoparlör ve en yüksek ses kendiliğinden açılır      | Evet    |
| 5.2  | Kişi 3 metre uzakta konuşur                            | Operatör anlar                                                               | Evet    |
| 5.3  | Operatör ararken saat                                  | "Yanımda arıyor. Telefonunuzu açın."                                         | Evet    |
| 5.4  | Uçtan uca bir SOS: arama, yakın, 112 adımı elle, kapanış | Her adım konsolda; aileye olay, 112 ve sonuç bildirimi sırayla ve bir kez    | Evet    |
| 5.5  | Aile uygulaması kapalıyken SOS                         | Bildirim gelir; dokununca olay ekranı açılır                                 | Evet    |
| 5.6  | Ailenin telefonunda internet yok                       | SMS ve sesli arama gelir; 1 ile onaylanır                                    | Evet    |
| 5.7  | Birinci yakının telesekreteri açılır                   | "Ulaşıldı" sayılmaz, sıradaki yakın aranır                                   | Evet    |
| 5.8  | Olayı kimse üstlenmez                                  | 90 sn'de amir, 180 sn'de aile uyarılır                                       | Evet    |
| 5.9  | Kişi merkez numarasını kendisi arar                    | Konsol çalar ve kişiyi tanır; SOS olayı açılır                               | Evet    |
| 5.10 | Operatör görüşürken amir panosunu açar                 | Ses kesilmez                                                                 | Evet    |

## Aşama 6 — Gerçek düşme

Önce Samsung ayarları yeniden denetlenir (güvenlik kuralı 2). Saat takılı, gevşek değil; minder en az 20 cm.

1. **Ön deneme (3 düşme).** Önce Samsung'un düşme ayarı kapalıyken, sonra "Her zaman" iken. Samsung'un belgesi, ayar kapalıyken
   düşme bilgisinin başka uygulamalara gelip gelmediğini söylemiyor; bunu biz öğreneceğiz.
2. **20 düşme:** 5 öne, 5 arkaya, 5 yana, 5 yavaş kayma (sandalyeden). Düşen kişi en az 10 sn hareketsiz kalır.
3. **20 günlük hareket:** alkış, masaya vurma, hızlı oturma, yatağa uzanma, saati masaya bırakma.

| Ölçü                                         | Sınır                            |
| -------------------------------------------- | -------------------------------- |
| Gerçek düşmede soru açılması                 | 20'de en az 15 (%75)             |
| Günlük harekette yanlış soru                 | 20'de en çok 1                   |
| Düşme anından sorunun açılmasına kadar geçen | Yazılır; henüz hedef yok         |
| Samsung ve Yanımda uyarıları üst üste gelirse | "İyiyim" düğmesi görülüp basılır |

%75, projenin bilekten algılayan cihazlar için koyduğu sınırdır (docs/07 S2.6). Tutmazsa ürün "düşme algılar" diye
**satılmaz**; yardım düğmesi ve hareketsizlik korumasıyla anlatılır.

## Aşama 7 — Günlük kullanım

Üç gönüllü cihazları 7 gün takar. Biri iPhone kullanır (saatsiz).

| No   | Deneme                                               | Beklenen                                                          | Zorunlu |
| ---- | ---------------------------------------------------- | ----------------------------------------------------------------- | ------- |
| 7.1  | 24 saat pil                                          | Uygulamanın payı saatte ve telefonda %10'un altında               | Evet    |
| 7.2  | 7 gün takma                                          | Cihaz başına en çok 1 yanlış alarm; sunucuda açıklanamayan kopma yok | Evet    |
| 7.3  | Gece telefon 6 saat masada, sonra saatten SOS        | 5 sn içinde ulaşır                                                | Evet    |
| 7.4  | Saati ve telefonu kapatıp açın, kilidi açmadan bekleyin | "Korumayı başlatmak için kilidi açın"; açılınca koruma başlar    | Evet    |
| 7.5  | Saat yeniden başladıktan sonra minderde düşme        | Yine algılanır                                                    | Evet    |
| 7.6  | Uygulamayı son uygulamalardan kaydırıp kapatın       | Koruma bildirimi 1 dk içinde döner (iki Android telefonda da)     | Evet    |
| 7.7  | Saati çıkarın                                        | 30 sn'de telefonda uyarı; 2 saatte hatırlatma                     | Evet    |
| 7.8  | iPhone 1 saat kullanılmadan dursun                   | Sunucu uyandırır; canlılık sürer, ne sıklıkta olduğu yazılır      | Evet    |
| 7.9  | Saati şarja takıp %80'den sonra çıkarın              | "Şarj tamam"; çıkarınca koruma sürer                              | Evet    |
| 7.10 | Aile saati kaldırır, sonra yeniden ekler             | Saat bunu söyler; yeniden ekleyince kendiliğinden döner           | Hayır   |

## Aşama 8 — Karar

**İlk aboneye geçilir:** bütün zorunlu maddeler geçti; kaybolan alarm yok; düzeltilen hatalardan sonra ilgili aşama yeniden
koşuldu.

**Durdurup düzeltilir**, şunlardan biri bile olursa:

- Basılan bir SOS sunucuya hiç ulaşmadı ve kişi ekranda uyarılmadı.
- Ekran "ulaştı" dedi ama konsolda olay yok.
- Bir cihaz, kimse fark etmeden 15 dakikadan uzun korumasız kaldı.
- Bir cihaz kendiliğinden 112'yi aradı.

Bu aşama geçse bile ilk aboneden önce 112 protokolü, hukuk metinleri, gece kadrosu ve ikinci sunucu ayrıca gerekir. Sonraki
adım, 65 yaş üstü 5 kişi ve 5 aile üyesiyle kullanım denemesidir (T-082).

## Kayıt

Her aşama için bu klasöre `YYYY-AA-GG-gercek-cihaz-asama-N.md` yazılır: yazılım sürümü (commit), cihaz modeli ve işletim
sistemi sürümü, madde sonuçları (geçti / kaldı / yapılamadı), ölçülen süreler, sorunlar. Gerçek ad, numara ve konum yazılmaz.

## Ek A — Claude'un çalıştıracağı komutlar

Aşama 1, ana repo kökünden:

```bash
STACK_API_PORT=3300 pnpm --filter @yanimda/api stack:local
~/Library/Android/sdk/platform-tools/adb reverse tcp:3300 tcp:3300
```

Android ve saat (aynı imza: ikisi de bu bilgisayarın debug anahtarıyla derlenir):

```bash
cd ../yanimda-android && ./gradlew :phone:installDebug -PyanimdaApi=http://localhost:3300/v1/
cd ../yanimda-wear && ./gradlew :watch:assembleDebug
adb pair <saat-ip>:<eşleme-portu>
adb connect <saat-ip>:<bağlantı-portu>
adb -s <saat-ip>:<bağlantı-portu> install -r watch/build/outputs/apk/debug/watch-debug.apk
```

Aşama 1'de saatin kendi yolu yoktur (adres yalnız telefonda geçerli); 4.3 bu yüzden Aşama 2'den sonradır.

Ulaşma süresi (cihazın basış anından sunucunun kaydına; cihaz saatleri otomatik ayarda olmalı):

```sql
SELECT device_id, kind, count(*) AS adet,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM received_at - time)) AS p50_sn,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM received_at - time)) AS p95_sn,
       max(extract(epoch FROM received_at - time)) AS en_uzun_sn
FROM signal.signal
WHERE kind IN ('SOS', 'FALL') AND received_at > now() - interval '1 day'
GROUP BY device_id, kind;
```

Minder denemesinden önce saatte yazılımla düşme üretmek için Samsung'un komutları. Belge bunları emülatör için anlatıyor; gerçek
saatte çalışmayabilir:

```bash
adb shell am broadcast -a "whs.USE_SYNTHETIC_PROVIDERS" com.google.android.wearable.healthservices
adb shell am broadcast -a "whs.FALL_OVER" com.google.android.wearable.healthservices
adb shell am broadcast -a "whs.USE_SENSOR_PROVIDERS" com.google.android.wearable.healthservices
```

Son komut gerçek algılayıcılara döndürür; unutulursa saat gerçek düşmeyi görmez.

## Kaynaklar

- [Samsung: düşme olayını izleme](https://developer.samsung.com/health/blog/en/events-monitoring)
- [Samsung ABD: düşme algılama ayarı](https://www.samsung.com/us/support/answer/ANS00087244),
  [Samsung Avustralya](https://www.samsung.com/au/support/mobile-devices/activate-hard-fall-detection/)
- [Samsung: saati Wi-Fi ile bağlama](https://developer.samsung.com/sdp/blog/en/2024/04/30/connect-galaxy-watch-to-android-studio-over-wi-fi)
- [Samsung topluluğu: Türkiye'de eSIM](https://community.samsung.com/tr/conversations/Giyilebilir-Cihazlar/Galaxy-watch-7-eSIM/r2_17953451),
  [Galaxy Watch Ultra eSIM rehberi](https://mybestsim.com/tr/samsung-galaxy-watch-ultra-lte-esim-rehberi-2026/)

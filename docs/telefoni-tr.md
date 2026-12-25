# Telefoni — Türkiye numarası, SIP trunk, gelen SOS ve 112 (T-051 kalan, T-052)

E-05. Bu belge yapılandırmayı, gelen SOS aramalarının yönlendirmesini ve 112 masa hattı prosedürünü anlatır.
Kodun yaptığı ile gerçek hesap gerektiren işler ayrı başlıklarda. Konsol metinleri `packages/messages/tr.json`'da
(O-CALL-112-*, O-UI-INBOUND-*, V-INBOUND-WAIT, V-INBOUND-112).

## 1. Numara modeli

| Numara | Nerede | Not |
| --- | --- | --- |
| Servis gelen SOS numarası (ana) | `CPAAS_INBOUND_NUMBER` | Saatlerin ve telefon uygulamasının aradığı numara. 0850 önerilir (coğrafi değil, taşınabilir). |
| Yedek numara | `CPAAS_BACKUP_NUMBER` | Ana numara/trunk düşerse saat yapılandırmasında ikinci numara. |
| Giden arayan numara | `TWILIO_FROM_NUMBER` | Aranan kişinin ekranında görünen numara; ana numarayla aynı olabilir. |
| Masa sabit hattı | `CPAAS_AGENT_NUMBER` | Operatör masasındaki sabit hat. 112 buradan aranır; yazılım telefonu kapalıysa operatör ucu da budur. |
| 112, 183, 182 | `packages/rules/tr.yaml` → `numbers` | Resmi hatlar; CPaaS bunları aramaz. |

Biçim: ortam değişkenlerindeki tüm numaralar E.164 (`+90…`). API açılışta denetler (`numbers.ts`
`telephonyEnvProblems`): bozuk numara, bozuk BYOC kimliği ya da aralık dışı süreler varsa telefoni açılmaz ve hata
düzeltme önerisiyle yazılır (ör. `0212 000 00 00` → `+902120000000`). `COUNTRY_CODE=TR` iken TR dışı numara açılışta
uyarıdır (Twilio deneme hesabı ABD numarasıyla çalışır; kabul aramaları TR numarasından yapılmalı).

TR numara türleri (`trNumberKind`): cep `+905…`, coğrafi `+90[2-4]…` (444 hariç), coğrafi olmayan `+90850…`,
ücretsiz `+90800…` (yalnız gelen). Arayan numara SIP trunk'tan ulusal biçimde ya da `sip:` URI içinde gelebilir
(`sip:05321234567@…`); eşleştirmeden önce E.164'e çevrilir (`normalizePhone`).

## 2. Bağlantı seçenekleri

1. **Twilio TR numarası** (varsa): Twilio Console → Phone Numbers. TR numaraları düzenleyici paket (Regulatory Bundle)
   ister ve her zaman stokta değildir.
2. **Netgsm / Verimor SIP trunk → Twilio BYOC** (önerilen):
   - Sağlayıcıdan 0850 numara + SIP trunk (IP doğrulamalı) alınır.
   - Twilio: Voice → BYOC Trunks → yeni trunk; sağlayıcının SIP sunucusu "Origination" (giden) hedefi; Connection
     Policy'ye sağlayıcı IP'leri. Trunk SID'i (`BY…`) `TWILIO_BYOC_TRUNK_SID`'e.
   - Gelen: sağlayıcı DID'i Twilio SIP Domain'e yönlendirir (`<alan>.sip.twilio.com`); SIP Domain'in "Call Control"
     Voice URL'i aşağıdaki gelen SOS adresidir.
   - Giden: `TWILIO_BYOC_TRUNK_SID` verilince aranan bacak `<Number byoc>`, konferansa eklenen yakın, sesli bildirim
     ve masa hattı Calls API'de `Byoc` ile trunk'tan çıkar; yazılım telefonu (`client:`) bacakları Twilio içinde kalır.

## 3. Gelen SOS aramaları (T-051 kalan)

Twilio numarası / SIP Domain:

- Voice URL: `POST {CPAAS_WEBHOOK_BASE}/v1/webhooks/cpaas-inbound/call`
- Status callback: `POST {CPAAS_WEBHOOK_BASE}/v1/webhooks/cpaas-inbound/status`
- Voice Fallback URL ("Primary handler fails"): API'ye bağlı olmayan TwiML Bin (§6.2). Boş bırakılmaz: API cevap
  vermezse arayan yalnız hata sesi duyar.

Akış (`InboundService`):

1. Arayan "Bu görüşme kaydedilmektedir." duyar (V-CALL-RECORDED); görüşme iki kanallı kaydedilir, kayıt S3'e
   (`recordings/<ülke>/<olay>/inbound-<id>.mp3`, olay yoksa `recordings/<ülke>/inbound/<id>.mp3`).
2. Arayan rehberle ve saatlerin sesli numarasıyla eşleştirilir (T-102):

   | Arayan (`callerRole`) | Açık olay yok | Açık olay var |
   | --- | --- | --- |
   | Kişinin kendisi ya da saati (`ELDER`) | **SOS olayı açılır** (P1, cihaz sorusu yok, doğrudan kuyruk) | Operatörde yürüyorsa bağlanır. Kuyruktaysa ya da cihaz sorusundaysa P1 olur ve hemen kuyruğa girer |
   | Yakını, komşusu, anahtar sahibi (`CONTACT`, `NEIGHBOR`, `KEY_HOLDER`) | Olay açılmaz | Olaya bağlanır |
   | Eşleşmedi (boş) | Operatör kişiyi arar ve olayı elle açar (aşağıda) | |

   Numara **birden çok korunan kişinin kendi numarasıysa** (aynı ev hattını paylaşan eşler) kimin aradığı bilinmez: olay
   kendiliğinden açılmaz ve yükseltilmez. Yalnız birinin açık P1/P2 olayı varsa arama ona bağlanır. Operatör telefonda
   sorar, adayları `POST /v1/operator/persons/search {inboundId}` (arama metni vermeden) ile görür ve
   `POST /v1/events/manual` ile doğru kişiye olay açar.

   Olaya bağlı aramada önce **o olayı yürüten operatör** çalar (bağlıysa; molada olsa bile). Telefonu açan operatör,
   başkası yürütmüyorsa olayı da üstlenir. Olay açma hatası aramayı durdurmaz, bekleme turlarında yeniden denenir.
3. Sonra **bağlı ve Müsait** operatörler sırayla (`INBOUND_RING_SEC`, varsayılan 20 sn): amirler, molada/çevrim dışı
   olanlar, 90 sn'dir görülmeyenler ve aramada olanlar atlanır; açık olayı olmayan ve en uzun boşta kalan önce.
4. Kimse yoksa arama kuyruğa girer; arayan her turda V-INBOUND-WAIT duyar. Bir operatör Müsait olunca (ya da cevapsız
   operatörün `INBOUND_RETRY_SEC` süresi dolunca) arama kuyruktan çıkar ve ona çalar. Aramanın başından beri
   **60 sn geçtiyse** (operatörlerin çaldığı süre dahil) her bekleme turunda V-INBOUND-112 okunur (112'yi arayan kişinin
   kendisidir, sistem aramaz) ve amire arama başına bir kez O-INBOUND-WAITING düşer. Süre çaldırma sırasında dolduysa
   anons bir sonraki operatör çalmadan önce bir kez okunur.
5. Konsolda gelen arama **çalar** (köprü bacakları gibi kendiliğinden açılmaz): Cevapla / Reddet; arayanın olayı varsa
   "Olayı aç". Reddedilen ya da cevapsız arama sıradakine geçer.

Bağlanamadan kapatan arayan:

- Kişinin kendisi: olay açık kalır, olaya "Kişi aradı, bağlanamadan kapattı." notu düşer. Operatör olaydan arar.
- Açık olayı olan kişinin yakını: olaya not düşer.
- Birden çok kişide kayıtlı numara: olay yok, amire O-INBOUND-AMBIGUOUS-LOST düşer; aşağıdaki listeden hemen geri aranır.
- Diğerleri: `GET /v1/telephony/inbound/missed` listesinde 24 saat durur; "Geri ara"
  (`POST /v1/telephony/inbound/{id}/callback`) önce operatörün ucunu, sonra arayanı arar. Numara operatöre gösterilmez.
  Rehberde olmayan yurt dışı numara listeye girmez (ücretli hat dolandırıcılığı).

Eşleşmeyen aramada operatör kişiyi bulur (`POST /v1/operator/persons/search`: telefonun son 4 hanesi ya da adın ilk 3
harfi; arama metni denetime yazılmaz) ve olayını açar (`POST /v1/events/manual`). Bu arama "kişinin kendisiyle
konuşuldu" sayılmaz: operatör kişiye ulaşmadan olayı "iyi" kapatırsa gerekçe yazar.

Operatör durumu: konsol üst barında **Durumum: Müsait / Molada** (`PUT /v1/operators/me/status`, audit; mola nedeni
isteğe bağlı). Bağlı ve müsait son operatör molaya çıkamaz, elinde açık acil olay olan da çıkamaz (409); amir panodan
değiştirebilir. Çevrim dışı amir işidir (amir panosu).

Masa hattı modu (`CPAAS_SOFTPHONE=off`): gelen arama doğrudan masa hattına çalar; meşgul/cevapsızsa kuyruk.

Arayan numara log'a ve denetime yazılmaz. `telephony.inbound_call` eşleşen kişiyi, rolü, olayı, denenen operatörleri ve
süreleri tutar. Tek istisna `caller_enc`: olaya bağlanmayan aramada, yalnız geri arama için, şifreli (AES-256-GCM) ve en
çok 24 saat. Görüşme bağlanınca hemen, süre dolunca taramada (`INBOUND_SWEEP_MS`) silinir. Ortak numaranın aday listesi
(`candidate_ids`, yalnız kişi kimlikleri) olay seçilince ya da arama bitince, en geç 24 saatte silinir.

## 4. 112 prosedürü (masa sabit hattı)

112 (ve 183, 182) **CPaaS'tan aranmaz**: arayan numara doğrulaması ve geri arama için operatör masasındaki sabit
hattan aranır. Zincirin 112 adımı konsolda **MANUEL** işaretlidir.

Konsolda 112 adımı:

1. Uyarı: "112'yi masadaki sabit hattan arayın; yazılım telefonu veya cep telefonu kullanmayın."
2. Masa hattı tanımlıysa geri arama numarası gösterilir (`CPAAS_AGENT_NUMBER`, ulusal biçim) — 112 sorarsa okunur.
3. Operatör 112 betiğini satır satır okur; "Okundu" işaretlenir. Sıra (T-105, O-112-*): kim arıyor ve hangi il, yer,
   kişi ve yaş, ne oldu, bilinç ve solunum, hastalıklar, ilaçlar, alerjiler, kapı notu. Bilinmeyen bilginin satırı
   yoktur. Kişi evde değilse (konum eskimiş olsa da) önce son konumu, sonra kayıtlı ev adresi okunur. 112 kaydına
   betikte gösterilen yer yazılır.
4. "Sabit hattan aradım" (A) adımı arandı olarak işaretler (CPaaS araması açılmaz).
5. Sonuç **elle** girilir (1 ulaşıldı, 2 cevap yok, 3 meşgul, 4 yanlış numara); 112'nin söyledikleri nota yazılır.
   Ulaşıldı → olay "112 yönlendirildi".

Doğrudan 112'ye aktarma (Ctrl+1) aynı adıma götürür. Gerekçe isteğe bağlıdır; "kişi iyi" teyidinden sonra kullanılırsa
zorunludur (T-105).

112 kişinin numarasını sorarsa ya da arama sistemi çalışmıyorsa operatör adımda numarayı gösterebilir (gerekçeli;
`contact.number_revealed` denetim kaydı, numara yazılmaz; 60 sn sonra gizlenir). Merkezin ili, hizmet verilen iller ve
112 merkezlerinin doğrudan numaraları kural paketindedir (`packages/rules/tr.yaml`: `center.city`, `serviceProvinces`,
`dispatchCenters`); **canlıya çıkmadan önce doldurulmalıdır**, boşken il dışı uyarısı çıkmaz.

Masa hattı gereksinimleri (operasyon): her masada sabit hat (analog/IP), arayan numara gösterimi açık; numara 112
çağrı merkezine kurum numarası olarak bildirilmiş; hat yedeği (ikinci hat ya da GSM yedeği) prosedürde.

## 5. Gerçek hesap gerektiren açık işler

- [ ] Twilio numarasında Voice Fallback URL (§6.2 TwiML Bin) ve kesinti tatbikatı.
- [ ] Yedek sağlayıcı hesabı ve adaptörü (`CPAAS_PROVIDER_FALLBACK`; SMS ve sesli bildirim). Bugün arayüz hazırdır ve
      sahte sağlayıcıyla denenir.
- [ ] Twilio hesabı (ücretli), Voice API anahtarı, TwiML App; gerçek WebRTC ile iki operatör kabul testi: gelen arama
      müsait olana düşer, ilk operatör reddedince ikincisine geçer, kuyruk anonsu duyulur.
- [ ] TR numarası: Twilio TR numarası (düzenleyici paket) ya da Netgsm/Verimor 0850 + SIP trunk sözleşmesi.
- [ ] Twilio BYOC trunk kurulumu (Origination URI, Connection Policy, sağlayıcı IP'leri), SIP Domain → Voice URL;
      sağlayıcının arayan numarayı hangi biçimde ilettiğinin doğrulanması (E.164 / ulusal / `sip:`).
- [ ] Kabul aramaları TR numarasından: giden köprü, konferansa aile ekleme, bekletme, gelen SOS, kayıt S3'te.
- [ ] Masa sabit hatlarının kurulumu ve 112'ye kurum numarası bildirimi; 112 ile tatbikat (resmi izinle).
- [ ] Saat/telefon uygulamasında ana ve yedek numaranın yapılandırılması.
- [ ] Kayıt saklama süresi ve arayana anons metninin KVKK hukuk değerlendirmesi.
- [ ] Twilio numarasının Status callback'inin ayarlanması (arayan kuyrukta kapatınca "vazgeçti" kaydı buna bağlı).

## 6. Telefon sağlayıcısı kesintisi (T-102)

`CpaasHealthService` sağlayıcı hesabını 60 sn'de bir yoklar (`CPAAS_HEALTH_MS`; arama yapmaz). Art arda iki başarısızlıkta
amire **O-CPAAS-DOWN** düşer (kesinti sürerse saatte bir), `yanimda_cpaas_up` 0 olur, konsol "telefon sistemi çalışmıyor"
bandını gösterir. Saat ve telefon uygulamasının alarmları bundan etkilenmez: internetten gelir, kuyruğa düşer.

### 6.1 Operatör: masa ya da GSM hattından elle arama

1. Kuyruktaki olaylar aynı sırayla üstlenilir. "Ara" yerine adımda **Numarayı göster** seçilir, neden "Telefon sistemi
   çalışmıyor". Numara 60 sn görünür; kâğıda, kişisel telefona ya da panoya yazılmaz.
2. Arama masa sabit hattından yapılır. O da çalışmıyorsa vardiyanın GSM yedeği kullanılır; kişisel telefon kullanılmaz.
3. Karşı taraf açınca önce kendinizi tanıtın. Bu hatta kayıt olmadığından görüşmenin özetini adım notuna yazın.
4. Sonuç elle girilir (1 ulaşıldı, 2 cevap yok, 3 meşgul, 4 yanlış numara). Zincirin sırası ve süreleri aynıdır.
5. 112 adımı değişmez: her zaman masa sabit hattından, elle (§4).
6. Masa hattına düşen bir arama (§6.2) sistemde görünmez. Kişiyi arayıp bulun, "Olay aç" ile olayını açın.

Amir: sağlayıcının durum sayfasına bakar, vardiyaya haber verir, GSM yedeğini dağıtır. 15 dakikayı geçen kesintide ek
operatör çağırır (elle arama daha yavaştır). Bant kapanınca bir deneme araması yapılır, sonra normal düzene dönülür.

### 6.2 Twilio yedek TwiML adresi

Twilio çalışıyor ama API'miz cevap vermiyorsa gelen aramayı Twilio'nun kendisi masa hattına bağlasın. Twilio Console →
TwiML Bins → yeni bin; adresi numaranın "Primary handler fails" (Voice Fallback URL) alanına yazılır. SIP Domain
kullanılıyorsa onun Fallback URL'ine de.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say language="tr-TR" voice="Polly.Filiz"><!-- V-INBOUND-WAIT metni --></Say>
  <Dial timeout="40"><Number><!-- masa sabit hattı, E.164 --></Number></Dial>
  <Say language="tr-TR" voice="Polly.Filiz"><!-- V-INBOUND-112 metni --></Say>
  <Dial timeout="60"><Number><!-- GSM yedeği, E.164 --></Number></Dial>
</Response>
```

- Metinler `packages/messages/tr.json`'daki iki anahtardan aynen kopyalanır; katalog değişince bin de güncellenir.
- Bu yoldan gelen arama kaydedilmez ve sisteme yazılmaz. Bin'e `<Record>` ya da kişisel veri konmaz.
- Üç ayda bir tatbikat: API test ortamında kapatılır, servis numarası aranır, masa hattının çaldığı görülür.

### 6.3 Yedek sağlayıcı

`CPAAS_PROVIDER_FALLBACK` doluysa birincil hata verince SMS ve sesli bildirim ikincilden gider (`provider-chain.ts`).
Operatör aramaları, ön eleme ve konferans yalnız birincildedir; onların yedeği §6.1'dir.

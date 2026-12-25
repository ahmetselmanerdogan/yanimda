# Karar: abonelik ödenmediğinde hangi alarm karşılanır (2026-12-25, T-102)

## Çizgi

**Yardım isteyen herkes karşılanır; izleme abonelikle çalışır.**

| Yol | Koruma açık | Askıda / iptal |
| --- | --- | --- |
| Yardım düğmesi (SOS), test alarmı | olay | **olay** |
| Algılanan düşme (FALL) ve cevapsız düşme | olay | **olay** |
| Gelen telefon araması (kişinin kendi numarası) | olay | **olay** |
| Kişinin istediği geri arama (`CALLBACK_REQUEST`), operatörün elle açtığı olay | olay | **olay** |
| Açık olayın takibi (kilit, 112 süreci, takip araması) | sürer | **sürer** |
| Saat takılı değil, pil, bağlantı, kapsama boşluğu | olay | açılmaz |
| Yerinde kontrol (welfare) | olay | açılmaz |
| Uzun hareketsizlik, nabız / oksijen değeri, rutin sapması | olay | açılmaz |
| Düzenli aramadan doğan geri arama | olay | açılmaz |

"Koruma kapalı" tek yerden okunur: `billing/subscription-protection.ts` → `protectionActive`. Deneme süresi ve ödeme
bekleme süresi (7 gün) koruma açık sayılır. Aboneliği hiç olmayan (kurumsal, yönetici) kişi de koruma altındadır.

## Neden

- Düğmeye basan ya da düşen kişinin aboneliğin durumundan haberi olmayabilir; ödeyen çoğu zaman ailedir. Alarmı
  reddetmenin bedeli can, karşılamanın bedeli bir aramadır.
- İzleme ise sürekli veri toplamaktır. Hizmet durmuşken sürdürmenin dayanağı kalmaz (KVKK amaçla sınırlılık) ve aile
  "hâlâ izleniyor" sanır.
- Düşme "algılama" olduğu halde alarm tarafındadır: cihaz kişiye sormuştur ve cevap alamamış olabilir.

## Nasıl uygulanır

- Tek kapı `EventService.passiveAllowed(personId)`; her pasif tür olay açılmadan önce buradan geçer.
- Atlanan her pasif olay denetime yazılır: `event.passive_skipped`, veri `{ type, reason: "PROTECTION_OFF" }`. Taramalar
  yinelediği için kaynak başına bir satır.
- **Abonelik okunamazsa koruma açık sayılır.** Arıza yüzünden susmak, fazladan bir aramadan kötüdür.
- Askıdan önce açılmış pasif olay kapatılmaz; operatör sonuçlandırır.

## Bu kararın dışında kalan

Askıda ve iptalde cihazın veri göndermesini durdurmak (toplamanın kendisi) cihaz ve hesap paketlerinin işidir. Bu karar
sunucuda pasif **olay** açılmasını durdurur.

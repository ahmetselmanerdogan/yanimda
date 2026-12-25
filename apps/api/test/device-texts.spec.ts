import { catalogs } from '@yanimda/messages';
import { describe, expect, it } from 'vitest';

/**
 * T-103 cihaz metinleri. Saat, telefon ve iPhone uygulaması aynı metni kendi kopyasında taşır (bağlantı yokken de
 * görünsün); burada değişirse istemci kopyaları da birlikte değişmelidir.
 */
const OEM =
  "Bu telefon uygulamayı arka planda kapatabilir. Ayarlar'da Yanımda için pil kısıtlamasını kaldırın ve otomatik başlatmaya izin verin.";
const TEXTS: [code: string, text: string, action?: string][] = [
  ['W-SOS-SENT', 'Yardım isteğiniz ulaştı. Sizi arayacağız.'],
  ['W-SOS-NOLINK', "Bağlantı yok. Telefonunuzdan 112'yi arayın."],
  // Kısa sözcük: saatte en büyük yazıda "Operatörümüz" satır ortasından bölünür (saat reposu AccessibilityTest).
  ['W-SOS-CALLING', 'Operatör aranıyor.', 'Vazgeç'],
  ['W-PROMPT-HELP', 'Yardım çağır'],
  ['W-LOCKED', 'Korumayı başlatmak için kilidi açın.'],
  ['P-SOS-FAILED', "Yardım isteğiniz ulaşmadı. Operatörümüzü ya da 112'yi arayın."],
  ['P-SOS-CALLING', 'Yardım isteğiniz ulaşmadı. Operatörümüz {sec} saniye içinde aranacak.', 'Vazgeç'],
  ['P-CALL-CENTER', 'Operatörü ara'],
  ['P-CALL-112', "112'yi ara"],
  ['P-LOC-FAMILY', 'Konumunuzu aileniz görebiliyor.', 'Kapat'],
  ['P-LOC-FAMILY-OFF', 'Konumunuzu aileniz göremiyor.'],
  ['P-CONSENT-TITLE', 'Bilgilendirme ve onay'],
  ['P-CONSENT-BODY', '[YER TUTUCU] Aydınlatma metni hukuk onayı bekliyor.'],
  ['P-CONSENT-LOCATION', 'Konum bilgimin acil durumda kullanılmasını kabul ediyorum.'],
  ['P-CONSENT-HEALTH', 'Sağlık bilgimin acil durumda kullanılmasını kabul ediyorum.'],
  ['P-CONSENT-ACCEPT', 'Kabul ediyorum'],
  ['P-CONSENT-READ', 'Sesli oku'],
  ['P-PERM-OEM-XIAOMI', OEM, 'Ayarları aç'],
  ['P-PERM-OEM-HUAWEI', OEM, 'Ayarları aç'],
  ['P-PERM-OEM-OPPO', OEM, 'Ayarları aç'],
  ['P-PERM-OEM-SAMSUNG', OEM, 'Ayarları aç'],
];

describe('T-103 cihaz metinleri', () => {
  it.each(TEXTS)('%s', (code, text, action) => {
    expect(catalogs.tr![code]).toEqual({
      channel: code.startsWith('W-') ? 'watch' : 'phone',
      text,
      ...(action ? { action } : {}),
    });
  });
});

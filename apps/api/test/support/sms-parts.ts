/**
 * SMS parça sayısı (GSM 03.38 / 03.40). Metin GSM-7 temel + genişletme tablosuna sığıyorsa tek SMS 160, çok parçada
 * 153 yer; sığmıyorsa (ı, ş, ğ, İ …) UCS-2: 70 / 67. Sağlayıcı Türkçe kaydırma tablosu kullanmaz (twilio.ts).
 */
const GSM7 =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿' +
  'abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXT = '^{}\\[~]|€\f';

export function smsParts(text: string): number {
  const chars = [...text];
  const gsm = chars.every((c) => GSM7.includes(c) || GSM7_EXT.includes(c));
  const units = gsm ? chars.reduce((n, c) => n + (GSM7_EXT.includes(c) ? 2 : 1), 0) : text.length;
  const [one, many] = gsm ? [160, 153] : [70, 67];
  return units <= one ? 1 : Math.ceil(units / many);
}

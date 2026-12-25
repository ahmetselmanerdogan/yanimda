/** Mesaj kataloğu (02-prd.md "Mesaj kataloğu"). Kullanıcıya giden her metin buradan gelir. Terimler: SOZLUK.md. */
export interface Message {
  channel: 'watch' | 'phone' | 'family' | 'console' | 'voice' | 'sms' | 'auth' | 'api';
  text: string;
  action?: string;
  /** Aynı bildirimin SMS metni (en çok 2 parça); yoksa `text` gider. */
  sms?: string;
  /** Aynı bildirimin sesli arama metni (servis adıyla başlar, ana cümle iki kez); yoksa `text` okunur. */
  voice?: string;
  /** Yalnız geliştirme / sahte sağlayıcı ekranında görünür; üretimde gösterilmez. */
  dev?: true;
}
export type Catalog = Record<string, Message>;
export declare const catalogs: { tr: Catalog } & Record<string, Catalog>;
/** `channel` verilirse o kanala özel metin, yoksa `text`. */
export declare function t(
  code: string,
  lang?: string,
  vars?: Record<string, string | number>,
  opts?: { channel?: 'sms' | 'voice' },
): string;

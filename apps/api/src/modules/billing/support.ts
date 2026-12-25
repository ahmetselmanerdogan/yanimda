/** T-107 GET /v1/public/support: web alt bilgisi, KVKK sayfası ve uygulamaların destek bilgisi. Tanımsız olan null. */
export interface SupportInfo {
  phone: string | null;
  email: string | null;
  /** Yanımda'nın aileyi ve kişiyi aradığı numara (rehbere kaydedilsin). */
  serviceNumber: string | null;
  kvkkContact: string | null;
  seller: { name: string; mersis: string; address: string } | null;
}

export function supportInfo(env: NodeJS.ProcessEnv = process.env): SupportInfo {
  const v = (s: string | undefined) => s?.trim() || null;
  const name = v(env.SELLER_NAME);
  const mersis = v(env.SELLER_MERSIS);
  const address = v(env.SELLER_ADDRESS);
  return {
    phone: v(env.SUPPORT_PHONE),
    email: v(env.SUPPORT_EMAIL),
    serviceNumber: v(env.CPAAS_INBOUND_NUMBER),
    kvkkContact: v(env.KVKK_CONTACT),
    // Eksik satıcı bilgisi yayımlanmaz: üçü birden doluysa gösterilir.
    seller: name && mersis && address ? { name, mersis, address } : null,
  };
}

import type { ModuleRef } from '@nestjs/core';

import { CONSUMER_ACCOUNTS } from '../billing/billing.service';
import type { ConsumerAccounts } from '../billing/consumer-accounts';

/**
 * T-106 hesap sahibinin telefonu. Kaynak Keycloak (`consumers` realm); numara bizim veritabanında tutulmaz, yalnız
 * gönderim anında okunur ve en çok bir dakika bellekte kalır. SMS ile doğrulanmamış numaraya bildirim gitmez (yanlış kişiye sağlık bilgisi).
 */
export interface OwnerContacts {
  /** Doğrulanmış telefon (E.164); yoksa null. */
  phoneOf(subject: string): Promise<string | null>;
}
export const OWNER_CONTACTS = Symbol('OWNER_CONTACTS');

const TIMEOUT_MS = 1500;
/** Aynı olayın SMS'i ve araması tek okumayla gider; numara değişikliği en geç bu kadar sonra görülür. */
const CACHE_MS = 60_000;
const CACHE_MAX = 500;

/** Hesap kaynağı ilk kullanımda çözülür: bildirim modülü ödeme modülünü içe aktarmaz (döngü olmasın). */
export function ownerContactsFrom(ref: Pick<ModuleRef, 'get'>, timeoutMs = TIMEOUT_MS): OwnerContacts {
  const cache = new Map<string, { until: number; phone: Promise<string | null> }>();
  const read = async (subject: string) => {
    const accounts = ref.get<ConsumerAccounts>(CONSUMER_ACCOUNTS, { strict: false });
    let timer: NodeJS.Timeout | undefined;
    try {
      // Kimlik sunucusu yanıt vermezse satır yeniden denenir.
      const c = await Promise.race([
        accounts.contactOf(subject),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('owner-contact timeout')), timeoutMs);
        }),
      ]);
      return c?.phoneVerified ? c.phone : null;
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    phoneOf(subject) {
      const hit = cache.get(subject);
      if (hit && hit.until > Date.now()) return hit.phone;
      if (cache.size >= CACHE_MAX) cache.clear();
      const phone = read(subject);
      const entry = { until: Date.now() + CACHE_MS, phone };
      cache.set(subject, entry);
      // Yalnız bulunan numara saklanır: hata ve "doğrulanmamış" sonraki denemede yeniden okunur.
      const drop = () => {
        if (cache.get(subject) === entry) cache.delete(subject);
      };
      phone.then((p) => p ?? drop(), drop);
      return phone;
    },
  };
}

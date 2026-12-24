import type { ModuleRef } from '@nestjs/core';

import { CONSUMER_ACCOUNTS } from '../billing/billing.service';
import type { ConsumerAccounts } from '../billing/consumer-accounts';

/**
 * T-106 hesap sahibinin telefonu. Kaynak Keycloak (`consumers` realm); numara bizim veritabanında tutulmaz, yalnız
 * gönderim anında okunur. SMS ile doğrulanmamış numaraya bildirim gitmez (yanlış kişiye sağlık bilgisi).
 */
export interface OwnerContacts {
  /** Doğrulanmış telefon (E.164); yoksa null. */
  phoneOf(subject: string): Promise<string | null>;
}
export const OWNER_CONTACTS = Symbol('OWNER_CONTACTS');

const TIMEOUT_MS = 5000;

/** Hesap kaynağı ilk kullanımda çözülür: bildirim modülü ödeme modülünü içe aktarmaz (döngü olmasın). */
export function ownerContactsFrom(ref: Pick<ModuleRef, 'get'>, timeoutMs = TIMEOUT_MS): OwnerContacts {
  return {
    async phoneOf(subject) {
      const accounts = ref.get<ConsumerAccounts>(CONSUMER_ACCOUNTS, { strict: false });
      let timer: NodeJS.Timeout | undefined;
      try {
        // Kimlik sunucusu yanıt vermezse dağıtım kuyruğu beklemesin; satır yeniden denenir.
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
    },
  };
}

import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { t } from '@yanimda/messages';
import { and, eq, lt, sql } from 'drizzle-orm';

import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { protectedPerson } from '../../db/schema';
import { daytime, publishNotice } from '../billing/notice';
import { hasOpenEvent } from '../billing/subscription-protection';

const DAY = 86_400_000;

/** Kayıttan bu yana geçen süreye göre hatırlatma sırası: 1, 3, 7. gün, sonra haftada bir (0 = henüz yok). */
export function setupSlot(createdAt: Date, now: Date): number {
  const days = Math.floor((now.getTime() - createdAt.getTime()) / DAY);
  if (days < 1) return 0;
  if (days < 3) return 1;
  if (days < 7) return 2;
  return 3 + Math.floor((days - 7) / 7);
}

interface Due extends Record<string, unknown> {
  id: string;
  timezone: string;
  country_code: string;
  created_at: Date | string;
  setup_notice_slot: number;
  address: boolean;
  contacts: boolean;
  device: boolean;
}

/**
 * T-107 yarım kalan kurulum: adres, aranacak kişi ya da saat eksikken hesap sahibine F-SETUP-INCOMPLETE. Kurulum
 * bitince ya da koruma kapalıyken gitmez. Kaçan sıra birikmez (en son sıra bir kez). Yalnız gündüz (kişinin saati).
 */
@Injectable()
export class SetupReminderService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SetupReminder');
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
  ) {}

  onModuleInit() {
    const ms = Number(process.env.SETUP_REMINDER_SWEEP_MS || 900_000);
    if (!(ms > 0)) return;
    this.timer = setInterval(() => void this.sweep().catch((e) => this.log.warn(`Tarama: ${safeError(e)}`)), ms);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(now = new Date()): Promise<number> {
    // Aile hesabı olan (aboneliği süren) kişiler; kurum kişisinin kurulumunu operasyon yapar.
    const r = (await this.db.execute(sql`
      SELECT * FROM (
        SELECT p.id, p.timezone, p.country_code, p.created_at, p.setup_notice_slot,
          (p.address_line IS NOT NULL AND p.city IS NOT NULL) AS address,
          EXISTS (SELECT 1 FROM profile.contact c
                  WHERE c.protected_person_id = p.id::text AND c.role = 'CONTACT' AND c.active) AS contacts,
          EXISTS (SELECT 1 FROM device.device d WHERE d.protected_person_id = p.id AND d.revoked_at IS NULL
                  AND d.retired_at IS NULL AND d.kind NOT IN ('ANDROID_PHONE', 'IOS_PHONE')) AS device
        FROM profile.protected_person p
        WHERE p.created_at <= ${new Date(now.getTime() - DAY)}
          AND EXISTS (SELECT 1 FROM profile.subscription s WHERE s.protected_person_id = p.id
                      AND s.status <> 'CANCELED' AND s.suspended_at IS NULL AND s.cancel_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM profile.account_termination x WHERE x.protected_person_id = p.id)
          AND EXISTS (SELECT 1 FROM profile.family_member m WHERE m.protected_person_id = p.id AND m.role = 'OWNER')
      ) q WHERE NOT (address AND contacts AND device)`)) as unknown as { rows: Due[] };
    let n = 0;
    for (const p of r.rows) {
      const slot = setupSlot(new Date(p.created_at), now);
      if (slot <= p.setup_notice_slot || !daytime(now, p.timezone) || (await hasOpenEvent(this.db, p.id))) continue;
      const missing = [
        !p.address && 'F-SETUP-MISSING-ADDRESS',
        !p.contacts && 'F-SETUP-MISSING-CONTACTS',
        !p.device && 'F-SETUP-MISSING-DEVICE',
      ].filter((x): x is string => !!x);
      n += await this.db.transaction(async (tx) => {
        const mine = await tx
          .update(protectedPerson)
          .set({ setupNoticeSlot: slot })
          .where(and(eq(protectedPerson.id, p.id), lt(protectedPerson.setupNoticeSlot, slot)))
          .returning({ id: protectedPerson.id });
        if (!mine.length) return 0;
        await publishNotice(
          this.outbox,
          tx,
          p.id,
          {
            code: 'F-SETUP-INCOMPLETE',
            dedupeKey: `setup:${p.id}:${slot}`,
            vars: { missing: missing.map((c) => t(c)).join(', ') },
          },
          now,
          p.country_code,
        );
        return 1;
      });
    }
    if (n) {
      this.outbox.notifyCommitted();
      this.log.log(`Kurulum hatırlatması: ${n}`);
    }
    return n;
  }
}

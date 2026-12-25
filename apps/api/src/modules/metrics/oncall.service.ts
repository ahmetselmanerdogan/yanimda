import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { t } from '@yanimda/messages';
import { eq, sql } from 'drizzle-orm';

import { fail } from '../../common/catalog-error';
import { FieldCipher } from '../../common/field-cipher';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { auditLog, oncallCall, operator } from '../../db/schema';
import type { CpaasProvider } from '../telephony/cpaas';
import { normalizePhone } from '../telephony/numbers';
import { CPAAS } from '../telephony/telephony.service';

export const ONCALL_CIPHER = Symbol('ONCALL_CIPHER');
/** Sağlayıcı hatasında deneme sayısı ve arası. */
const MAX_ATTEMPTS = 3;
const RETRY_MS = 60_000;
/** Bu kadar eski kayıt aranmaz (API uzun süre kapalıydı): geç gelen "sahipsiz olay" araması yanıltır. */
const STALE_MS = 15 * 60_000;
/** Bu süredir konsola girmeyen amir, giren başka amir varken aranmaz. */
const AWAY_MS = 45 * 24 * 3600_000;
/** Okunan metin uyarıya göre: O-NO-OPERATOR'da ortada olay, O-112-DEADLINE'da "sahipsiz" olay olmayabilir. */
const SPEECH: Record<string, string> = {
  'O-NO-OPERATOR': 'V-ONCALL-NO-OPERATOR',
  'O-112-DEADLINE': 'V-ONCALL-112',
};
const ctxOncall = (subject: string) => `oncall:${subject}`;

/**
 * T-104 (operasyon-1) nöbetçi amir: numara `PUT /v1/supervisor/oncall` ile amirin kendi satırına şifreli yazılır.
 * O-P1-UNCLAIMED (ilk), O-112-DEADLINE ve O-NO-OPERATOR uyarısı `event.oncall_call`'a bir satır bırakır (uyarıyla aynı
 * transaction); bu servis satırı alıp numarası olan her amire CPaaS ile kısa metin okur. Push aboneliğine, konsola ve
 * outbox işçisine bağlı değildir. Numara log'a, denetime ve yanıta yazılmaz.
 */
@Injectable()
export class OncallService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Oncall');
  private timer?: NodeJS.Timeout;
  private readonly cipher: FieldCipher;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Optional() @Inject(CPAAS) private readonly cpaas?: Pick<CpaasProvider, 'ttsCall'> | null,
    @Optional() @Inject(ONCALL_CIPHER) cipher?: FieldCipher,
  ) {
    this.cipher = cipher ?? FieldCipher.fromEnv();
  }

  onModuleInit() {
    const every = Number(process.env.ALERT_SWEEP_MS ?? 5_000);
    if (every <= 0) return;
    this.timer = setInterval(() => void this.dial().catch((e) => this.log.error(`Nöbet: ${safeError(e)}`)), every);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** PUT /v1/supervisor/oncall — amirin kendi nöbet numarası; null kaldırır. Denetimde yalnız var/yok. */
  async setPhone(subject: string, phone: unknown): Promise<void> {
    const e164 = phone === null ? null : normalizePhone(typeof phone === 'string' ? phone : undefined);
    if (phone !== null && !e164) throw fail(BadRequestException, 'O-ERR-ONCALL-PHONE');
    const oncallPhone = e164 ? this.cipher.encrypt(e164, ctxOncall(subject)) : null;
    await this.db.transaction(async (tx) => {
      await tx
        .insert(operator)
        .values({ subject, kind: 'SUPERVISOR', oncallPhone })
        .onConflictDoUpdate({ target: operator.subject, set: { oncallPhone } });
      await tx.insert(auditLog).values({
        actorKind: 'OPERATOR',
        actorId: subject,
        action: 'supervisor.oncall',
        entityType: 'operator',
        entityId: subject,
        data: { set: !!e164 },
      });
    });
  }

  /** Bekleyen nöbet aramaları; yapılan arama kaydı sayısı. Satır tek sorguyla alınır: iki sunucu aynısını aramaz. */
  async dial(now = new Date()): Promise<number> {
    const at = now.toISOString();
    const rows = (
      (await this.db.execute(sql`
        UPDATE event.oncall_call c SET attempts = c.attempts + 1, next_at = ${at}::timestamptz + ${RETRY_MS} * interval '1 ms'
        FROM (SELECT dedupe_key FROM event.oncall_call WHERE status = 'PENDING' AND next_at <= ${at}::timestamptz
              ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 20) p
        WHERE c.dedupe_key = p.dedupe_key
        RETURNING c.dedupe_key, c.code, c.event_id::text AS event_id, c.attempts, c.created_at`)) as unknown as {
        rows: {
          dedupe_key: string;
          code: string;
          event_id: string | null;
          attempts: number;
          created_at: Date | string;
        }[];
      }
    ).rows;
    let called = 0;
    for (const r of rows) {
      if (now.getTime() - new Date(r.created_at).getTime() > STALE_MS) {
        await this.finish(r, 'SKIPPED', { reason: 'STALE' }, now);
        continue;
      }
      if (!this.cpaas) {
        await this.finish(r, 'SKIPPED', { reason: 'NO_CPAAS' }, now);
        continue;
      }
      const phones = await this.phones(now);
      if (!phones.length) {
        await this.finish(r, 'SKIPPED', { reason: 'NO_PHONE' }, now);
        continue;
      }
      const cpaas = this.cpaas;
      const done = await Promise.allSettled(phones.map((p) => cpaas.ttsCall(p, t(SPEECH[r.code] ?? 'V-ONCALL'))));
      const ok = done.filter((d) => d.status === 'fulfilled').length;
      if (ok) {
        await this.finish(r, 'DONE', { called: ok, failed: phones.length - ok }, now);
        called++;
        continue;
      }
      // Sağlayıcı mesajı numara içerebilir: yalnız sayı.
      this.log.warn(`Nöbetçi aranamadı (${r.code}, deneme ${r.attempts}/${MAX_ATTEMPTS})`);
      if (r.attempts >= MAX_ATTEMPTS) await this.finish(r, 'FAILED', { failed: phones.length }, now);
    }
    return called;
  }

  /**
   * Numarası olan amirler; çözülemeyen (anahtarı kaldırılmış) numara atlanır. Uzun süredir konsola girmeyen amir
   * (işten ayrılmış olabilir) aranmaz; başka kimse yoksa yine aranır: susmak, gereksiz aramadan kötüdür.
   */
  private async phones(now: Date): Promise<string[]> {
    const all = await this.db
      .select({ subject: operator.subject, phone: operator.oncallPhone, lastSeenAt: operator.lastSeenAt })
      .from(operator)
      .where(sql`${operator.oncallPhone} IS NOT NULL`);
    const active = all.filter((r) => r.lastSeenAt && now.getTime() - r.lastSeenAt.getTime() < AWAY_MS);
    const rows = active.length ? active : all;
    const out = new Set<string>();
    for (const r of rows) {
      try {
        out.add(this.cipher.decrypt(r.phone!, ctxOncall(r.subject)));
      } catch {
        this.log.error('Nöbet numarası çözülemedi: amir numarayı yeniden girmeli');
      }
    }
    return [...out];
  }

  private async finish(
    r: { dedupe_key: string; code: string; event_id: string | null },
    status: 'DONE' | 'SKIPPED' | 'FAILED',
    data: Record<string, unknown>,
    now: Date,
  ) {
    await this.db.transaction(async (tx) => {
      await tx.update(oncallCall).set({ status, decidedAt: now }).where(eq(oncallCall.dedupeKey, r.dedupe_key));
      await tx.insert(auditLog).values({
        actorKind: 'SYSTEM',
        action: status === 'DONE' ? 'oncall.called' : status === 'SKIPPED' ? 'oncall.skipped' : 'oncall.failed',
        entityType: r.event_id ? 'event' : 'alert',
        entityId: r.event_id ?? r.dedupe_key,
        data: { code: r.code, ...data },
      });
    });
  }
}

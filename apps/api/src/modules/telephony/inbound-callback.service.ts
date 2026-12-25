import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { t } from '@yanimda/messages';
import { eq, sql } from 'drizzle-orm';
import { validate as isUuid } from 'uuid';

import { fail } from '../../common/catalog-error';
import type { FieldCipher } from '../../common/field-cipher';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { auditLog, inboundCall, type InboundCallback } from '../../db/schema';
import { type CpaasProvider, EMPTY_TWIML, sayTwiml } from './cpaas';
import { ctxCaller, INBOUND_CIPHER, keepForCandidates, liveCallbackSql, ROUTING_LOCK } from './inbound.service';
import type { RecordingStore } from './recording-store';
import { CPAAS, liveCallSql, RECORDINGS, TELEPHONY_ENV, TelephonyService } from './telephony.service';

export type CallbackKind = 'cb-status' | 'cb-dial' | 'cb-agent' | 'cb-announce' | 'cb-recording';
export const CALLBACK_KINDS: CallbackKind[] = ['cb-status', 'cb-dial', 'cb-agent', 'cb-announce', 'cb-recording'];

export interface MissedCall {
  id: string;
  at: string;
  waitedSec: number;
}

const OVER = ['completed', 'busy', 'no-answer', 'failed', 'canceled'];
const LIST_LIMIT = 50;

/**
 * T-102 cevapsız gelen aramalar. Kişiyle eşleşmeyen (ya da açık olayı olmayan yakın) arayan bağlanamadan kapattıysa
 * numarası 24 saat şifreli durur; operatör listeden "Geri ara" der. Numara hiçbir yanıtta, log'da ve denetimde yok.
 * Arama giden aramadaki köprüdür: önce operatörün ucu, sonra arayan; kayıt anonsu okunur. Görüşme gerçekleşince numara
 * silinir; açılmazsa süre dolana dek listede kalır.
 */
@Injectable()
export class InboundCallbackService {
  private readonly log = new Logger('InboundCallback');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(TelephonyService) private readonly tel: TelephonyService,
    @Optional() @Inject(CPAAS) private readonly provider: CpaasProvider | null = null,
    @Optional() @Inject(RECORDINGS) private readonly store: RecordingStore | null = null,
    @Optional() @Inject(TELEPHONY_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
    @Optional() @Inject(INBOUND_CIPHER) private readonly cipher: FieldCipher | null = null,
  ) {}

  /** `GET /v1/telephony/inbound/missed`: geri aranabilir cevapsız aramalar, en yeni önce. */
  async missed(now = new Date()): Promise<{ items: MissedCall[] }> {
    const r = (await this.db.execute(sql`
      SELECT id::text AS id, created_at AS at,
             greatest(0, round(extract(epoch FROM coalesce(ended_at, created_at) - created_at)))::int AS waited
      FROM telephony.inbound_call
      WHERE status = 'abandoned' AND caller_enc IS NOT NULL AND caller_expires_at > ${now.toISOString()}::timestamptz
      ORDER BY created_at DESC LIMIT ${LIST_LIMIT}`)) as unknown as {
      rows: { id: string; at: Date | string; waited: number }[];
    };
    return { items: r.rows.map((x) => ({ id: x.id, at: new Date(x.at).toISOString(), waitedSec: Number(x.waited) })) };
  }

  /** `POST /v1/telephony/inbound/{id}/callback` */
  async start(id: string, operatorId: string, now = new Date()): Promise<void> {
    if (!isUuid(id)) throw fail(NotFoundException, 'O-ERR-CALL-NOT-FOUND');
    const agent = this.tel.agentFor(operatorId);
    if (!this.provider || !this.cipher || !agent) throw fail(ServiceUnavailableException, 'O-ERR-TELEPHONY-OFF');
    const callback: InboundCallback = { by: operatorId, at: now.toISOString() };
    const to = await this.db.transaction(async (tx) => {
      // Gelen arama yönlendirmesiyle aynı kilit: operatör aynı anda hem çalıp hem geri aramasın.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ROUTING_LOCK})`);
      const [r] = await tx.select().from(inboundCall).where(eq(inboundCall.id, id)).for('update');
      if (!r || r.status !== 'abandoned') throw fail(NotFoundException, 'O-ERR-CALL-NOT-FOUND');
      const [busy] = (
        (await tx.execute(sql`
          SELECT 1 FROM telephony.inbound_call b
          WHERE (b.id = ${id} OR b.callback->>'by' = ${operatorId}) AND ${liveCallbackSql(now, this.tel.staleness)}
          UNION ALL
          SELECT 1 FROM telephony.inbound_call i
          WHERE i.operator_id = ${operatorId} AND i.status IN ('ringing', 'connected')
          UNION ALL
          SELECT 1 FROM telephony.call c
          WHERE c.operator_id = ${operatorId} AND ${liveCallSql(now, this.tel.staleness)}
          LIMIT 1`)) as unknown as { rows: unknown[] }
      ).rows;
      if (busy) throw fail(ConflictException, 'O-ERR-CALL-IN-PROGRESS');
      if (!r.callerEnc || !r.callerExpiresAt || r.callerExpiresAt <= now)
        throw fail(ConflictException, 'O-ERR-CALLBACK-EXPIRED');
      const number = this.cipher!.decrypt(r.callerEnc, ctxCaller(id));
      await tx.update(inboundCall).set({ callback, updatedAt: now }).where(eq(inboundCall.id, id));
      await tx.insert(auditLog).values({
        actorKind: 'OPERATOR',
        actorId: operatorId,
        action: 'telephony.inbound.callback',
        entityType: 'inbound_call',
        entityId: id,
        data: { inboundId: id },
      });
      return number;
    });
    try {
      const { providerCallId } = await this.provider.call({
        callId: id,
        to,
        agent,
        timeoutSec: 30,
        urls: this.urls(id),
      });
      await this.patch(id, { sid: providerCallId });
    } catch (e) {
      this.log.warn(`Geri arama başlatılamadı (inbound=${id}): ${safeError(e)}`);
      await this.patch(id, { endedAt: new Date().toISOString() });
      throw fail(ServiceUnavailableException, 'O-ERR-CALLBACK-FAILED');
    }
  }

  private urls(id: string) {
    const u = (k: CallbackKind) => `${this.tel.webhookBase()}/v1/webhooks/cpaas-inbound/${k}?call=${id}`;
    return {
      status: u('cb-status'),
      dial: u('cb-dial'),
      agent: u('cb-agent'),
      recording: u('cb-recording'),
      announce: u('cb-announce'),
      party: u('cb-status'), // geri aramada konferans yok
    };
  }

  /** Sağlayıcı geri çağrıları (imza denetimi denetleyicide). Dönen metin TwiML. */
  async webhook(kind: CallbackKind, id: string, p: Record<string, string>, now = new Date()): Promise<string> {
    switch (kind) {
      case 'cb-announce':
        return sayTwiml(t('V-CALL-RECORDED'));
      case 'cb-status':
        if (p.CallStatus === 'in-progress' || p.CallStatus === 'answered')
          await this.patch(id, { answeredAt: now.toISOString() }, true);
        else if (OVER.includes(p.CallStatus ?? '')) await this.patch(id, { endedAt: now.toISOString() });
        return EMPTY_TWIML;
      case 'cb-dial':
        await this.patch(id, { endedAt: now.toISOString() });
        return EMPTY_TWIML;
      case 'cb-agent':
        // Operatör ucu açmadan ya da görüşme sonunda kapandı.
        if (OVER.includes(p.CallStatus ?? '')) await this.patch(id, { endedAt: now.toISOString() });
        return EMPTY_TWIML;
      case 'cb-recording':
        if (p.RecordingStatus === 'completed' && p.RecordingSid) await this.storeRecording(id, p.RecordingSid);
        return EMPTY_TWIML;
    }
  }

  /** İlk değer kalır (tekrar teslim). `wipe`: görüşme gerçekleşti, numara silinir. */
  private async patch(id: string, add: Partial<InboundCallback>, wipe = false) {
    await this.db
      .update(inboundCall)
      .set({
        callback: sql`${JSON.stringify(add)}::jsonb || ${inboundCall.callback}`,
        updatedAt: new Date(),
        ...(wipe ? { callerEnc: null, callerExpiresAt: keepForCandidates } : {}),
      })
      .where(sql`${inboundCall.id} = ${id} AND ${inboundCall.callback} IS NOT NULL`);
  }

  /** Kayıt: indir → depo → sağlayıcıdan sil (depo yoksa sağlayıcıda bırakılır). */
  private async storeRecording(id: string, recordingId: string) {
    const [r] = await this.db.select().from(inboundCall).where(eq(inboundCall.id, id));
    if (!r || !this.provider || r.recordingProviderId === recordingId) return;
    const country = (this.env.COUNTRY_CODE ?? 'TR').toLowerCase();
    let recordingRef: string | null = null;
    if (this.store) {
      recordingRef = r.eventId
        ? `recordings/${country}/${r.eventId}/inbound-${id}-callback.mp3`
        : `recordings/${country}/inbound/${id}-callback.mp3`;
      const body = await this.provider.fetchRecording(recordingId);
      await this.store.put(recordingRef, body, 'audio/mpeg');
    } else this.log.warn(`Kayıt deposu yok (S3_*): geri arama kaydı sağlayıcıda bırakıldı (inbound=${id})`);
    await this.db
      .update(inboundCall)
      .set({ recordingProviderId: recordingId, updatedAt: new Date(), ...(recordingRef ? { recordingRef } : {}) })
      .where(eq(inboundCall.id, id));
    if (recordingRef)
      await this.provider.deleteRecording(recordingId).catch((e) => {
        this.log.warn(`Sağlayıcıdan kayıt silinemedi (inbound=${id}): ${safeError(e)}`);
      });
  }
}

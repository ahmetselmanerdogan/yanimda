import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { type KafkaEnvelope, type Signal, TOPICS } from '@yanimda/contracts';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { and, eq, gte, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { isTransient } from '../../common/problem.filter';
import { safeError } from '../../common/safe-error';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, device, signal } from '../../db/schema';
import { DeviceService } from '../device/device.service';
import { batteryPctOf } from '../device/device-health';
import { IDEM_TTL_SEC, IdempotencyStore } from './idempotency.store';
import { answersEvent, isDataError, opensEvent, salvage, unreadableId } from './signal-data';
import { AUTH_REJECT_REASONS, rejectedEntry, type RejectedSignal, type SignalRejectReason } from './signal-reject';

export interface AcceptResult {
  accepted: number;
  duplicates: number;
  /** Reddedilen sinyaller (partideki sıra + sabit kod). Cihaz yalnız bunları kalıcı hata sayar. */
  rejected: RejectedSignal[];
}

/** Log için: neden → adet (PII yok). */
function summary(rs: RejectedSignal[]): string {
  const m = new Map<string, number>();
  for (const r of rs) m.set(r.reason, (m.get(r.reason) ?? 0) + 1);
  return [...m].map(([k, n]) => `${k}=${n}`).join(', ');
}

/** Cihaz saatinin sunucudan en çok bu kadar ileri olmasına izin verilir; fazlası alım anına çekilir. */
export const CLOCK_AHEAD_MAX_MS = 60_000;
/** Bu kadar sürüp düşen yazım da veritabanı yok sayılır: partinin kalanı tek tek zaman aşımı beklemesin. */
export const SLOW_FAILURE_MS = 5_000;

/**
 * D-01 Sinyal alımı (T-010): şema doğrulama → Redis idempotency → TEK transaction:
 * signal.signal + event.outbox (signal.received) + cihaz durumu. Teslimat OutboxWorker'dadır.
 *
 * Sinyal başına kabul: şemaya uymayan, cihaz türünün desteklemediği veya token yetkisi dışındaki sinyal yalnız
 * kendisi reddedilir (`rejected`); partinin geri kalanı yazılır — SOS, yanındaki geçersiz/desteklenmeyen sinyal
 * veya iptal edilmiş saatin sinyali yüzünden kaybolmaz. Yazılabilecek tek sinyal yoksa 400 (yetki retti varsa
 * 403), Problem gövdesinde `rejected`.
 * Parti sırayla işlenir (sinyal sırası korunur; alarm öne alınmaz: ondan önceki "çıkarıldı / pil" bilgisi eski sayılırdı).
 * H10: tek sinyalin yazım hatası kalanını durdurmaz. Saklanamayan sinyal (signal-data.ts) kalıcı reddedilir; olay açan
 * tür (SOS, düşme …) reddedilmez, bozuk parçası atılarak yazılır. Diğer hatalarda kalan sinyaller yine yazılır ve yanıt
 * 503 olur; cihaz partiyi yeniden gönderir, önceden yazılanlar duplicate sayılır (kayıp yok, çift yok).
 * Log'larda PII yok: yalnız kind/sayı.
 */
@Injectable()
export class SignalService {
  private readonly log = new Logger('SignalService');
  private readonly validate;
  private readonly country = process.env.COUNTRY_CODE ?? 'TR';

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(IdempotencyStore) private readonly idem: IdempotencyStore,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Inject(DeviceService) private readonly devices: DeviceService,
  ) {
    const ajv = new Ajv2020({ allErrors: true });
    addFormats(ajv);
    const schemaPath = join(__dirname, '../../../../../packages/contracts/schemas/signal.schema.json');
    this.validate = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')));
  }

  /**
   * @param denied Yetki denetiminin (CompanionService.authorizeBatch) reddettiği sıralar → neden.
   * @param opts.onAccepted T-085 OEM: yeni yazılan (tekrar olmayan) her sinyal için, commit'ten sonra (ortak gecikmesi).
   */
  async accept(
    batch: unknown[],
    denied: ReadonlyMap<number, SignalRejectReason> = new Map(),
    opts: { onAccepted?: (s: Signal) => void } = {},
  ): Promise<AcceptResult> {
    if (!Array.isArray(batch) || batch.length === 0) throw fail(BadRequestException, 'P-ERR-SIGNAL-BATCH-EMPTY');
    const rejected: RejectedSignal[] = [];
    const candidates: { index: number; signal: Signal }[] = [];
    batch.forEach((raw, index) => {
      const deny = denied.get(index);
      if (deny) rejected.push(rejectedEntry(index, raw, deny));
      else if (!this.validate(raw) || unreadableId(raw as Signal))
        rejected.push(rejectedEntry(index, raw, 'SCHEMA_INVALID'));
      else candidates.push({ index, signal: raw as Signal });
    });

    // T-015: her sinyal cihaz türünün adaptöründen geçer (normalize + source). Desteklenmeyen → yalnız o sinyal.
    const prepared: { index: number; signal: Signal }[] = [];
    const normalized = candidates.length ? await this.devices.prepareEach(candidates.map((c) => c.signal)) : [];
    const unsupported: Signal[] = [];
    normalized.forEach((s, i) => {
      if (s) prepared.push({ index: candidates[i].index, signal: s });
      else {
        rejected.push(rejectedEntry(candidates[i].index, candidates[i].signal, 'UNSUPPORTED_SIGNAL'));
        unsupported.push(candidates[i].signal);
      }
    });
    if (unsupported.length) await this.auditRejected(unsupported, 'UNSUPPORTED_SIGNAL');

    let accepted = 0;
    let duplicates = 0;
    const unstorable: Signal[] = [];
    const failed: Signal[] = [];
    let lastError: unknown;
    let outages = 0;
    /** Bu partide alarmı yazılamayan kişiler: cevapları (CANCEL / OK) alarmdan önce işlenmesin diye bekler. */
    const waiting = new Set<string>();
    for (const { index, signal: raw } of prepared) {
      // Veritabanı yok: olağan sinyal beklemeye bırakılır, alarm bir kez daha denenir (tek kopuk bağlantı olabilir);
      // o da düşerse kalanı zaman aşımına bekletmeden 503 dönülür, cihaz yeniden dener.
      const skip = outages > 1 || (outages === 1 && !opensEvent(raw));
      if (skip || (answersEvent(raw) && waiting.has(raw.protectedPersonId))) {
        failed.push(raw);
        continue;
      }
      const now = new Date();
      // Cihazın saati ileri: olay anı alım anına çekilir (yoksa cihaz günlerce "çevrimiçi" görünür ve saat düzelince
      // gelen gerçek durum — çıkarıldı, pil bitti — eski sanılıp yok sayılır). Tür ve sıra değişmez.
      const ahead = Date.parse(raw.occurredAt) - now.getTime() > CLOCK_AHEAD_MAX_MS;
      const s: Signal = {
        ...raw,
        ...(ahead ? { occurredAt: now.toISOString() } : {}),
        // H39: aralık dışı pil ölçümü (-1, 250, 1e12) bilinmiyor sayılır; saklanmaz, bildirim üretmez, sinyal yazılır.
        ...(raw.kind === 'BATTERY' && raw.value != null && batteryPctOf(raw.value) === null ? { value: null } : {}),
        receivedAt: now.toISOString(),
      };
      if (ahead) this.log.warn(`Cihaz saati ileri: olay anı alım anına çekildi (kind=${s.kind})`);
      const claim = await this.idem.claim(s.deviceId, s.idempotencyKey);
      if (claim === 'duplicate') {
        duplicates++;
        continue;
      }
      // `pending`: aynı sinyali yazan başka bir istek sürüyor veya API o sırada öldü. Bekletilmez (SOS, anahtar 60 sn
      // sonra düşene kadar reddedilirdi): yazılır, tekrarı veritabanı yakalar — tekil indeks süren isteğin commit'ini
      // bekler; o geri alınırsa bu istek yazar.
      const byKey = ahead || claim !== 'claimed';

      let written: Signal | null;
      try {
        // Çekilen olay anı her yeniden denemede değişir: tekrar (anahtar, zaman) indeksine değil anahtara göre aranır.
        written = await this.write(s, byKey, now);
      } catch (e) {
        await this.idem.release(s.deviceId, s.idempotencyKey);
        if (isDataError(e) && !opensEvent(s)) {
          rejected.push(rejectedEntry(index, raw, 'SCHEMA_INVALID'));
          unstorable.push(raw);
          continue;
        }
        failed.push(raw);
        lastError = e;
        if (isTransient(e) || Date.now() - now.getTime() > SLOW_FAILURE_MS) outages++;
        if (opensEvent(s)) waiting.add(s.protectedPersonId);
        continue;
      }
      await this.idem.complete(s.deviceId, s.idempotencyKey);
      if (written) {
        accepted++;
        opts.onAccepted?.(written);
      } else duplicates++;
    }
    if (unstorable.length) await this.auditRejected(unstorable, 'DATA_INVALID');
    rejected.sort((a, b) => a.index - b.index);
    if (rejected.length)
      this.log.warn(`Partide ${rejected.length}/${batch.length} sinyal reddedildi (${summary(rejected)})`);
    if (accepted) this.outbox.notifyCommitted();
    if (failed.length) {
      const kinds = [...new Set(failed.map((f) => f.kind))].join(', ');
      this.log.error(
        `Partide ${failed.length}/${batch.length} sinyal yazılamadı (kind=${kinds}): ${safeError(lastError)}`,
      );
      throw fail(ServiceUnavailableException, 'P-ERR-SIGNAL-WRITE-FAILED');
    }
    if (!accepted && !duplicates) {
      const Ex = rejected.some((r) => AUTH_REJECT_REASONS.has(r.reason)) ? ForbiddenException : BadRequestException;
      throw fail(Ex, 'P-ERR-SIGNAL-BATCH-REJECTED', undefined, { rejected });
    }
    return { accepted, duplicates, rejected };
  }

  /**
   * Sinyali yazar; yazılan biçimi, tekrarsa null döner. Saklanamayan alarm (H10) bozuk parçası atılarak yeniden denenir;
   * anı değişebileceği için tekrarı anahtara göre aranır.
   */
  private async write(s: Signal, byKey: boolean, now: Date): Promise<Signal | null> {
    let error: unknown;
    try {
      return (await this.db.transaction((tx) => this.persist(tx, s, byKey))) ? s : null;
    } catch (e) {
      if (!isDataError(e)) throw e;
      error = e;
    }
    for (const v of salvage(s, now)) {
      try {
        const inserted = await this.db.transaction((tx) => this.persist(tx, v, true));
        this.log.warn(
          `Saklanamayan alarm sinyali bozuk parçası atılarak yazıldı (kind=${s.kind}): ${safeError(error)}`,
        );
        return inserted ? v : null;
      } catch (e) {
        if (!isDataError(e)) throw e;
        error = e;
      }
    }
    throw error;
  }

  /**
   * T-085 OEM (S2.5): profil dışı sinyal (cihaz türü / modeli göndermez, ör. C sınıfından düşme) ve saklanamayan sinyal
   * (H10) denetime yazılır.
   * Yalnız sabit kod, tür ve cihaz kimliği; kişi kimliği, değer, konum yok. Yazım hatası partiyi durdurmaz.
   */
  private async auditRejected(list: Signal[], reason: 'UNSUPPORTED_SIGNAL' | 'DATA_INVALID') {
    try {
      await this.db.insert(auditLog).values(
        list.map((s) => ({
          actorKind: 'SYSTEM',
          action: 'signal.rejected',
          entityType: 'device',
          entityId: s.deviceId,
          data: { kind: s.kind, reason },
        })),
      );
    } catch (e) {
      this.log.warn(`Ret denetimi yazılamadı: ${safeError(e)}`);
    }
  }

  /**
   * Tek transaction. Veritabanında zaten varsa (Redis anahtarı kaybolmuşsa) false döner, outbox'a yazmaz.
   *
   * Tekil indeks (idempotency_key, time): hypertable'da yalnız anahtar tekil olamaz (bölümleme sütunu şart). Redis
   * erişilemezken (`byKey`) aynı anahtarın farklı occurredAt ile tekrarı da yakalansın diye anahtar ±24 saat
   * (Redis TTL'i) penceresinde aranır; anahtar başına transaction kilidi eş zamanlı tekrarları sıraya koyar.
   * Normal yolda (Redis var) ek sorgu yok.
   *
   * H13: tekrar yalnız aynı cihazın sinyalidir. İndeks cihazı içermez (genişletmek büyük hypertable'da yazımı kilitler ve
   * güncelleme sırasında yanda çalışan eski kopyanın ON CONFLICT hedefini bozardı): anahtar ve anı başka bir cihazın
   * satırıyla çakışan sinyal birkaç mikrosaniye kaydırılarak yazılır; olay anı payload'da aynen durur.
   */
  private async persist(tx: Tx, s: Signal, byKey = false): Promise<boolean> {
    const occurredAt = new Date(s.occurredAt);
    if (byKey) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${s.idempotencyKey}, 0))`);
      const win = IDEM_TTL_SEC * 1000;
      const [hit] = await tx
        .select({ key: signal.idempotencyKey })
        .from(signal)
        .where(
          and(
            eq(signal.idempotencyKey, s.idempotencyKey),
            eq(signal.deviceId, s.deviceId),
            gte(signal.time, new Date(occurredAt.getTime() - win)),
            lte(signal.time, new Date(occurredAt.getTime() + win)),
          ),
        )
        .limit(1);
      if (hit) return false;
    }
    if (!(await this.insertRow(tx, s, occurredAt))) return false;

    const envelope: KafkaEnvelope<Signal> = {
      eventId: uuidv7(),
      type: TOPICS.signalReceived,
      version: 1,
      occurredAt: s.occurredAt,
      countryCode: this.country,
      subjectUserId: s.protectedPersonId,
      payload: s,
    };
    await this.outbox.publish(TOPICS.signalReceived, envelope, tx);

    // Cihaz durumu (T-010 adım 6): sinyal ve outbox ile aynı transaction'da kalsın diye burada (T-041 sonrası da).
    // Tamponlanıp geç gelen eski sinyal yeni durumu ezmesin diye yalnız daha yeni occurredAt yazılır.
    const battery = s.device?.batteryPct ?? (s.kind === 'BATTERY' ? batteryPctOf(s.value) : null);
    const onWrist = s.device?.onWrist ?? (s.kind === 'ON_BODY' ? true : s.kind === 'OFF_BODY' ? false : null);
    // T-086: şarj (CHARGE_START/END veya cihaz bloğundaki charging). Takılan cihaz şarjda değildir.
    const charging =
      s.kind === 'CHARGE_START'
        ? true
        : s.kind === 'CHARGE_END' || onWrist === true
          ? false
          : (s.device?.charging ?? null);
    await tx
      .update(device)
      .set({
        lastSeenAt: occurredAt,
        batteryPct: battery ?? sql`${device.batteryPct}`,
        onWrist: (charging === true ? false : onWrist) ?? sql`${device.onWrist}`,
        connectivity: s.device?.connectivity ?? sql`${device.connectivity}`,
        charging: charging ?? sql`${device.charging}`,
        chargingSince:
          charging === true
            ? sql`CASE WHEN ${device.charging} THEN coalesce(${device.chargingSince}, ${occurredAt.toISOString()}::timestamptz)
                ELSE ${occurredAt.toISOString()}::timestamptz END`
            : charging === false
              ? null
              : sql`${device.chargingSince}`,
      })
      .where(
        and(eq(sql`${device.id}::text`, s.deviceId), or(isNull(device.lastSeenAt), lte(device.lastSeenAt, occurredAt))),
      );
    return true;
  }

  /** Satırı yazar; aynı cihazın aynı sinyali zaten varsa false (persist açıklaması). */
  private async insertRow(tx: Tx, s: Signal, occurredAt: Date): Promise<boolean> {
    const insert = async (shiftUs: number) => {
      const rows = await tx
        .insert(signal)
        .values({
          time: shiftUs
            ? sql`${occurredAt.toISOString()}::timestamptz + ${shiftUs}::int * interval '1 microsecond'`
            : occurredAt,
          deviceId: s.deviceId,
          protectedPersonId: s.protectedPersonId,
          kind: s.kind,
          value: s.value ?? null,
          payload: s,
          idempotencyKey: s.idempotencyKey,
          receivedAt: new Date(s.receivedAt!),
        })
        .onConflictDoNothing({ target: [signal.idempotencyKey, signal.time] })
        .returning({ key: signal.idempotencyKey });
      return rows.length > 0;
    };
    if (await insert(0)) return true;
    // Anahtar kilidi: aynı cihazın eşzamanlı iki tekrarı ayrı kaydırmalarla iki satır olmasın.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${s.idempotencyKey}, 0))`);
    const same = await tx
      .select({ deviceId: signal.deviceId })
      .from(signal)
      .where(
        and(
          eq(signal.idempotencyKey, s.idempotencyKey),
          gte(signal.time, occurredAt),
          lt(signal.time, new Date(occurredAt.getTime() + 1)),
        ),
      );
    if (same.some((r) => r.deviceId === s.deviceId)) return false;
    // Kilit altında ilk boş kaydırma satır sayısıdır; eski kopya kilitsiz yazmış olabilir diye birkaç adım denenir.
    for (let us = Math.max(1, same.length); us < same.length + 10; us++) if (await insert(us)) return true;
    throw new Error('sinyal anahtarı çakışması çözülemedi');
  }
}

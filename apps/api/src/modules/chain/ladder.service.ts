import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit, Optional } from '@nestjs/common';
import { type EventState, type EventType, type KafkaEnvelope, type NotifyRequest, TOPICS } from '@yanimda/contracts';
import { and, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { OutboxBus } from '../../common/outbox';
import { safeError } from '../../common/safe-error';
import { DB, type Db } from '../../db/client';
import { auditLog, event } from '../../db/schema';
import { DeviceService } from '../device/device.service';
import { delivered } from '../device/push.port';
import { deviceSummaries } from '../event/coverage.service';
import {
  call112DeadlineSecOf,
  ladderOf,
  loadRulePack,
  RULES,
  type RulesProvider,
  staticRules,
} from '../event/rules.loader';
import { raiseAlert, resolveAlerts } from '../metrics/alert-writer';
import { locateTargets, ringTargets } from './ladder';
import { type LocateRow, locateRows, type SweepRow, sweepRows } from './ladder-sweep.sql';
import { measuredAt } from './person';
import { locateOf, unclaimedP2SecOf } from './rule-extras';

/** Üstlenilmeyen P1 uyarısı ilkinden sonra bu aralıkla yinelenir (sn). */
const UNCLAIMED_REPEAT_SEC = 60;
/** Üstlenme → ilk arama (hedef 20 sn, sla.ts); bu süre dolunca amire uyarı. */
const FIRST_CALL_LATE_SEC = 45;
/** Acil teyidi → 112 bildirimi. */
const EMERGENCY_112_SEC = 60;
/** Operatör 112 adımını başlattıysa sonuç için tanınan süre: 112 ile konuşurken "112'yi arayın" denmez. */
const CALLING_112_MS = 120_000;
const PERSISTENT_CODES = ['O-112-DEADLINE', 'O-FIRST-CALL-LATE', 'O-EMERGENCY-NO-112'] as const;
const NO_OPERATOR_CODE = 'F-NO-OPERATOR';

/**
 * T-087 (docs/07 S5.2, S5.3) merdivenin sistem adımları — operatör beklenmeden:
 *  - T+0 (P1 kuyruğa ilk düştüğünde): çevrimiçi, şarjda olmayan, çıkarılmamış A sınıfı giyilebilirler ve yaşlının
 *    telefonu çaldırılır (yüksek öncelikli push; telefona kritik bildirim). Cihaz durumu T-085 kapsama olgularından.
 *    Aile bildirimi (F-EVT + SMS) notify modülünde zaten bu geçişte.
 *  - 90 sn üstlenilmeyen P1 → amir çağrılır (O-P1-UNCLAIMED; konsol, web push, nöbetçi telefonu), 60 sn'de bir yinelenir.
 *  - T-113: 300 sn üstlenilmeyen P2 → amire O-P2-UNCLAIMED, aynı aralıkla yinelenir (nöbetçi telefonu aranmaz).
 *  - 180 sn üstlenilmeyen P1 → aileye F-NO-OPERATOR (kural paketi bayrağı; T-104'te açıldı).
 *  - T-113 (S3.7): açık P1/P2'de konum eskidiyse cihazlardan yeni konum istenir (`locate`).
 *  - Üstlenilmiş ama ilerlemeyen olay (112 süresi, ilk arama, acil teyidi) → kalıcı amir uyarısı.
 * Sistem 112'yi, komşuyu veya anahtar sahibini asla aramaz, P1'i kapatmaz (S5.8).
 */
@Injectable()
export class LadderService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Ladder');
  private readonly rules: RulesProvider;
  private readonly devices: DeviceService;
  private unsub?: () => void;
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: OutboxBus,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject(DeviceService) devices?: DeviceService,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
    this.devices = devices ?? new DeviceService(db);
  }

  onModuleInit() {
    this.subscribe();
    const every = Number(process.env.LADDER_SWEEP_MS ?? 5_000);
    if (every > 0) {
      this.timer = setInterval(() => void this.sweep().catch((e) => this.log.warn(`Tarama: ${safeError(e)}`)), every);
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    this.unsub?.();
    if (this.timer) clearInterval(this.timer);
  }

  /** Yan şerit: cihaz çaldırma olay akışını bekletmez. Testler için ayrı bus. */
  subscribe(bus: LocalBus = globalBus) {
    this.unsub?.();
    this.unsub = bus.subscribe<{ eventId: string; from?: EventState; to: EventState }>(
      TOPICS.eventTransitioned,
      (e) => this.onTransition(e.payload).then(() => undefined),
      { lane: 'side', name: 'ladder.ring' },
    );
  }

  /** P1 kuyruğa ilk kez düştü (ESCALATED → OPERATOR_QUEUE): T+0 tüm cihazları çaldır. Olay başına bir kez. */
  async onTransition(t: { eventId: string; from?: EventState; to: EventState }, now = new Date()): Promise<number> {
    if (t.to !== 'OPERATOR_QUEUE' || t.from !== 'ESCALATED') return 0;
    const [ev] = await this.db
      .select({ id: event.id, personId: event.protectedPersonId, priority: event.priority, isTest: event.isTest })
      .from(event)
      .where(eq(event.id, t.eventId));
    if (!ev || ev.priority !== 1 || ev.isTest) return 0;
    const [done] = await this.db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.entityId, ev.id), eq(auditLog.action, 'ladder.ring_all')))
      .limit(1);
    if (done) return 0; // tekrar teslim
    const targets = ringTargets(await deviceSummaries(this.db, this.rules.current(), ev.personId, now));
    let rung = 0;
    for (const d of targets) {
      try {
        if (delivered(await this.devices.ring(d.id, { eventId: ev.id }))) rung++;
      } catch (e) {
        this.log.warn(`Cihaz çaldırılamadı (olay=${ev.id}): ${safeError(e)}`);
      }
    }
    await this.db.insert(auditLog).values({
      actorKind: 'SYSTEM',
      action: 'ladder.ring_all',
      entityType: 'event',
      entityId: ev.id,
      data: { devices: targets.length, rung },
    });
    return rung;
  }

  /**
   * Gecikme taraması (T-104). Gerçek (test olmayan) olaylarda, süre başına bir uyarı:
   *  - O-P1-UNCLAIMED: üstlenilmemiş (kuyrukta ya da kabul edilmemiş teklifte) P1 `unclaimedSupervisorSec`'te (90 sn),
   *    sonra üstlenilene kadar 60 sn'de bir.
   *  - O-P2-UNCLAIMED: üstlenilmemiş P2 `unclaimedP2Sec`'te (300 sn) ve üstlenilene kadar aynı aralıkla.
   *  - O-112-DEADLINE (kalıcı): `call112DeadlineSec` doldu, kişinin durumu öğrenilemedi, 112 bildirimi yok. P2 dahil.
   *  - O-FIRST-CALL-LATE (kalıcı): üstlenilen P1'de 45 sn içinde hiçbir arama başlamadı.
   *  - O-EMERGENCY-NO-112 (kalıcı): acil teyidinden 60 sn sonra 112 bildirimi yok. Olay türüne bakmaz: yerinde kontrol
   *    veya kapsama olayında "acil" diyen yakın da aynı şeyi söylüyor.
   *  - 180 sn üstlenilmeyen, kişiye ulaşılmamış P1 → aileye F-NO-OPERATOR (olay başına bir).
   * Saatler max(kuyruğa İLK giriş, escalated_at)'ten işler: kilit düşmesi ya da cevapsız teklif süreyi sıfırlamaz, TEST →
   * alarm yükseltmesi (M-20) sıfırlar. Kalıcı uyarı koşulu bitince (112 bildirildi, ulaşıldı, arandı, kapandı) kapanır.
   * Sistem yalnız insanı uyarır; 112'yi kendisi aramaz. Uyarılardan sonra konum tazeleme gelir; hatası uyarıyı etkilemez.
   */
  async sweep(now = new Date()): Promise<number> {
    const pack = this.rules.current();
    const p = ladderOf(pack);
    const rows = (
      (await this.db.execute(sweepRows(now, new Date(now.getTime() - CALLING_112_MS)))) as unknown as {
        rows: SweepRow[];
      }
    ).rows;
    const passed = (from: Date | string | null, sec: number) =>
      !!from && now.getTime() - new Date(from).getTime() >= sec * 1000;
    const active: string[] = [];
    let n = 0;
    let failed = false;
    const alert = async (r: SweepRow, code: string, key: string, persistent: boolean) => {
      const a = {
        dedupeKey: key,
        code,
        eventId: r.id,
        eventType: r.type as EventType,
        // Teklifi kabul etmemiş operatör olayın sahibi değildir: sahipsiz olay uyarısı herkese gider.
        operatorId: r.unclaimed ? null : r.operator_id,
        persistent,
      };
      if (await raiseAlert(this.db, this.outbox, a, now, pack.country)) n++;
    };
    const check = async (r: SweepRow) => {
      if (!r.since) return;
      const since = new Date(r.since);
      const waitedSec = (now.getTime() - since.getTime()) / 1000;

      if (r.unclaimed && r.priority === 1) {
        if (waitedSec >= p.unclaimedSupervisorSec) {
          const slice = Math.floor((waitedSec - p.unclaimedSupervisorSec) / UNCLAIMED_REPEAT_SEC);
          await alert(r, 'O-P1-UNCLAIMED', `p1-unclaimed:${r.id}:${since.toISOString()}:${slice}`, false);
        }
        const v = p.unclaimedVoiceContact;
        if (v.enabled && waitedSec >= v.afterSec && !r.reached && (await this.noOperatorNotice(r, now))) n++;
      }

      if (r.unclaimed && r.priority === 2) {
        const every = unclaimedP2SecOf(pack);
        if (waitedSec >= every) {
          const slice = Math.floor(waitedSec / every) - 1;
          await alert(r, 'O-P2-UNCLAIMED', `p2-unclaimed:${r.id}:${since.toISOString()}:${slice}`, false);
        }
      }

      const deadline = call112DeadlineSecOf(pack, { type: r.type as EventType, priority: r.priority });
      if (deadline && !r.reached && waitedSec >= deadline) {
        const key = `O-112-DEADLINE:${r.id}:${since.toISOString()}`;
        active.push(key);
        // Teyitli acilde yeni uyarı O-EMERGENCY-NO-112'dir; açık olan 112 bildirilene kadar kapanmaz.
        if (r.state !== 'CONFIRMED_EMERGENCY' && !r.calling_112) await alert(r, 'O-112-DEADLINE', key, true);
      }
      if (
        r.priority === 1 &&
        (r.state === 'OPERATOR_ASSIGNED' || r.state === 'CONTACT_CHAIN') &&
        !r.called &&
        passed(r.claimed_at, FIRST_CALL_LATE_SEC)
      ) {
        const key = `O-FIRST-CALL-LATE:${r.id}:${new Date(r.claimed_at!).toISOString()}`;
        active.push(key);
        await alert(r, 'O-FIRST-CALL-LATE', key, true);
      }
      if (passed(r.emergency_at, EMERGENCY_112_SEC)) {
        const key = `O-EMERGENCY-NO-112:${r.id}:${new Date(r.emergency_at!).toISOString()}`;
        active.push(key);
        if (!r.calling_112) await alert(r, 'O-EMERGENCY-NO-112', key, true);
      }
    };
    for (const r of rows) {
      try {
        await check(r);
      } catch (e) {
        // Bir olayın hatası öbür olayların uyarısını düşürmesin.
        failed = true;
        this.log.error(`Gecikme taraması (olay=${r.id}): ${safeError(e)}`);
      }
    }
    if (!failed) await resolveAlerts(this.db, PERSISTENT_CODES, active, now);
    if (n) this.outbox.notifyCommitted();
    await this.locate(now).catch((e) => this.log.warn(`Konum tazeleme: ${safeError(e)}`));
    return n;
  }

  /**
   * T-113 (S-A-114, docs/07 S3.7): açık P1/P2 olayda konum `staleSec`'ten eskiyse (ya da hiç yoksa) kişinin konum
   * verebilen cihazlarına LOCATE; cevap olay motorunda olayın konumunu günceller. Olay başına `everySec`'te bir (iki API
   * sunucusu ve operatörün "Konum iste" komutu dahil), taze konum gelene ya da `maxMin` dolana kadar. Yalnız operatör
   * görür: aile ekranının konum gizleme kuralı (ProtectionService.locationOf) değişmez. Gönderilen istek sayısı döner.
   */
  async locate(now = new Date()): Promise<number> {
    const pack = this.rules.current();
    const p = locateOf(pack);
    if (p.maxMin <= 0) return 0;
    const rows = ((await this.db.execute(locateRows(now, p.maxMin))) as unknown as { rows: LocateRow[] }).rows;
    let sent = 0;
    for (const r of rows) {
      try {
        if (r.location) {
          const at = await measuredAt(this.db, {
            location: r.location,
            createdAt: new Date(r.created_at).toISOString(),
            sourceSignalIds: r.source_signal_ids,
            sourceDeviceIds: r.source_device_ids,
            protectedPersonId: r.person,
          });
          // Saati ileri cihazın geleceğe yazdığı ölçüm taze sayılmaz.
          if (Math.abs(now.getTime() - at.getTime()) < p.staleSec * 1000) continue;
        }
        const targets = locateTargets(await deviceSummaries(this.db, pack, r.person, now)).map((d) => d.id);
        if (!targets.length || !(await this.claimLocate(r.id, targets, p.everySec, now))) continue;
        for (const id of targets)
          try {
            if (delivered(await this.devices.command(id, { type: 'LOCATE', eventId: r.id }))) sent++;
          } catch (e) {
            this.log.warn(`Konum istenemedi (olay=${r.id}): ${safeError(e)}`);
          }
      } catch (e) {
        this.log.warn(`Konum tazeleme (olay=${r.id}): ${safeError(e)}`);
      }
    }
    return sent;
  }

  /** Bu tur bize mi ait: göndermeden önce denetime yazılır; çöken sunucunun turu atlanır, bir sonraki tur gelir. */
  private claimLocate(eventId: string, deviceIds: string[], everySec: number, now: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [lock] = (
        (await tx.execute(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`ladder.locate:${eventId}`}, 0)) AS ok`,
        )) as unknown as { rows: { ok: boolean }[] }
      ).rows;
      if (!lock?.ok) return false;
      const since = new Date(now.getTime() - everySec * 1000);
      const [recent] = await tx
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          and(
            gt(auditLog.at, since),
            or(
              and(
                eq(auditLog.entityType, 'event'),
                eq(auditLog.entityId, eventId),
                eq(auditLog.action, 'ladder.locate'),
              ),
              and(
                eq(auditLog.entityType, 'device'),
                inArray(auditLog.entityId, deviceIds),
                eq(auditLog.action, 'device.command'),
                sql`${auditLog.data} ->> 'type' = 'LOCATE'`,
              ),
            ),
          ),
        )
        .limit(1);
      if (recent) return false;
      await tx.insert(auditLog).values({
        at: now,
        actorKind: 'SYSTEM',
        action: 'ladder.locate',
        entityType: 'event',
        entityId: eventId,
        data: { devices: deviceIds.length },
      });
      return true;
    });
  }

  /** S5.3: kural paketindeki `phrase` eski yalnız-ses metnidir; aileye giden kod F-NO-OPERATOR (kanalı notify seçer). */
  private async noOperatorNotice(r: { id: string; person: string }, now: Date): Promise<boolean> {
    const code = NO_OPERATOR_CODE;
    const dedupeKey = `no-operator:${r.id}`;
    return this.db.transaction(async (tx) => {
      const [seen] = await tx
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(and(eq(auditLog.entityId, r.id), eq(auditLog.action, 'ladder.no_operator_voice')))
        .limit(1);
      if (seen) return false;
      const req: NotifyRequest = { code, audience: 'FAMILY', protectedPersonId: r.person, dedupeKey, eventId: r.id };
      await this.outbox.publish(TOPICS.notifyRequested, this.envelope(TOPICS.notifyRequested, r.person, req, now), tx);
      await tx.insert(auditLog).values({
        actorKind: 'SYSTEM',
        action: 'ladder.no_operator_voice',
        entityType: 'event',
        entityId: r.id,
        data: { code },
      });
      return true;
    });
  }

  private envelope<T>(topic: string, subject: string, payload: T, now: Date): KafkaEnvelope<T> {
    return {
      eventId: uuidv7(),
      type: topic,
      version: 1,
      occurredAt: now.toISOString(),
      countryCode: this.rules.current().country,
      subjectUserId: subject,
      payload,
    };
  }
}

import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { DeviceSummary } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';

import { fail } from '../../common/catalog-error';
import { OutboxBus } from '../../common/outbox';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, device, familyMember, protectedPerson } from '../../db/schema';
import { ProtectionService } from '../event/protection.service';
import { BridgedDeviceService } from './bridged.service';
import { bridgedOf, hasOpenUrgentEvent, notifyFamily, RESTORE_WINDOW_MS, retireDevices } from './device-lifecycle';
import { assertDeviceLimits, classOf, lockPerson, personDay } from './device-limits';
import type { DevicePrincipal } from './enrollment.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** İşlemi yapan: denetime tür ve hesap kimliği yazılır; ad hiçbir yere yazılmaz. */
export interface LifecycleActor {
  kind: 'USER' | 'FAMILY' | 'OPERATOR';
  id: string | null;
}

/**
 * T-103 cihaz yaşam döngüsü: kaldırma (açık acil olayda 409, tüm üyelere bildirim), yeni cihazın devraldığı eskiyi 24
 * saat içinde geri alma, Galaxy Watch düşme algılama onayı ve yaşlının konum kararı. Her iş tek transaction'da: cihaz
 * satırları, kapsama, denetim ve aile bildirimi birlikte yazılır. Log'da kişi / cihaz kimliği yok.
 */
@Injectable()
export class DeviceLifecycleService {
  private readonly log = new Logger('Devices');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OutboxBus) private readonly outbox: Pick<OutboxBus, 'publish' | 'notifyCommitted'>,
    @Inject(ProtectionService) private readonly protection: Pick<ProtectionService, 'coverage'>,
    @Optional() @Inject(BridgedDeviceService) private readonly bridged?: Pick<BridgedDeviceService, 'revokeBridgedOf'>,
  ) {}

  /**
   * Cihazı kaldır (kayıp / çalıntı / değişim). Açık P1 / P2 olay varken 409 (S-C-088): o an yardımın ulaştığı tek yol
   * bu cihaz olabilir. Zaten kaldırılmışsa sessizce biter.
   */
  async remove(deviceId: string, personId: string, actor: LifecycleActor, now = new Date()): Promise<void> {
    const removed = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ revokedAt: device.revokedAt })
        .from(device)
        .where(eq(device.id, deviceId))
        .for('update');
      if (!row) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
      if (row.revokedAt) return false;
      if (await hasOpenUrgentEvent(tx, personId)) throw fail(ConflictException, 'F-ERR-DEVICE-OPEN-EVENT');
      await retireDevices(tx, [deviceId], now, null);
      await this.audit(tx, actor, 'device.revoked', deviceId, null);
      await this.protection.coverage.syncDevices(tx, personId, { remove: [deviceId] }, now);
      await notifyFamily(
        this.outbox,
        tx,
        {
          code: 'F-DEVICE-REMOVED',
          protectedPersonId: personId,
          dedupeKey: `device-removed:${deviceId}:${now.toISOString()}`,
          vars: { actor: await this.actorName(tx, actor, personId) },
        },
        now,
      );
      return true;
    });
    if (!removed) return;
    this.outbox.notifyCommitted();
    // T-092 (S4.8): kaldırılan telefona bağlı BLE cihazlar da kaldırılır (köprü yoksa koruma yok).
    await this.bridged?.revokeBridgedOf(deviceId, actor, now);
    this.log.log('Cihaz kaldırıldı; kapsama yeniden hesaplandı');
  }

  /**
   * Yeni cihazın devraldığı eski cihazı geri alır (24 saat): eskisi — elindeki token ve push kaydıyla — yeniden etkin,
   * onun yerine geçen etkin cihaz emekli (aile kaldırmış sayılır; aynı yolla geri dönemez). Devralma zinciri izlenir.
   */
  async restoreReplaced(
    personId: string,
    deviceId: string,
    actor: LifecycleActor,
    now = new Date(),
  ): Promise<DeviceSummary> {
    const id = deviceId.toLowerCase();
    if (!UUID.test(id)) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    const restored = await this.db.transaction(async (tx) => {
      await lockPerson(tx, personId);
      const [row] = await tx
        .select({ kind: device.kind, revokedAt: device.revokedAt, replacedBy: device.replacedBy })
        .from(device)
        .where(and(eq(device.id, id), eq(device.protectedPersonId, personId)))
        .for('update');
      if (!row) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
      if (!row.revokedAt) return false; // yeniden deneme: zaten etkin
      if (!row.replacedBy || now.getTime() - row.revokedAt.getTime() > RESTORE_WINDOW_MS)
        throw fail(ConflictException, 'F-ERR-DEVICE-RESTORE-EXPIRED');
      const current = await this.activeSuccessor(tx, row.replacedBy);
      const out = current ? [current, ...(await bridgedOf(tx, [current]))] : [];
      // Yanlış devralma olay sürerken de geri alınabilsin; yalnız emekli edilecek cihaz açık olayın kaynağıysa beklenir.
      if (out.length && (await hasOpenUrgentEvent(tx, personId, out)))
        throw fail(ConflictException, 'F-ERR-DEVICE-OPEN-EVENT');
      await retireDevices(tx, out, now, null);
      // Devralma eski telefonun BLE cihazlarını da kapatmıştı: telefonla birlikte geri açılır.
      const back = await tx
        .select({ id: device.id })
        .from(device)
        .where(and(eq(device.bridgeDeviceId, id), eq(device.replacedBy, row.replacedBy), isNotNull(device.revokedAt)));
      const ids = [id, ...back.map((b) => b.id)];
      await assertDeviceLimits(tx, personId, await classOf(tx, row.kind), id);
      await tx
        .update(device)
        .set({ revokedAt: null, retiredAt: null, replacedBy: null })
        .where(inArray(device.id, ids));
      await this.audit(tx, actor, 'device.restored', id, current ? { retired: current } : null);
      if (current) await this.audit(tx, actor, 'device.revoked', current, { restored: id });
      await this.protection.coverage.syncDevices(tx, personId, { add: id, remove: out }, now);
      return true;
    });
    if (restored) this.log.log('Değiştirilen cihaz geri alındı');
    return this.card(personId, id);
  }

  /** E4: aile "saatte düşme algılamayı açtım" dedi. Onay gerekmeyen cihazda da zararsızdır. */
  async confirmFall(
    personId: string,
    deviceId: string,
    actor: LifecycleActor,
    now = new Date(),
  ): Promise<DeviceSummary> {
    const id = deviceId.toLowerCase();
    if (!UUID.test(id)) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ at: device.fallConfirmedAt })
        .from(device)
        .where(and(eq(device.id, id), eq(device.protectedPersonId, personId), isNull(device.revokedAt)))
        .for('update');
      if (!row) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
      if (row.at) return;
      await tx.update(device).set({ fallConfirmedAt: now, fallConfirmedBy: actor.id }).where(eq(device.id, id));
      await this.audit(tx, actor, 'device.fall_confirmed', id, null);
      await this.protection.coverage.syncDevices(tx, personId, { add: id }, now);
    });
    return this.card(personId, id);
  }

  /**
   * Yaşlının kendi kararı (telefonundan): aile konumunu görsün mü. Kapatınca aileye bir kez bildirilir (gün başına).
   * Açmak yalnız kendi engelini kaldırır; ailenin `locationSharing` ayarı kapalıysa konum yine görünmez. Olay anında
   * operatörün gördüğü konum bundan bağımsızdır.
   */
  async setLocationSharing(p: DevicePrincipal, body: unknown, now = new Date()): Promise<void> {
    const enabled = (body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== 'boolean') throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'enabled' });
    const changed = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(protectedPerson)
        .set({ elderLocationOptout: !enabled })
        .where(and(eq(protectedPerson.id, p.protectedPersonId), ne(protectedPerson.elderLocationOptout, !enabled)))
        .returning({ id: protectedPerson.id });
      if (!rows.length) return false;
      await tx.insert(auditLog).values({
        actorKind: 'USER',
        actorId: p.deviceId,
        action: 'profile.elder_location_sharing',
        entityType: 'protected_person',
        entityId: p.protectedPersonId,
        data: { enabled },
      });
      if (!enabled)
        await notifyFamily(
          this.outbox,
          tx,
          {
            code: 'F-LOC-OFF',
            protectedPersonId: p.protectedPersonId,
            dedupeKey: `loc-off:${p.protectedPersonId}:${await personDay(tx, p.protectedPersonId, now)}`,
          },
          now,
        );
      return true;
    });
    if (changed) this.outbox.notifyCommitted();
  }

  // ---- yardımcılar ----

  /** Devralma zincirinin sonundaki etkin cihaz (A→B→C: A geri alınırken C); zincir kopuksa null. */
  private async activeSuccessor(tx: Tx, first: string): Promise<string | null> {
    let next: string | null = first;
    for (let hop = 0; next && hop < 10; hop++) {
      const [d]: { revokedAt: Date | null; replacedBy: string | null }[] = await tx
        .select({ revokedAt: device.revokedAt, replacedBy: device.replacedBy })
        .from(device)
        .where(eq(device.id, next))
        .for('update');
      if (!d) return null;
      if (!d.revokedAt) return next;
      next = d.replacedBy;
    }
    return null;
  }

  private async card(personId: string, id: string): Promise<DeviceSummary> {
    const s = (await this.protection.coverage.devices(personId)).find((d) => d.id === id);
    if (!s) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    return { ...s, removedAt: null };
  }

  /** F-DEVICE-REMOVED `{actor}`: üyenin yakınlığı ("Kızı"); yoksa rol adı. Hesap adı / e-posta kullanılmaz. */
  private async actorName(tx: Tx, a: LifecycleActor, personId: string): Promise<string> {
    if (a.kind !== 'FAMILY' || !a.id) return t('F-ACTOR-CENTER', 'tr');
    const [m] = await tx
      .select({ relation: familyMember.relation })
      .from(familyMember)
      .where(and(eq(familyMember.subject, a.id), eq(sql`${familyMember.protectedPersonId}::text`, personId)));
    const r = m?.relation?.trim();
    return r ? r.charAt(0).toLocaleUpperCase('tr') + r.slice(1) : t('F-WEB-MEMBERS-ROLE-OWNER', 'tr');
  }

  private audit(tx: Tx, a: LifecycleActor, action: string, id: string, data: Record<string, unknown> | null) {
    return tx
      .insert(auditLog)
      .values({ actorKind: a.kind, actorId: a.id, action, entityType: 'device', entityId: id, data });
  }
}

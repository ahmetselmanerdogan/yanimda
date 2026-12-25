import type { KafkaEnvelope, Signal, SignalSource } from '@yanimda/contracts';

import { bus } from '../../src/common/bus';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import type { TimerKind } from '../../src/common/timers/timers';
import type { EventService } from '../../src/modules/event/event.service';
import { type Harness, sig } from '../support/harness';

/** g2 senaryoları (S-A-053 … S-A-105) ortak yardımcıları. Saatler sabit test saatidir (kapsama testleri). */
export const KISI = '0190c000-0000-7000-8000-0000000000a1';
export const SAAT: SignalSource = { kind: 'WEAROS_WATCH', role: 'WATCH' };
export const TELEFON: SignalSource = { kind: 'ANDROID_PHONE', role: 'PHONE' };
export const T14 = new Date('2026-11-09T11:00:00Z'); // 14:00 İstanbul
export const dk = (t: Date, min: number) => new Date(t.getTime() + min * 60_000);

const sayaclar: InMemoryTimers[] = [];
/** Testin zamanlayıcısı; `sayaclariKapat` bekleyen işleri siler (veritabanı kapandıktan sonra çalışmasınlar). */
export const yeniSayac = () => {
  const t = new InMemoryTimers();
  sayaclar.push(t);
  return t;
};
export const sayaclariKapat = async () => {
  for (const t of sayaclar.splice(0)) {
    for (const id of t.pendingIds()) {
      const i = id.lastIndexOf('.');
      await t.cancel(id.slice(0, i), id.slice(i + 1) as TimerKind);
    }
    await t.idle();
  }
};

/** Sinyali outbox beklemeden olay motoruna verir. */
export const teslim = (kind: string, extra: Record<string, unknown> = {}) =>
  bus.deliver<Signal>('signal.received', { payload: sig(kind, extra) } as unknown as KafkaEnvelope<Signal>);

export const kisiEkle = (h: Harness, id = KISI) =>
  h.pg.query(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'Ayşe')`, [id]);

export const cihazEkle = (h: Harness, id: string, kind = 'WEAROS_WATCH', kisi = KISI) =>
  h.pg.query(`INSERT INTO device.device (id, protected_person_id, kind, enrolled_at) VALUES ($1, $2, $3, now())`, [
    id,
    kisi,
    kind,
  ]);

export interface Bildirim {
  code: string;
  audience: string;
  protectedPersonId: string;
  dedupeKey: string;
}
export const bildirimler = async (h: Harness): Promise<Bildirim[]> =>
  (
    await h.rows<{ p: Bildirim }>(
      "SELECT envelope->'payload' AS p FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id",
    )
  ).map((r) => r.p);
export const kodlar = async (h: Harness) => (await bildirimler(h)).map((p) => p.code);

/** Olaylar geçişleriyle (en eski önce). */
export const olaylar = async (events: EventService) =>
  (await Promise.all((await events.all()).map((e) => events.get(e.id)))).sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : 1,
  );
export const acik = async (events: EventService) => (await olaylar(events)).filter((e) => e.state !== 'CLOSED');

export const denetim = async (h: Harness, entityId: string, action: string) =>
  (
    await h.rows<{ data: Record<string, unknown> }>(
      'SELECT data FROM audit.log WHERE entity_id = $1 AND action = $2 ORDER BY id',
      [entityId, action],
    )
  ).map((r) => r.data);

/** Hata kodunu döner (HttpException) ya da 'ok'. */
export const durum = async (p: Promise<unknown>): Promise<number | string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { status?: number }).status ?? (e as Error).message;
  }
};

/**
 * Test saati: adımlar arasında `aralikDk`'da bir, yaşayan cihazlar canlılık gönderir ve tarama çalışır (gerçekçi).
 */
export class Zaman {
  yasayan: { id: string; source: SignalSource; device?: Record<string, unknown> }[] = [];
  private saat: Date | null = null;
  constructor(
    private readonly events: EventService,
    private readonly kisi = KISI,
    public aralikDk = 10,
  ) {}

  private async nabiz(at: Date, haric?: string) {
    for (const d of this.yasayan)
      if (d.id !== haric)
        await teslim('HEARTBEAT', {
          protectedPersonId: this.kisi,
          deviceId: d.id,
          source: d.source,
          occurredAt: at.toISOString(),
          ...(d.device ? { device: d.device } : {}),
        });
  }
  private async ilerle(at: Date) {
    if (this.saat)
      for (let x = dk(this.saat, this.aralikDk); x < at; x = dk(x, this.aralikDk)) {
        await this.nabiz(x);
        await this.events.sweepProtection(x);
      }
    this.saat = at;
  }
  async tara(at: Date) {
    await this.ilerle(at);
    await this.nabiz(at);
    await this.events.sweepProtection(at);
  }
  async gonder(kind: string, at: Date, deviceId: string, source: SignalSource, extra: Record<string, unknown> = {}) {
    await this.ilerle(at);
    await this.nabiz(at, deviceId);
    await teslim(kind, {
      protectedPersonId: this.kisi,
      deviceId,
      source,
      occurredAt: at.toISOString(),
      ...extra,
    });
  }
}

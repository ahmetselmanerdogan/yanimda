import type { Signal } from '@yanimda/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

import type { OutboxWorker } from '../../src/common/outbox.worker';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import type { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import type { AcceptResult } from '../../src/modules/signal/signal.service';
import { createHarness, type Harness, sig } from '../support/harness';

/**
 * G1 (S-A-001 … S-A-052) senaryolarının ortak düzeneği: sinyal gerçek yoldan geçer (kabul → outbox → olay motoru),
 * saat ve zamanlayıcılar sahtedir (`gec` ile ilerler). Başlangıç gündüz 14:00: sonuç testin koştuğu saate bağlı değil.
 */
export const SN = 1000;
export const DK = 60 * SN;
export const SAAT = 60 * DK;
export const GUN = 24 * SAAT;
/** 10 Kasım 2026 14:00 İstanbul. */
export const OGLE = new Date('2026-11-10T11:00:00.000Z');
/** Aynı günün İstanbul duvar saati (UTC+3). */
export const ist = (hhmm: string, gun = '2026-11-10') => new Date(`${gun}T${hhmm}:00.000+03:00`);

export const KISI = '0190a0b0-0000-7000-8000-0000000000a1';
export const OP = 'op-1';
const id = (n: string) => `0190a0b0-0000-7000-8000-00000000${n}`;
/** Kayıtlı cihazlar; `kayitsiz` simülatör adaptörüne düşer (A sınıfı saat). */
export const CIHAZ = {
  saat: id('b001'),
  saat2: id('b002'),
  telefon: id('b003'),
  kolye: id('b004'),
  yuzuk: id('b005'),
  kulaklik: id('b006'),
  kayitsiz: 'sim-kayitsiz',
} as const;
export type Cihaz = keyof typeof CIHAZ;

export interface Gonderi extends Record<string, unknown> {
  /** Cihazın bildirdiği an, sunucu saatinden kaç ms geride (eksi: ileride). */
  gecikme?: number;
  kisi?: string;
}

export interface Dunya {
  h: Harness;
  timers: InMemoryTimers;
  events: EventService;
  chain: ChainService;
  protection: ProtectionService;
  worker: OutboxWorker;
  /** Kabul ile olay motoru arasında geçen süre (ms): gerçekte sıfır değildir, cevap/soru sırası buna bağlıdır. */
  teslimMs: number;
  /** Sinyal gövdesi (göndermeden). */
  govde(cihaz: Cihaz, kind: string, o?: Gonderi): ReturnType<typeof sig>;
  /** Tek istekte bir ya da çok sinyal; outbox işlenir. */
  parti(...s: ReturnType<typeof sig>[]): Promise<AcceptResult>;
  gonder(cihaz: Cihaz, kind: string, o?: Gonderi): Promise<ReturnType<typeof sig>>;
  /** Saati ilerletir; süresi dolan zamanlayıcılar çalışır. */
  gec(ms: number): Promise<void>;
  olaylar(kisi?: string): Promise<Awaited<ReturnType<EventService['get']>>[]>;
  /** Kişinin tek olayı. */
  olay(kisi?: string): Promise<Awaited<ReturnType<EventService['get']>>>;
  denetim(action: string, entity?: string): Promise<Record<string, unknown>[]>;
  /** Bildirim istekleri: `KOD/ALICI`. */
  bildirimler(): Promise<string[]>;
  guncellemeler(): Promise<Record<string, unknown>[]>;
  /** Kişiye özel ayar satırı. */
  ayar(a: { gece?: [string, string]; dusme?: number | null; hareketsiz?: number | null }, kisi?: string): Promise<void>;
  gecePencerisiz(kisi?: string): Promise<void>;
  yeniSurec(): void;
}

let sayac = 0;

/**
 * PGlite içindeki Postgres kendi zamanlayıcısını global setTimeout ile kurar; sahte saatte hesapladığı süre 2^31 ms'yi
 * aşar, 1 ms'ye düşer ve kendini sürekli yeniden kurar (saat ilerletilince test takılır). Üst sınıra kırpılır.
 */
function uzunGecikmeyiKirp() {
  const sahte = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: []) =>
    sahte(fn, Math.min(ms ?? 0, 2 ** 31 - 1), ...a)) as typeof setTimeout;
}

export function dunya(baslangic: Date = OGLE): Dunya {
  const d = {} as Dunya;
  let auditFrom = 0;
  beforeAll(async () => {
    d.h = await createHarness();
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: baslangic });
    uzunGecikmeyiKirp();
    await d.h.reset();
    const [r] = await d.h.rows<{ n: string }>('SELECT coalesce(max(id), 0)::text AS n FROM audit.log');
    auditFrom = Number(r!.n); // audit.log silinmez: yalnız bu testin satırları okunur
    await d.h.pg.exec(`
      INSERT INTO profile.protected_person (id, display_name) VALUES ('${KISI}', 'Deneme');
      INSERT INTO device.device (id, protected_person_id, kind, model_id, category, tier) VALUES
        ('${CIHAZ.saat}', '${KISI}', 'WEAROS_WATCH', NULL, NULL, NULL),
        ('${CIHAZ.saat2}', '${KISI}', 'WEAROS_WATCH', NULL, NULL, NULL),
        ('${CIHAZ.telefon}', '${KISI}', 'ANDROID_PHONE', NULL, NULL, NULL),
        ('${CIHAZ.kolye}', '${KISI}', 'FAKE_PENDANT', 'FAKE_PENDANT_CELL', NULL, NULL),
        ('${CIHAZ.yuzuk}', '${KISI}', 'WEAROS_WATCH', NULL, 'RING', 'C'),
        ('${CIHAZ.kulaklik}', '${KISI}', 'WEAROS_WATCH', NULL, 'EARBUD', 'B');`);
    d.yeniSurec();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await d.h.close();
  });

  d.yeniSurec = () => {
    d.teslimMs = 50;
    d.h.bus.clear();
    d.timers = new InMemoryTimers();
    d.events = d.h.events(d.timers);
    d.chain = new ChainService(d.h.db, d.events, loadProcedures('TR'));
    d.protection = new ProtectionService(d.h.db, d.h.outbox);
    // Satırların `next_attempt_at` varsayılanı veritabanı saatidir; sahte saat onu bekletmesin.
    d.worker = d.h.worker({ now: () => new Date('2100-01-01T00:00:00Z') });
  };
  d.govde = (cihaz, kind, o = {}) => {
    const { gecikme = 0, kisi = KISI, ...extra } = o;
    return sig(kind, {
      idempotencyKey: `${CIHAZ[cihaz]}:${kind}:${String(++sayac).padStart(8, '0')}`,
      deviceId: CIHAZ[cihaz],
      protectedPersonId: kisi,
      occurredAt: new Date(Date.now() - gecikme).toISOString(),
      ...extra,
    });
  };
  d.parti = async (...s) => {
    const r = await d.h.signals.accept(s);
    if (d.teslimMs) await vi.advanceTimersByTimeAsync(d.teslimMs);
    await d.worker.drain();
    return r;
  };
  d.gonder = async (cihaz, kind, o) => {
    const s = d.govde(cihaz, kind, o);
    const r = await d.parti(s);
    if (r.accepted !== 1) throw new Error(`Sinyal kabul edilmedi: ${kind} ${JSON.stringify(r)}`);
    return s;
  };
  d.gec = async (ms) => {
    await vi.advanceTimersByTimeAsync(ms);
    await d.timers.idle();
    await d.worker.drain();
  };
  d.olaylar = async (kisi) => {
    const all = (await d.events.all()).filter((e) => !kisi || e.protectedPersonId === kisi);
    return Promise.all(all.map((e) => d.events.get(e.id)));
  };
  d.olay = async (kisi) => {
    const all = await d.olaylar(kisi);
    if (all.length !== 1) throw new Error(`Tek olay beklenirdi: ${all.map((e) => `${e.type}/${e.state}`).join(', ')}`);
    return all[0]!;
  };
  d.denetim = async (action, entity) =>
    (
      await d.h.rows<{ data: Record<string, unknown> }>(
        `SELECT data FROM audit.log WHERE id > $1 AND action = $2 AND ($3::text IS NULL OR entity_id = $3) ORDER BY id`,
        [auditFrom, action, entity ?? null],
      )
    ).map((r) => r.data);
  const yukler = async (topic: string) =>
    (
      await d.h.rows<{ p: Record<string, unknown> }>(
        `SELECT envelope->'payload' AS p FROM event.outbox WHERE topic = $1 ORDER BY id`,
        [topic],
      )
    ).map((r) => r.p);
  d.bildirimler = async () => (await yukler('notify.requested')).map((p) => `${p.code}/${p.audience}`);
  d.guncellemeler = () => yukler('event.updated');
  d.ayar = async (a, kisi = KISI) => {
    const [bas, bit] = a.gece ?? ['22:00', '08:00'];
    await d.h.pg.query(
      `INSERT INTO event.threshold (protected_person_id, sleep_start, sleep_end, fall_prompt_sec, inactivity_min)
       VALUES ($1, $2, $3, $4, $5)`,
      [kisi, bas, bit, a.dusme ?? null, a.hareketsiz ?? null],
    );
  };
  d.gecePencerisiz = (kisi) => d.ayar({ gece: ['00:00', '00:00'] }, kisi);
  return d;
}

export const gecisler = (e: { transitions: { to: string }[] }) => e.transitions.map((t) => t.to);
export type Sinyal = Signal;
/** HTTP hata kodu (hata yoksa 'ok'). */
export const kod = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { status?: number }).status ?? (e as Error).message;
  }
};

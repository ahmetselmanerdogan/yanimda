import { describe, expect, it, vi } from 'vitest';

import { type Cihaz, DK, dunya, gecisler, type Gonderi, GUN, KISI, OP, SAAT, SN } from './g1-destek';

/** G1 SOS akışı: doğrudan kuyruk, iptal edilemezlik, yineleme, ikinci alarm, bekleyen SOS (S-A-016 … S-A-022). */
const d = dunya();
const DOGRUDAN = ['CREATED', 'ESCALATED', 'OPERATOR_QUEUE'];
const sinyalSayisi = async (anahtar: string) =>
  (
    await d.h.rows<{ n: number }>('SELECT count(*)::int AS n FROM signal.signal WHERE idempotency_key = $1', [anahtar])
  )[0]!.n;
/** Üstlenilmiş olayı istenen duruma getirir. */
const getir = async (id: string, durum: string) => {
  if (durum === 'OPERATOR_QUEUE') return;
  await d.chain.claim(id, OP);
  if (durum === 'CONTACT_CHAIN') await d.chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' });
  if (durum === 'DISPATCH') {
    await d.chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    await d.h.pg.query("UPDATE event.event SET state = 'DISPATCH' WHERE id = $1", [id]);
  }
  expect((await d.events.get(id)).state).toBe(durum);
};

describe('düşme sorusu sürerken SOS', () => {
  it.each([
    [100, 'saat'],
    [100, 'telefon'],
    [59 * SN, 'saat'],
    [59 * SN, 'telefon'],
    [30 * SN, 'kolye'],
  ] as [number, Cihaz][])('S-A-016: %i ms sonra %s SOS → beklemeden P1 kuyruk, tür FALL', async (ms, cihaz) => {
    const dusme = await d.gonder('saat', 'FALL');
    await d.gec(ms);
    const sos = await d.gonder(cihaz, 'SOS');
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
    expect(ev.sourceSignalIds).toEqual([dusme.idempotencyKey, sos.idempotencyKey]);
    expect(d.timers.pendingIds()).toEqual([]);
    await d.gec(2 * DK);
    expect(gecisler(await d.olay()).filter((x) => x === 'OPERATOR_QUEUE')).toHaveLength(1);
  });
});

describe('SOS', () => {
  const KONUM = { lat: 41.01, lng: 28.97, accuracyM: 15, source: 'GPS' };
  it.each(
    (['saat', 'telefon', 'kolye', 'kayitsiz'] as Cihaz[]).flatMap((c) => [true, false].map((k) => [c, k] as const)),
  )('S-A-017: %s, konumlu=%s → soru yok, doğrudan P1 kuyruk', async (cihaz, konumlu) => {
    await d.gonder(cihaz, 'SOS', konumlu ? { location: KONUM } : {});
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'SOS', priority: 1, isTest: false });
    expect(gecisler(ev)).toEqual(DOGRUDAN);
    expect((await d.events.queue()).map((e) => e.id)).toEqual([ev.id]);
    if (konumlu) expect(ev.location).toMatchObject({ lat: 41.01, lng: 28.97 });
    else expect(ev.location ?? null).toBeNull();
  });

  it('S-A-017: 50 kişi aynı anda → 50 ayrı P1 olay, hiçbiri kaybolmaz', async () => {
    const kisiler = Array.from({ length: 50 }, (_, i) => `pp-toplu-${i}`);
    const r = await Promise.all(kisiler.map((kisi) => d.h.signals.accept([d.govde('kayitsiz', 'SOS', { kisi })])));
    expect(r.reduce((n, x) => n + x.accepted, 0)).toBe(50);
    await d.worker.drain();
    const kuyruk = await d.events.queue();
    expect(kuyruk.map((e) => e.protectedPersonId).sort()).toEqual([...kisiler].sort());
    expect(kuyruk.every((e) => e.type === 'SOS' && e.priority === 1 && e.state === 'OPERATOR_QUEUE')).toBe(true);
  });

  it.each([
    ['saat', {}, 0],
    ['saat', {}, 30 * SN],
    ['telefon', { payload: { screen: 'IM_OK' } }, 0],
    ['telefon', { payload: { screen: 'IM_OK' } }, 30 * SN],
  ] as [Cihaz, Gonderi, number][])(
    'S-A-018: SOS sonrası %s cevabı %j, %i ms → iptal edilmez',
    async (cihaz, ek, ms) => {
      await d.gonder('saat', 'SOS');
      if (ms) await d.gec(ms);
      await d.gonder(cihaz, 'CANCEL', ek);
      await d.gonder(cihaz, 'OK', ek);
      const ev = await d.olay();
      expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 });
      // Operatör kişinin "iyiyim" dediğini görür.
      expect(ev.notes.map((n) => n.code)).toEqual(['O-NOTE-LATE-OK']);
      expect(await d.denetim('event.late_answer', ev.id)).toHaveLength(2);
    },
  );
});

describe('aynı SOS yeniden gönderilir', () => {
  it.each([
    [2, SN],
    [10, SN],
    [2, 23 * SAAT + 59 * DK],
    [2, 25 * SAAT], // Redis anahtarı (24 sa) düştü: veritabanı yakalar
  ])('S-A-019: %i kez, %i ms arayla → tek sinyal, tek olay', async (kez, ara) => {
    const s = d.govde('saat', 'SOS');
    expect(await d.parti(s)).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    for (let i = 1; i < kez; i++) {
      await d.gec(ara);
      expect(await d.parti(s)).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    }
    expect(await sinyalSayisi(s.idempotencyKey)).toBe(1);
    expect((await d.olay()).sourceSignalIds).toEqual([s.idempotencyKey]);
  });

  it('S-A-019: 10 eş zamanlı istek → tek sinyal, tek olay, hiçbir istek hata almaz', async () => {
    const s = d.govde('saat', 'SOS');
    const r = await Promise.all(Array.from({ length: 10 }, () => d.h.signals.accept([s])));
    await d.worker.drain();
    expect(r.reduce((n, x) => n + x.accepted, 0)).toBe(1);
    expect(r.reduce((n, x) => n + x.duplicates, 0)).toBe(9);
    expect(await sinyalSayisi(s.idempotencyKey)).toBe(1);
    expect((await d.olay()).type).toBe('SOS');
  });
});

describe('açık olaya ikinci alarm', () => {
  const TURLER = ['SOS', 'FALL', 'INACTIVITY'];
  it.each(
    ['OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'DISPATCH'].flatMap((s) => TURLER.map((t) => [s, t])),
  )('S-A-020: SOS %s iken %s → tek olay; konsola NEW_ALARM', async (durum, tur) => {
    const k1 = await d.gonder('saat', 'SOS');
    const { id } = await d.olay();
    await getir(id, durum!);
    const k2 = await d.gonder('saat', tur!);
    const ev = await d.olay();
    expect(ev).toMatchObject({ id, type: 'SOS', priority: 1, state: durum });
    expect(ev.sourceSignalIds).toEqual([k1.idempotencyKey, k2.idempotencyKey]);
    const yeni = (await d.guncellemeler()).filter((u) => u.reason === 'NEW_ALARM');
    // Karar H24: kuyrukta bekleyen olaya yeni alarm da duyurulur.
    expect(yeni).toEqual([expect.objectContaining({ eventId: id, alarm: tur, priority: 1 })]);
  });

  it.each(['CONFIRMED_OK', 'CANCELLED_BY_USER'].flatMap((s) => TURLER.map((t) => [s, t])))(
    'S-A-021: %s olay beklerken %s → eski kapanır, alarm yeni olay olur',
    async (durum, tur) => {
      await d.gonder('saat', 'SOS');
      const { id } = await d.olay();
      await d.chain.claim(id, OP);
      await d.chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'OK' });
      if (durum === 'CANCELLED_BY_USER')
        await d.h.pg.query('UPDATE event.event SET state = $2 WHERE id = $1', [id, durum]);
      expect((await d.events.get(id)).state).toBe(durum);
      await d.gonder('saat', tur!);
      expect(await d.events.get(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: 'OK' });
      const yeni = (await d.olaylar()).find((e) => e.id !== id)!;
      expect(yeni).toMatchObject({
        type: tur,
        priority: tur === 'INACTIVITY' ? 2 : 1,
        state: tur === 'SOS' ? 'OPERATOR_QUEUE' : 'DEVICE_PROMPT',
      });
      expect(await d.denetim('event.superseded', id)).toEqual([expect.objectContaining({ by: yeni.id, alarm: tur })]);
      // Cevap gelmezse yeni alarm da operatöre ulaşır.
      await d.gec(2 * DK);
      expect((await d.events.get(yeni.id)).state).toBe('OPERATOR_QUEUE');
    },
  );
});

describe('tamponda beklemiş SOS', () => {
  it.each([16 * DK, 6 * SAAT, GUN + SN, 3 * GUN, 30 * GUN])(
    'S-A-022: %i ms eski SOS → P1 kuyruk; operatör basış anını görür',
    async (yas) => {
      await d.gonder('saat', 'HEARTBEAT');
      await d.gec(SN);
      const s = await d.gonder('saat', 'SOS', { gecikme: yas });
      const ev = await d.olay(KISI);
      expect(gecisler(ev)).toEqual(DOGRUDAN);
      expect(ev).toMatchObject({ type: 'SOS', priority: 1, signalAt: s.occurredAt });
      expect(Date.now() - Date.parse(ev.createdAt)).toBeLessThan(SN);
      expect(await d.events.queueItem(ev.id)).toMatchObject({ signalAt: s.occurredAt });
      const [satir] = await d.h.rows<{ time: Date; received_at: Date }>(
        'SELECT time, received_at FROM signal.signal WHERE idempotency_key = $1',
        [s.idempotencyKey],
      );
      expect(new Date(satir!.time).toISOString()).toBe(s.occurredAt);
      expect(Date.parse(String(satir!.received_at)) - Date.parse(s.occurredAt)).toBeGreaterThanOrEqual(yas - SN);
    },
  );

  it.each([10 * DK, 6 * SAAT])(
    'S-A-022: geçmişi olmayan saat %i ms beklemiş kalp atışı + SOS partisi gönderir → gecikme gizlenmez',
    async (yas) => {
      const atis = d.govde('saat', 'HEARTBEAT', { gecikme: yas + DK });
      const s = d.govde('saat', 'SOS', { gecikme: yas });
      // Partide satırlar art arda yazılır; sahte saatte aradaki süre elle ilerletilir.
      await d.h.signals.accept([atis]);
      await vi.advanceTimersByTimeAsync(5);
      await d.parti(s);
      const ev = await d.olay();
      expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1 });
      expect(ev.signalAt).toBe(s.occurredAt);
      // Gecikme mi saat hatası mı bilinemez: operatör gösterilen saate güvenmesin.
      expect(ev.notes.map((n) => n.code)).toEqual(['O-NOTE-CLOCK-UNSURE']);
    },
  );

  it('S-A-022: uzun çevrimdışı kalan saat 250 beklemiş kalp atışı ve 6 saatlik SOS getirir → basış anı görünür', async () => {
    for (let i = 0; i < 3; i++) {
      await d.gonder('saat', 'HEARTBEAT');
      await d.gec(5 * DK);
    }
    await d.gec(27 * SAAT);
    const atislar = Array.from({ length: 250 }, (_, i) =>
      d.govde('saat', 'HEARTBEAT', { gecikme: 6 * SAAT + (250 - i) * 5 * DK }),
    );
    for (let i = 0; i < 250; i += 50) await d.h.signals.accept(atislar.slice(i, i + 50));
    await vi.advanceTimersByTimeAsync(5);
    const s = await d.gonder('saat', 'SOS', { gecikme: 6 * SAAT });
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE', priority: 1, signalAt: s.occurredAt });
    expect(ev.notes).toEqual([]); // saatin doğru olduğu biliniyor
  }, 90_000);

  it('S-A-022: tampon parça parça, dakikalar arayla boşalırsa da gecikme saat kayması sanılmaz', async () => {
    // Her partinin en yeni sinyali farklı gecikmededir; sabit değilse sapma değildir.
    for (const saat of [20, 15, 10, 8]) {
      await d.gonder('saat', 'HEARTBEAT', { gecikme: saat * SAAT });
      await d.gec(5 * DK);
    }
    const s = await d.gonder('saat', 'SOS', { gecikme: 6 * SAAT });
    expect((await d.olay()).signalAt).toBe(s.occurredAt);
  });

  it('S-A-022: saati sürekli 30 dk geri saatin taze SOS’u gecikmiş görünmez, not düşmez', async () => {
    for (let i = 0; i < 4; i++) {
      await d.gonder('saat', 'HEARTBEAT', { gecikme: 30 * DK });
      await d.gec(5 * DK);
    }
    await d.gonder('saat', 'SOS', { gecikme: 30 * DK });
    const ev = await d.olay();
    expect(Math.abs(Date.parse(ev.signalAt!) - Date.now())).toBeLessThan(DK);
    expect(ev.notes).toEqual([]);
  });
});

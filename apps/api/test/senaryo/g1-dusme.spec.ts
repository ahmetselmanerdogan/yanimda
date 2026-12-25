import { describe, expect, it } from 'vitest';

import { OpenApiBody } from '../../src/common/openapi-body';
import { type Cihaz, DK, dunya, gecisler, GUN, KISI, kod, OP, SAAT, SN } from './g1-destek';

/** G1 düşme akışı: soru, iptal, geç cevap, şarj, çevrimdışı teslim (S-A-001 … S-A-015). */
const d = dunya();
const kuyrukta = async (id: string) => (await d.events.queue()).some((e) => e.id === id);
const KUYRUK = ['CREATED', 'DEVICE_PROMPT', 'ESCALATED', 'OPERATOR_QUEUE'];
const IPTAL = ['CREATED', 'DEVICE_PROMPT', 'CANCELLED_BY_USER', 'CLOSED'];

describe('soru cevapsız', () => {
  it.each([
    ['saat', null, 60],
    ['saat', 30, 30],
    ['saat', 90, 90],
    ['kolye', null, 60],
    ['kolye', 30, 30],
    ['kayitsiz', 45, 45],
  ] as [Cihaz, number | null, number][])(
    'S-A-001: %s, aile ayarı %s → %i sn sonra P1 kuyruk, bir sn önce değil',
    async (cihaz, ayar, sn) => {
      if (ayar) await d.ayar({ dusme: ayar });
      await d.gonder(cihaz, 'FALL');
      const ilk = await d.olay();
      expect(ilk).toMatchObject({ type: 'FALL', priority: 1, state: 'DEVICE_PROMPT' });
      await d.gec((sn - 1) * SN);
      expect((await d.olay()).state).toBe('DEVICE_PROMPT');
      await d.gec(SN);
      const ev = await d.olay();
      expect(gecisler(ev)).toEqual(KUYRUK);
      expect(ev.priority).toBe(1);
      expect(await kuyrukta(ev.id)).toBe(true);
    },
  );

  it('S-A-001: soru sürerken süreç ölür (zamanlayıcı kaybolur) → yeni süreçte tarama devralır, bir kez', async () => {
    await d.gonder('saat', 'FALL');
    await d.gec(10 * SN);
    for (const j of d.timers.pendingIds()) await d.timers.cancel(j.split('.')[0]!, 'prompt-expire');
    d.yeniSurec();
    await d.gec(30 * SN); // pencere sürüyor
    expect(await d.events.recoverOverdue()).toBe(0);
    await d.gec(41 * SN); // 60 sn + 20 sn pay geçti
    expect(await d.events.recoverOverdue()).toBe(1);
    expect(await d.events.recoverOverdue()).toBe(0);
    expect(gecisler(await d.olay())).toEqual(KUYRUK);
  });
});

describe('pencere içinde "İyiyim"', () => {
  it.each([
    ['saat', 'CANCEL', 100],
    ['saat', 'OK', 100],
    ['saat', 'CANCEL', 59 * SN],
    ['saat', 'OK', 59 * SN],
    ['kolye', 'CANCEL', 30 * SN],
    ['kayitsiz', 'CANCEL', 59_900],
  ] as [Cihaz, string, number][])(
    'S-A-002: %s %s, %i ms sonra → yanlış alarm kapanır, operatöre hiç düşmez',
    async (cihaz, tur, ms) => {
      await d.gonder(cihaz, 'FALL');
      await d.gec(ms);
      await d.gonder(cihaz, tur);
      await d.gec(2 * DK);
      const ev = await d.olay();
      expect(gecisler(ev)).toEqual(IPTAL);
      expect(ev.confirmedOutcome).toBe('FALSE_ALARM');
      expect(await kuyrukta(ev.id)).toBe(false);
      expect(d.timers.pendingIds()).toEqual([]);
    },
  );

  /** Çevrimdışı saatin düşmesi ve `sn` sonraki kendi iptali, 10 dk sonra tek partide. */
  const cevrimdisi = (sn: number, cihaz: Cihaz = 'saat', kaynak = true) => {
    const dusme = d.govde('saat', 'FALL', { gecikme: 10 * DK });
    const iptal = d.govde(cihaz, 'CANCEL', {
      gecikme: 10 * DK - sn * SN,
      payload: kaynak ? { sourceSignalId: dusme.idempotencyKey } : {},
    });
    return { dusme, iptal };
  };
  // Karar H12 (docs/07 S3.6): kendi düşmesinin, soru süresi + 2 dk içindeki iptali alım sırasından bağımsız geçerlidir.
  it.each([1, 20, 179])(
    'S-A-002: çevrimdışı saat düşmeyi ve %i sn sonraki kendi iptalini aynı partide getirir → operatöre düşmez',
    async (sn) => {
      const { dusme, iptal } = cevrimdisi(sn);
      await d.parti(dusme, iptal);
      await d.gec(2 * DK);
      const ev = await d.olay();
      expect(gecisler(ev)).toEqual(IPTAL);
      expect(ev.confirmedOutcome).toBe('FALSE_ALARM');
      expect(await d.denetim('event.answer_accepted', ev.id)).toEqual([
        { reason: 'OFFLINE_CANCEL', kind: 'CANCEL', idempotencyKey: iptal.idempotencyKey },
      ]);
    },
  );

  it.each([
    ['düşmeden önce', -5, 'saat', true],
    ['soru süresi + 2 dk geçmiş', 181, 'saat', true],
    ['kaynak yazılmamış', 20, 'saat', false],
    ['başka saat', 20, 'saat2', true],
    ['telefon', 20, 'telefon', true],
  ] as [string, number, Cihaz, boolean][])(
    'S-A-002: aynı partideki iptal %s → istisna uygulanmaz, düşme operatöre gider',
    async (_ad, sn, cihaz, kaynak) => {
      const { dusme, iptal } = cevrimdisi(sn, cihaz, kaynak);
      await d.parti(dusme, iptal);
      await d.gec(2 * DK);
      expect(gecisler(await d.olay())).toEqual(KUYRUK);
    },
  );

  it('S-A-002: iptalden sonra aynı saatte yeni düşme varsa eski düşmenin iptali olayı kapatmaz', async () => {
    const { dusme, iptal } = cevrimdisi(20);
    const ikinci = d.govde('saat', 'FALL', { gecikme: 9 * DK });
    await d.parti(dusme, ikinci, iptal);
    await d.gec(2 * DK);
    expect(gecisler(await d.olay())).toEqual(KUYRUK);
  });

  it.each(['tek parti', 'ayrı istekler'])(
    'S-A-002: kolyenin taze düşmesi açıkken saatin 10 dk önceki düşmesi ve iptali gelir (%s) → olay kapanmaz',
    async (nasil) => {
      await d.gonder('kolye', 'FALL');
      const { dusme, iptal } = cevrimdisi(20);
      if (nasil === 'tek parti') await d.parti(dusme, iptal);
      else {
        await d.parti(dusme);
        await d.gec(SN);
        await d.parti(iptal);
      }
      await d.gec(2 * DK);
      expect(gecisler(await d.olay())).toEqual(KUYRUK);
    },
  );
});

describe('kuyruktan sonra gelen "İyiyim"', () => {
  const DURUMLAR = ['OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY'] as const;
  it.each(DURUMLAR.flatMap((s) => [SN, 5 * DK].map((ms) => [s, ms] as const)))(
    'S-A-003: %s, pencere + %i ms → olay kapanmaz; denetim ve tek not',
    async (durum, ms) => {
      const dusme = await d.gonder('saat', 'FALL');
      await d.gec(60 * SN);
      const { id } = await d.olay();
      if (durum !== 'OPERATOR_QUEUE') await d.chain.claim(id, OP);
      if (durum === 'CONTACT_CHAIN') await d.chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' });
      if (durum === 'CONFIRMED_EMERGENCY')
        await d.chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
      expect((await d.olay()).state).toBe(durum);
      await d.gec(ms);
      await d.gonder('saat', 'CANCEL', { payload: { sourceSignalId: dusme.idempotencyKey } });
      await d.gonder('saat', 'OK');
      const ev = await d.olay();
      expect(ev).toMatchObject({ state: durum, priority: 1 });
      expect(ev.notes.map((n) => n.code)).toEqual(['O-NOTE-LATE-OK']);
      expect(await d.denetim('event.late_answer', id)).toHaveLength(2);
      expect(await d.guncellemeler()).toContainEqual(
        expect.objectContaining({ eventId: id, reason: 'NOTE', note: 'O-NOTE-LATE-OK' }),
      );
    },
  );
});

describe('şarj ve düşme', () => {
  it.each([
    ['saat', true, 0],
    ['kolye', true, 0],
    ['saat', false, 1],
    ['kolye', false, 1],
    ['saat', undefined, 1],
    ['kolye', undefined, 1],
  ] as [Cihaz, boolean | undefined, number][])(
    'S-A-004: %s, sinyalde charging=%s → %i olay',
    async (cihaz, charging, n) => {
      const s = d.govde(cihaz, 'FALL', charging === undefined ? {} : { device: { charging } });
      expect(await d.parti(s)).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
      expect(await d.olaylar()).toHaveLength(n);
      expect(await d.denetim('signal.ignored', s.idempotencyKey)).toEqual(
        n ? [] : [{ kind: 'FALL', reason: 'CHARGING_FALL' }],
      );
    },
  );

  it.each([SN, 3 * SAAT])('S-A-005: şarja takıldıktan %i ms sonra şarj bilgisiz düşme → P1 kuyruk', async (ms) => {
    await d.gonder('saat', 'CHARGE_START');
    await d.gec(ms);
    const s = await d.gonder('saat', 'FALL');
    await d.gec(60 * SN);
    expect(await d.olay(KISI)).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
    expect(await d.denetim('signal.ignored', s.idempotencyKey)).toEqual([]);
  });
});

describe('çevrimdışı saat ve gecikmiş düşme', () => {
  const cift = (ms: number) => {
    const ilk = d.govde('saat', 'FALL', { gecikme: ms });
    const cevapsiz = d.govde('saat', 'FALL', {
      gecikme: ms - DK,
      payload: { unconfirmed: true, sourceSignalId: ilk.idempotencyKey },
    });
    return [ilk, cevapsiz] as const;
  };

  it.each(
    [2 * DK, 10 * DK, 6 * SAAT].flatMap((ms) =>
      (['sıralı', 'ters', 'yalnız cevapsız'] as const).map((sira) => [ms, sira] as const),
    ),
  )('S-A-006: %i ms gecikme, %s → tek olay, 60 sn yeniden beklenmeden kuyruk', async (ms, sira) => {
    const [ilk, cevapsiz] = cift(ms);
    await d.parti(...(sira === 'sıralı' ? [ilk, cevapsiz] : sira === 'ters' ? [cevapsiz, ilk] : [cevapsiz]));
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
    expect(ev.sourceSignalIds).toHaveLength(sira === 'yalnız cevapsız' ? 1 : 2);
    expect(d.timers.pendingIds()).toEqual([]);
  });

  it('S-A-006: cevapsız düşme sunucu sorusu dolmadan gelirse soru kesilmez', async () => {
    const ilk = await d.gonder('saat', 'FALL');
    await d.gec(20 * SN);
    await d.gonder('saat', 'FALL', { payload: { unconfirmed: true, sourceSignalId: ilk.idempotencyKey } });
    expect((await d.olay()).state).toBe('DEVICE_PROMPT');
    await d.gec(40 * SN);
    expect((await d.olay()).state).toBe('OPERATOR_QUEUE');
  });

  it.each([61 * SN, 10 * DK, GUN, 3 * GUN])(
    'S-A-007: %i ms geç düşme → P1 kuyruk; operatör basış anını ve gecikmeyi görür',
    async (ms) => {
      await d.gonder('saat', 'HEARTBEAT'); // cihazın saati doğru
      await d.gec(SN);
      const s = await d.gonder('saat', 'FALL', { gecikme: ms });
      const alindi = Date.now();
      await d.gec(60 * SN);
      const ev = await d.olay();
      expect(ev).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE', signalAt: s.occurredAt });
      expect(alindi - Date.parse(ev.createdAt)).toBeLessThan(SN);
      expect(await d.events.queueItem(ev.id)).toMatchObject({ signalAt: s.occurredAt });
    },
  );
});

describe('açık alarm dışı olaya düşme', () => {
  const ac = async (tur: string) => {
    if (tur === 'WATCH_OFF') return void (await d.gonder('saat', 'OFF_BODY'));
    if (tur === 'CALLBACK') return void (await d.gonder('saat', 'CALLBACK_REQUEST'));
    if (tur === 'TEST') return void (await d.gonder('saat', 'TEST'));
    const create = (d.events as unknown as { create(t: string, s: object): Promise<boolean> }).create.bind(d.events);
    await create(tur, { protectedPersonId: KISI, sourceId: `kaynak:${tur}` });
  };
  it.each(['WATCH_OFF', 'CALLBACK', 'TEST', 'FOLLOW_UP', 'COVERAGE_GAP'])(
    'S-A-008: %s açıkken düşme → aynı olay FALL P1, cihaz sorusu açılmadan kuyruk',
    async (tur) => {
      await ac(tur);
      const once = await d.olay();
      expect(once.type).toBe(tur);
      const soru = gecisler(once).filter((x) => x === 'DEVICE_PROMPT').length;
      await d.gonder('saat', 'FALL');
      const ev = await d.olay();
      expect(ev).toMatchObject({ id: once.id, type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE', isTest: false });
      expect(gecisler(ev).filter((x) => x === 'DEVICE_PROMPT')).toHaveLength(soru);
      expect((await d.denetim('event.type_upgraded', ev.id))[0]).toMatchObject({ from: tur, to: 'FALL' });
      expect(d.timers.pendingIds()).toEqual([]);
    },
  );

  it('S-A-008: takılı olmayan saatten düşme P1 açılır ve olay "takılı değildi" bilgisini taşır', async () => {
    await d.gonder('saat', 'HEARTBEAT', { device: { onWrist: false } });
    await d.gonder('saat', 'FALL', { device: { onWrist: false } });
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'FALL', priority: 1 });
    expect(ev.notes.map((n) => n.code)).toEqual(['O-NOTE-NOT-WORN']);
  });
  it.each([
    ['takılı', { device: { onWrist: true } }, []],
    ['takılı bilgisi hiç yok', {}, []],
  ])('S-A-008: %s saatten düşme → "takılı değildi" notu düşmez', async (_ad, ek, notlar) => {
    await d.gonder('saat', 'FALL', ek);
    expect((await d.olay()).notes).toEqual(notlar);
  });
  it('S-A-008: saat çıkarıldı olayı beklerken aynı saatten düşme → olay düşmeye döner, notu taşır', async () => {
    await d.gonder('saat', 'OFF_BODY');
    await d.gonder('saat', 'FALL');
    const ev = await d.olay();
    expect(ev).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
    expect(ev.notes.map((n) => n.code)).toEqual(['O-NOTE-NOT-WORN']);
  });
  it('S-A-008: takılı olmayan saatten düşme yine P1 olay açar, soru sorulur', async () => {
    await d.gonder('saat', 'HEARTBEAT', { device: { onWrist: false } });
    await d.gonder('saat', 'FALL', { device: { onWrist: false } });
    expect(await d.olay()).toMatchObject({ type: 'FALL', priority: 1, state: 'DEVICE_PROMPT' });
  });
});

describe('kapanmış düşmenin geç gelen cevapsız sinyali', () => {
  const kapali = async () => {
    const k1 = await d.gonder('saat', 'FALL');
    await d.gec(SN);
    await d.gonder('saat', 'CANCEL', { payload: { sourceSignalId: k1.idempotencyKey } });
    expect((await d.olay()).state).toBe('CLOSED');
    d.teslimMs = 0; // sınır dakikaları kapanış anından tam ölçülsün
    return k1;
  };
  const cevapsiz = (k1: { idempotencyKey: string }, kaynakli = true) =>
    d.gonder('saat', 'FALL', {
      payload: { unconfirmed: true, ...(kaynakli ? { sourceSignalId: k1.idempotencyKey } : {}) },
    });

  it.each([
    [SN, true],
    [SN, false],
    [5 * DK - SN, true],
    [5 * DK - SN, false],
    [5 * DK, true],
  ])('S-A-009: iptalden %i ms sonra (sourceSignalId: %s) → yeni olay yok, denetimde', async (ms, kaynakli) => {
    const k1 = await kapali();
    await d.gec(ms);
    await cevapsiz(k1, kaynakli);
    const ev = await d.olay();
    expect(await d.denetim('event.answer_ignored', ev.id)).toEqual([
      expect.objectContaining({ reason: 'ALREADY_CANCELLED', kind: 'FALL' }),
    ]);
  });

  it.each([
    [5 * DK - SN, 1],
    [5 * DK, 1],
    [5 * DK + SN, 2],
  ])('S-A-010: kapanıştan %i ms sonra → toplam %i olay', async (ms, n) => {
    const k1 = await kapali();
    await d.gec(ms);
    await cevapsiz(k1);
    const hepsi = await d.olaylar();
    expect(hepsi).toHaveLength(n);
    // Cihaz 60 sn sordu, cevap yok: yeni olay ikinci kez sorulmadan operatöre gider.
    if (n === 2)
      expect(hepsi.find((e) => e.state !== 'CLOSED')).toMatchObject({ type: 'FALL', state: 'OPERATOR_QUEUE' });
  });

  it.each([
    ['OK', SN, 2],
    ['OK', 10 * DK, 2],
    ['EMERGENCY', SN, 2],
    ['UNREACHABLE', SN, 2],
    ['FALSE_ALARM', SN, 1],
    ['FALSE_ALARM', 6 * DK, 2],
  ])('S-A-011: operatör %s ile kapattı, %i ms sonra cevapsız düşme → toplam %i olay', async (sonuc, ms, n) => {
    const k1 = await d.gonder('saat', 'FALL');
    await d.gec(60 * SN);
    const { id } = await d.olay();
    await d.chain.claim(id, OP);
    await d.chain.close(id, OP, { outcome: sonuc, note: 'yakını doğruladı', notified112: sonuc === 'EMERGENCY' });
    await d.gec(ms);
    await cevapsiz(k1);
    const hepsi = await d.olaylar();
    expect(hepsi).toHaveLength(n);
    expect(hepsi.find((e) => e.id === id)!.state).toBe('CLOSED');
    // Güvenli yön: kuşkulu durumda kişi sessizce atlanmaz, P1 yeniden operatöre gider.
    if (n === 2)
      expect(hepsi.find((e) => e.id !== id)).toMatchObject({ type: 'FALL', priority: 1, state: 'OPERATOR_QUEUE' });
  });
});

describe('cevap hangi düşmeye ait', () => {
  /** K1 operatörce kapatıldı, K3 yeni düşme: soru açık. K1'in basış anını döner. */
  const yeniDusme = async () => {
    const k1 = await d.gonder('saat', 'FALL');
    const an = Date.now();
    await d.gec(60 * SN);
    const { id } = await d.olay();
    await d.chain.claim(id, OP);
    await d.chain.close(id, OP, { outcome: 'OK', note: 'yakını doğruladı' });
    await d.gec(10 * DK);
    const k3 = await d.gonder('saat', 'FALL');
    const e2 = (await d.olaylar()).find((e) => e.id !== id)!;
    expect(e2.state).toBe('DEVICE_PROMPT');
    await d.gec(2 * SN);
    return { k1, k3, e2: e2.id, gecikme: Date.now() - an - 20 * SN };
  };

  it.each([
    ['saat, doğrudan, kaynak eski düşme', 'saat', 'eski', {}],
    ['saat, telefon köprüsü, kaynak eski düşme', 'saat', 'eski', { device: { connectivity: 'BLE' } }],
    ['saat, kaynak yok', 'saat', null, {}],
    ['saat, telefon köprüsü, kaynak yok', 'saat', null, { device: { connectivity: 'BLE' } }],
  ] as [string, Cihaz, string | null, object][])(
    'S-A-012: eski düşmenin geciken iptali (%s) yeni düşmeyi kapatmaz',
    async (_ad, cihaz, kaynak, ek) => {
      const { k1, k3, e2, gecikme } = await yeniDusme();
      const payload = kaynak ? { sourceSignalId: k1.idempotencyKey } : {};
      await d.gonder(cihaz, 'CANCEL', { gecikme, payload, ...ek });
      expect((await d.events.get(e2)).state).toBe('DEVICE_PROMPT');
      expect(await d.denetim('event.answer_ignored', e2)).toHaveLength(1);
      // Kendi iptali geçerli.
      await d.gonder('saat', 'CANCEL', { payload: { sourceSignalId: k3.idempotencyKey } });
      expect((await d.events.get(e2)).state).toBe('CLOSED');
    },
  );

  it('S-A-012: telefonun tamponunda kalmış eski "İyiyim"i (olay kimliksiz) yeni düşmeyi kapatmaz', async () => {
    const { e2, gecikme } = await yeniDusme();
    await d.gonder('telefon', 'OK', { gecikme, payload: { screen: 'IM_OK', prompt: 'FALL' } });
    expect((await d.events.get(e2)).state).toBe('DEVICE_PROMPT');
    expect((await d.denetim('event.answer_ignored', e2)).map((a) => a.reason)).toEqual(['BEFORE_PROMPT']);
    await d.gec(60 * SN);
    expect((await d.events.get(e2)).state).toBe('OPERATOR_QUEUE');
    // Aynı eski cevap kuyruktaki olaya da "kişi İyiyim dedi" notu düşürmez; taze cevap düşürür.
    await d.gonder('telefon', 'OK', { gecikme: gecikme + DK, payload: { screen: 'IM_OK' } });
    expect((await d.events.get(e2)).notes).toEqual([]);
    await d.gonder('telefon', 'OK', { payload: { screen: 'IM_OK' } });
    expect((await d.events.get(e2)).notes.map((n) => n.code)).toEqual(['O-NOTE-LATE-OK']);
  });

  const IM_OK = { screen: 'IM_OK' };
  it('S-A-012: telefonun bütün geçmişi tampondan geldiyse de eski "İyiyim" taze sanılmaz', async () => {
    const { e2, gecikme } = await yeniDusme();
    // Aynı partideki kalp atışlarının gecikmesi saat kayması değildir.
    for (let i = 5; i > 0; i--) await d.gonder('telefon', 'HEARTBEAT', { gecikme: gecikme + i * SN });
    await d.gonder('telefon', 'OK', { gecikme, payload: IM_OK });
    expect((await d.events.get(e2)).state).toBe('DEVICE_PROMPT');
  });

  it.each([
    ['saati doğru telefon, taze', 0, 0, true],
    ['saati 30 dk geri telefon, taze', 30 * DK, 0, true],
    ['saati 30 dk geri telefon, 5 dk beklemiş', 30 * DK, 5 * DK, false],
    ['saati doğru telefon, 119 sn önce', 0, 119 * SN, true],
    ['saati doğru telefon, 130 sn önce', 0, 130 * SN, false],
  ])('S-A-012: %s "İyiyim" → sapma düşülerek ölçülür', async (_ad, geri, bekleme, kapanir) => {
    for (let i = 0; i < 4; i++) {
      await d.gonder('telefon', 'HEARTBEAT', { gecikme: geri });
      await d.gec(5 * DK);
    }
    await d.gonder('saat', 'FALL');
    await d.gonder('telefon', 'OK', { gecikme: geri + bekleme, payload: IM_OK });
    expect((await d.olay()).state).toBe(kapanir ? 'CLOSED' : 'DEVICE_PROMPT');
  });

  it.each(['eventId', 'sourceSignalId'])(
    'S-A-012: eski görünen telefon cevabı %s ile bu düşmeye bağlıysa kabul edilir',
    async (alan) => {
      const dusme = await d.gonder('saat', 'FALL');
      const { id } = await d.olay();
      const bag = alan === 'eventId' ? { eventId: id } : { sourceSignalId: dusme.idempotencyKey };
      await d.gonder('telefon', 'OK', { gecikme: 30 * DK, payload: { ...IM_OK, ...bag } });
      expect((await d.olay()).state).toBe('CLOSED');
    },
  );

  it.each([
    ['yok', undefined, true],
    ['yanlış', '00000000-0000-7000-8000-000000000999', false],
    ['doğru', 'KENDI', true],
    ['sayı', 42, true], // tanınmayan alan yok sayılır; alarmı açan cihazın cevabı geçerli
  ])('S-A-013: payload.eventId %s', async (_ad, eventId, kapanir) => {
    await d.gonder('saat', 'FALL');
    const { id } = await d.olay();
    const payload = eventId === undefined ? {} : { eventId: eventId === 'KENDI' ? id : eventId };
    await d.gonder('saat', 'OK', { payload });
    expect((await d.olay()).state).toBe(kapanir ? 'CLOSED' : 'DEVICE_PROMPT');
    if (!kapanir) {
      expect((await d.denetim('event.answer_ignored', id)).map((a) => a.reason)).toEqual(['OTHER_EVENT']);
      await d.gonder('saat', 'OK', { payload: { eventId: id } });
      expect((await d.olay()).state).toBe('CLOSED');
    }
  });

  it.each([
    ['tek parti', null, true],
    ['iki istek', 0, true],
    ['iki istek', 5 * SN, true],
    ['iki istek, kaynaksız', 5 * SN, false],
  ])(
    'S-A-014: önce CANCEL sonra FALL (%s, ara %s ms) → düşme yutulmaz, süre dolunca kuyruk',
    async (_ad, ara, kaynakli) => {
      const dusme = d.govde('saat', 'FALL', { gecikme: 20 * SN });
      const iptal = d.govde('saat', 'CANCEL', kaynakli ? { payload: { sourceSignalId: dusme.idempotencyKey } } : {});
      if (ara === null) expect(await d.parti(iptal, dusme)).toMatchObject({ accepted: 2 });
      else {
        await d.parti(iptal);
        expect(await d.olaylar()).toEqual([]);
        await d.gec(ara);
        await d.parti(dusme);
      }
      expect((await d.olay()).state).toBe('DEVICE_PROMPT');
      await d.gec(60 * SN);
      expect(gecisler(await d.olay())).toEqual(KUYRUK);
    },
  );
});

describe('aile ayarı', () => {
  const govde = new OpenApiBody('setThresholds');
  it.each([
    [29, 400],
    [30, 'ok'],
    [45, 'ok'],
    [90, 'ok'],
    [91, 400],
    [45.5, 400],
    [null, 'ok'],
  ])('S-A-015: PUT thresholds fallPromptSec=%s → %s', async (v, beklenen) => {
    expect(await kod((async () => govde.transform({ fallPromptSec: v }))())).toBe(beklenen);
  });

  it.each([
    [30, 30],
    [45, 45],
    [90, 90],
    [null, 60],
  ])('S-A-015: fallPromptSec=%s → gerçek soru %i sn', async (v, sn) => {
    await d.ayar({ dusme: v });
    await d.gonder('saat', 'FALL');
    const ev = await d.olay();
    const soruldu = ev.transitions.find((t) => t.to === 'DEVICE_PROMPT')!.at;
    expect(Date.parse(ev.devicePromptUntil!) - Date.parse(soruldu)).toBe(sn * SN);
    expect(d.timers.delayOf(`${ev.id}.prompt-expire`)).toBe(sn * SN);
    await d.gec((sn + 1) * SN);
    expect((await d.olay()).state).toBe('OPERATOR_QUEUE');
  });
});

import { describe, expect, it } from 'vitest';

import { CIHAZ, type Cihaz, DK, dunya, GUN, ist, KISI, OP, SAAT, SN } from './g1-destek';

/** G1 cihaz saati kayması (S-A-023 … S-A-025): canlılık alım anından, durum sırası düzeltilmiş olay anından. */
const d = dunya();
const cihazSatiri = async (c: Cihaz) =>
  (
    await d.h.rows<{ last_seen_at: Date; on_wrist: boolean | null; battery_pct: number | null }>(
      'SELECT last_seen_at, on_wrist, battery_pct FROM device.device WHERE id::text = $1',
      [CIHAZ[c]],
    )
  )[0]!;
const ozet = async (c: Cihaz) => (await d.protection.coverage.devices(KISI)).find((x) => x.id === CIHAZ[c])!;

describe('S-A-023 saati ileri cihaz', () => {
  const KAYMALAR = [16 * DK, 2 * SAAT, 2 * GUN, 365 * GUN];
  it.each(
    KAYMALAR.flatMap((k) =>
      [
        ['HEARTBEAT', {}],
        ['SOS', {}],
        ['HEARTBEAT', { device: { onWrist: true, batteryPct: 80, connectivity: 'BLE' } }],
      ].map(([tur, ek]) => [k, tur, ek] as [number, string, object]),
    ),
  )('S-A-023: +%i ms %s %j sonrası gerçek çıkarma ve pil uygulanır', async (kayma, tur, ek) => {
    await d.gonder('saat', tur, { gecikme: -kayma, device: { onWrist: true, batteryPct: 80 }, ...ek });
    expect((await cihazSatiri('saat')).last_seen_at.getTime()).toBeLessThanOrEqual(Date.now());
    if (tur === 'SOS') expect(await d.olay()).toMatchObject({ type: 'SOS', state: 'OPERATOR_QUEUE' });
    await d.gec(DK);
    await d.gonder('saat', 'OFF_BODY');
    await d.gonder('saat', 'BATTERY', { value: 3 });
    expect((await d.protection.status(KISI)).watch.onWrist).toBe(false);
    expect(await ozet('saat')).toMatchObject({ onBody: false, batteryPct: 3 });
    expect(await cihazSatiri('saat')).toMatchObject({ on_wrist: false, battery_pct: 3 });
    // Çıkarma olayı (SOS açıkken kişi başına tek olay kuralı: SOS korunur).
    expect((await d.olay()).type).toBe(tur === 'SOS' ? 'SOS' : 'WATCH_OFF');
  });

  it.each([16 * DK, 2 * GUN])('S-A-023: telefon +%i ms ileri → susunca çevrimiçi kalmaz', async (kayma) => {
    await d.gonder('telefon', 'HEARTBEAT', { gecikme: -kayma });
    expect((await ozet('telefon')).online).toBe(true);
    await d.gec(40 * DK);
    expect((await ozet('telefon')).online).toBe(false);
  });

  it.each([
    [59 * SN, false],
    [60 * SN, false],
    [61 * SN, true],
  ])('S-A-023: sınır +%i ms → olay anı alım anına çekilir: %s', async (kayma, cekilir) => {
    const s = await d.gonder('saat', 'HEARTBEAT', { gecikme: -kayma });
    const [r] = await d.h.rows<{ time: Date; received_at: Date }>(
      'SELECT time, received_at FROM signal.signal WHERE idempotency_key = $1',
      [s.idempotencyKey],
    );
    expect(r!.time.getTime()).toBe(cekilir ? r!.received_at.getTime() : Date.parse(s.occurredAt));
  });

  it('S-A-023: ileri saatli SOS yeniden gönderilirse (alım anı değişir) ikinci olay açılmaz', async () => {
    const s = d.govde('saat', 'SOS', { gecikme: -2 * GUN });
    await d.parti(s);
    await d.gec(5 * SN);
    expect(await d.parti(s)).toMatchObject({ accepted: 0, duplicates: 1 });
    await d.h.redis.flushall(); // Redis kaydı kaybolsa da veritabanı yakalar
    await d.gec(5 * SN);
    expect(await d.parti(s)).toMatchObject({ accepted: 0, duplicates: 1 });
    expect((await d.olay()).sourceSignalIds).toHaveLength(1);
  });
});

describe('S-A-024 saati geri kalmış cihaz', () => {
  const GERI = [14 * DK, 15 * DK, 16 * DK, 6 * SAAT];
  it.each(GERI)('S-A-024: −%i ms, B sınıfı cihaz → çevrimiçi; 31 dk susunca çevrimdışı', async (kayma) => {
    await d.gonder('kulaklik', 'HEARTBEAT', { gecikme: kayma, device: { onWrist: true } });
    expect(await ozet('kulaklik')).toMatchObject({ tier: 'B', online: true });
    await d.gec(29 * DK);
    expect((await ozet('kulaklik')).online).toBe(true);
    await d.gec(2 * DK);
    expect((await ozet('kulaklik')).online).toBe(false);
  });

  it.each(GERI.flatMap((k) => (['saat', 'telefon'] as Cihaz[]).map((c) => [k, c] as const)))(
    'S-A-024: −%i ms, %s → çevrimiçi; SOS P1, arama adımı çevrimdışı diye atlanmaz',
    async (kayma, cihaz) => {
      await d.gonder(cihaz, 'HEARTBEAT', { gecikme: kayma, device: { onWrist: true } });
      expect((await ozet(cihaz)).online).toBe(true);
      await d.gec(DK);
      await d.gonder(cihaz, 'SOS', { gecikme: kayma });
      const { id } = await d.olay();
      expect(await d.olay()).toMatchObject({ type: 'SOS', priority: 1, state: 'OPERATOR_QUEUE' });
      await d.chain.claim(id, OP);
      const adimlar = await d.h.rows<{ target: string; result: string | null }>(
        'SELECT s.target, s.result FROM chain.chain_step s JOIN chain.chain_run r ON r.id = s.run_id WHERE r.event_id = $1',
        [id],
      );
      const hedef = cihaz === 'saat' ? 'WATCH' : 'ELDER_PHONE';
      expect(adimlar.length).toBeGreaterThan(0);
      expect(adimlar.filter((x) => x.target === hedef && x.result === 'OFFLINE_SKIPPED')).toEqual([]);
      const durum = await d.protection.status(KISI);
      expect((cihaz === 'saat' ? durum.watch : durum.phone).connection).toBe('ONLINE');
      // Gerçekten susunca çevrimdışı olur.
      await d.gec(31 * DK);
      expect((await ozet(cihaz)).online).toBe(false);
    },
  );

  it('S-A-024: gerçekten susmuş saat (31 dk) çevrimdışı görünür', async () => {
    await d.gonder('saat', 'HEARTBEAT', { device: { onWrist: true } });
    await d.gec(31 * DK);
    expect((await ozet('saat')).online).toBe(false);
  });
});

describe('S-A-025 saat kaymasıyla gece kararı', () => {
  it.each([
    ['20:30', -2 * SAAT, true], // 2 sa ileri: gece sayılmaz
    ['21:59', 0, true],
    ['21:59', -DK, true], // 1 dk ileri, kırpma sınırının içinde
    ['22:00', 0, false],
    ['22:30', -2 * SAAT, false],
  ])('S-A-025: gerçek saat %s, gecikme %i ms, çıkarma → olay: %s', async (saat, gecikme, acilir) => {
    await d.gec(ist(saat).getTime() - Date.now() - (saat === '21:59' && gecikme ? 10 * SN : 0));
    await d.gonder('saat', 'HEARTBEAT', { gecikme, device: { onWrist: true } });
    await d.gonder('saat', 'OFF_BODY', { gecikme });
    expect((await d.olaylar()).filter((e) => e.type === 'WATCH_OFF' && e.state !== 'CLOSED')).toHaveLength(
      acilir ? 1 : 0,
    );
  });

  it('S-A-025: 2 sa geri saat gece 23:00 çıkarılırsa → kişi gece rahatsız edilmez, operatöre düşmez', async () => {
    await d.gec(ist('23:00').getTime() - Date.now());
    await d.gonder('saat', 'HEARTBEAT', { gecikme: 2 * SAAT, device: { onWrist: true } });
    await d.gonder('saat', 'OFF_BODY', { gecikme: 2 * SAAT });
    await d.events.sweepProtection(new Date());
    await d.gec(5 * SAAT);
    expect(await d.events.queue()).toEqual([]);
    expect(await d.bildirimler()).not.toContain('P-WATCH-OFF-2H/ELDER');
  });
});

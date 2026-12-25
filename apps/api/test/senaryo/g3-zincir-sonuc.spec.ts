import type { KafkaEnvelope, NotifyRequest, StepResult } from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { LocalBus } from '../../src/common/bus';
import { ChainService } from '../../src/modules/chain/chain.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { staticRules } from '../../src/modules/event/rules.loader';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import { TelephonyService, type WebhookKind } from '../../src/modules/telephony/telephony.service';
import { createHarness, type Harness } from '../support/harness';
import { denetim, kur, type Kurulum, kuyrukta, PACK, saniye, sonuc, uyarilar, yayin } from './g3-kurulum';

/** Adım sonucunun olaya etkisi: iyi, acil, değerlendirmesiz, cevap yok, meşgul, yanlış numara, sessiz hat. */
let h: Harness;
let k: Kurulum;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  k = kur(h);
});
afterAll(async () => {
  await h.close();
});

const OP = 'op-1';
type Adim = Awaited<ReturnType<ChainService['get']>>;
const adimlar = (v: Adim) => v.chain!.steps;
const siradaki = (v: Adim) => adimlar(v).find((s) => s.n === v.chain!.current);

const anahtarli = (person: string) =>
  new TelephonyService(h.db, h.outbox, null, null, {}).setContacts(person, [
    { role: 'WATCH', phone: '+905550000005' },
    { role: 'ELDER', phone: '+905550000012' },
    { role: 'CONTACT', priority: 1, phone: '+905550000023' },
    { role: 'CONTACT', priority: 2, phone: '+905550000024' },
    { role: 'NEIGHBOR', priority: 1, phone: '+905550000035', hasKey: true },
  ]);

/** Üstlenilmiş olay; n. adımdan öncekilere "cevap yok" yazılır. */
async function adimda(tur: string, n: number, person = 'pp-1') {
  if (n > 5) await anahtarli(person); // anahtar sahibi yoksa o adım kendiliğinden atlanır
  const id = await kuyrukta(k, tur, person);
  await k.chain.claim(id, OP);
  for (let i = 1; i < n; i++) await k.chain.stepResult(id, i, OP, { result: 'NO_ANSWER' });
  return id;
}

describe('kişi iyi', () => {
  it.each(([1, 3, 5] as const).flatMap((n) => (['OK', 'FALSE_ALARM'] as const).map((c) => [n, c] as const)))(
    'S-B-037: %i. adımda "ulaşıldı, iyi" → CONFIRMED_OK, kalanlar atlandı, %s ile kapanır',
    async (n, cikti) => {
      const id = await adimda('SOS', n);
      const yakin = n === 5;
      const v = await k.chain.stepResult(id, n, OP, {
        result: 'REACHED',
        assessment: 'OK',
        ...(yakin ? { withPerson: true } : {}),
      });
      expect(v.event.state).toBe('CONFIRMED_OK');
      for (const s of adimlar(v).filter((x) => x.n > n))
        expect([s.kind, s.result, s.reason]).toEqual([s.kind, 'SKIPPED', 'resolved']);
      await k.chain.close(id, OP, { outcome: cikti, note: 'kişi iyi' });
      expect(await k.events.get(id)).toMatchObject({ state: 'CLOSED', confirmedOutcome: cikti });
      expect(await yayin(h, 'event.false_alarm')).toHaveLength(cikti === 'FALSE_ALARM' ? 1 : 0);
      expect(await h.rows('SELECT 1 FROM event.dispatch')).toEqual([]);
      expect(await uyarilar(h, id)).toEqual([]);
    },
  );

  it.each([
    ['yanında değil', { withPerson: false }],
    ['belirtilmedi', {}],
  ])(
    'S-B-037: yakın "iyidir" dedi ama kişinin yanında olduğu %s → teyit sayılmaz, zincir sürer (kurul kararı)',
    async (_ad, ek) => {
      const id = await adimda('SOS', 5);
      const v = await k.chain.stepResult(id, 5, OP, { result: 'REACHED', assessment: 'OK', ...ek });
      expect(v.event.state).toBe('CONTACT_CHAIN');
      expect(adimlar(v)[4]).toMatchObject({ result: 'REACHED', reason: 'O-STEP-OK-NOT-WITH' });
      expect(v.chain!.current).toBeGreaterThan(5);
      expect(await denetim(h, 'chain.step.result', id)).not.toEqual([]);
    },
  );
});

describe('kişi acil', () => {
  it.each([
    ['SOS', 1],
    ['SOS', 2],
    ['SOS', 5],
    ['FALL', 1],
    ['FALL', 2],
    ['FALL', 5],
    ['TEST', 1],
    ['TEST', 2],
  ])('S-B-038: %s olayında %i. adım "acil" → CONFIRMED_EMERGENCY, sıradaki adım 112', async (tur, n) => {
    const id = await adimda(tur, n);
    const v = await k.chain.stepResult(id, n, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    expect(v.event.state).toBe('CONFIRMED_EMERGENCY');
    expect(siradaki(v)).toMatchObject({ kind: 'CALL_112', required: true });
    expect(siradaki(v)!.result ?? null).toBeNull();
    expect(adimlar(v).filter((s) => s.kind === 'CALL_112')).toHaveLength(1);
    for (const s of adimlar(v).filter((x) => x.n > n && x.kind !== 'CALL_112'))
      expect([s.kind, s.result, s.reason]).toEqual([s.kind, 'SKIPPED', 'emergency']);
    expect(await sonuc(k.chain.close(id, OP, { outcome: 'OK', note: 'x' }))).toMatch(/^409/);
    const son = await k.chain.stepResult(id, siradaki(v)!.n, OP, { result: 'REACHED' });
    expect(son.event.state).toBe('DISPATCH');
  });

  it('S-B-038: acil teyidinden 60 sn sonra 112 aranmadıysa kalıcı O-EMERGENCY-NO-112; aranınca kapanır', async () => {
    const id = await adimda('SOS', 1);
    const v = await k.chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    await k.ladder.sweep(saniye(new Date(), 50));
    expect(await uyarilar(h, id)).not.toContain('O-EMERGENCY-NO-112');
    await k.ladder.sweep(saniye(new Date(), 61));
    expect(await uyarilar(h, id)).toContain('O-EMERGENCY-NO-112');
    await k.chain.stepResult(id, siradaki(v)!.n, OP, { result: 'REACHED' });
    await k.ladder.sweep(saniye(new Date(), 70));
    const acik = await h.rows(
      "SELECT 1 FROM event.supervisor_alert WHERE code = 'O-EMERGENCY-NO-112' AND resolved_at IS NULL",
    );
    expect(acik).toEqual([]);
  });
});

describe('zincir sürer', () => {
  it.each([
    ['kişi', 2, 3],
    ['yakın', 4, 5],
  ])(
    'S-B-039: %s adımında (%i) ulaşıldı ama değerlendirme yok → teyit yok, sıradaki adım %i',
    async (_ad, n, sonraki) => {
      const id = await adimda('SOS', n);
      const v = await k.chain.stepResult(id, n, OP, { result: 'REACHED' });
      expect(v.event.state).toBe('CONTACT_CHAIN');
      expect(v.chain!.current).toBe(sonraki);
      expect(adimlar(v).filter((s) => s.n > n && s.result)).toEqual([]);
      // Durumu öğrenilmeyen kişide 112 son sınırı durmaz.
      await k.ladder.sweep(saniye(new Date(), 200));
      expect(await uyarilar(h, id)).toContain('O-112-DEADLINE');
    },
  );

  it.each(['SOS', 'FALL', 'INACTIVITY'])(
    'S-B-040: %s: her adıma "cevap yok" → son adım 112; 112 atlanmaz',
    async (tur) => {
      const id = await kuyrukta(k, tur, 'pp-1');
      let v = await k.chain.claim(id, OP);
      expect(v.event.state).toBe('OPERATOR_ASSIGNED');
      // Rehberde anahtar sahibi yok: o adım kendiliğinden atlanır, geri kalanların hepsi sırayla gelir.
      const beklenenSira = adimlar(v)
        .filter((s) => s.kind !== 'CALL_KEY_HOLDER')
        .map((s) => s.n);
      const gorulen: number[] = [];
      while (siradaki(v)!.kind !== 'CALL_112') {
        gorulen.push(v.chain!.current!);
        v = await k.chain.stepResult(id, v.chain!.current!, OP, { result: 'NO_ANSWER' });
        expect(v.event.state).toBe('CONTACT_CHAIN'); // ilk sonuçtan itibaren
      }
      expect([...gorulen, v.chain!.current]).toEqual(beklenenSira);
      expect(await denetim(h, 'chain.step.result', id)).toHaveLength(gorulen.length);
      // 112 de cevap vermezse zincir bitmez: yeni 112 adımı açılır.
      const n112 = v.chain!.current!;
      v = await k.chain.stepResult(id, n112, OP, { result: 'NO_ANSWER' });
      expect(siradaki(v)).toMatchObject({ kind: 'CALL_112', n: n112 + 1 });
      // Yanlış sırada sonuç yazılamaz.
      expect(await sonuc(k.chain.stepResult(id, 1, OP, { result: 'NO_ANSWER' }))).toMatch(/^409/);
    },
  );

  it.each([
    ['saat', 1],
    ['telefon', 2],
    ['1. yakın', 4],
  ])('S-B-041: %s meşgul → "meşgul" diye kaydedilir, sıradaki adıma geçilir', async (_ad, n) => {
    const id = await adimda('SOS', n);
    const v = await k.chain.stepResult(id, n, OP, { result: 'BUSY' });
    expect(adimlar(v)[n - 1]!.result).toBe('BUSY');
    expect(v.chain!.current).toBe(n + 1);
    expect((await denetim(h, 'chain.step.result', id)).at(-1)!.data).toMatchObject({ n, result: 'BUSY' });
  });

  it('S-B-041: meşgul çıkan 1. yakın, liste bitince yeniden denenebilir', async () => {
    const id = await adimda('SOS', 4);
    await k.chain.stepResult(id, 4, OP, { result: 'BUSY' });
    await k.chain.stepResult(id, 5, OP, { result: 'NO_ANSWER' });
    expect(await sonuc(k.chain.reopen(id, 4, OP, { reason: 'meşguldü, yeniden dene' }))).toBe('ok');
    expect((await k.chain.get(id)).chain!.current).toBe(4);
    expect((await denetim(h, 'chain.step.reopened', id)).at(-1)!.data).toMatchObject({ n: 4, was: { result: 'BUSY' } });
  });

  it.each([
    ['kişinin meşgul telefonu', 2, 'BUSY'],
    ['cevap vermeyen yakın', 4, 'NO_ANSWER'],
    ['numarası yanlış yakın', 4, 'WRONG_NUMBER'],
  ])('S-B-041: %s geri açılmaz (409)', async (_ad, n, result) => {
    const id = await adimda('SOS', n);
    await k.chain.stepResult(id, n, OP, { result });
    expect(await sonuc(k.chain.reopen(id, n, OP, { reason: 'yeniden dene' }))).toBe('409 O-ERR-STEP-NOT-SKIPPED');
  });

  it.each([
    ['kişinin telefonu', 2],
    ['1. yakın', 4],
    ['anahtar sahibi', 6],
  ])('S-B-042: %s yanlış numara → kaydedilir, zincir durmadan sıradaki adıma geçer', async (_ad, n) => {
    const id = await adimda('SOS', n);
    const v = await k.chain.stepResult(id, n, OP, { result: 'WRONG_NUMBER' });
    expect(adimlar(v)[n - 1]!.result).toBe('WRONG_NUMBER');
    expect(v.chain!.current).toBe(n + 1);
    expect(v.event.state).toBe('CONTACT_CHAIN');
  });

  describe('S-B-042: yanlış numara izsiz kalmaz (T-113)', () => {
    const haber = async (id: string) =>
      ((await yayin(h, 'notify.requested', id)) as unknown as NotifyRequest[]).filter((n) =>
        n.code.startsWith('F-NUMBER-WRONG'),
      );
    const kapaninca = async (id: string) => {
      const bus = new LocalBus();
      k.chain.subscribe(bus);
      const ev = (await yayin(h, 'event.closed')).find((e) => e.id === id);
      const z = { payload: ev } as unknown as KafkaEnvelope<unknown>;
      await bus.deliver('event.closed', z);
      await bus.deliver('event.closed', z); // yeniden teslim
      return (await k.events.all()).filter((e) => e.id !== id);
    };

    it.each([
      ['kişinin telefonu', 2, 'F-NUMBER-WRONG-PERSON', undefined],
      ['1. yakın', 4, 'F-NUMBER-WRONG-CONTACT', { n: 1 }],
      ['anahtar sahibi komşu', 6, 'F-NUMBER-WRONG-NEIGHBOR', undefined],
    ])('S-B-042: %s → hesap sahibine haber, olay kapanınca tek P4 geri arama', async (_ad, n, code, vars) => {
      await anahtarli('pp-1');
      const id = await adimda('SOS', n);
      await k.chain.stepResult(id, n, OP, { result: 'WRONG_NUMBER' });
      const [b, ...fazla] = await haber(id);
      expect(fazla).toEqual([]);
      expect(b).toMatchObject({ code, audience: 'FAMILY', memberRole: 'OWNER' });
      expect(b!.vars).toEqual(vars);
      const [kayit] = await h.rows<{ id: string }>('SELECT id FROM profile.contact WHERE phone_e164 = $1', [
        { 2: '+905550000012', 4: '+905550000023', 6: '+905550000035' }[n],
      ]);
      expect(b!.dedupeKey).toBe(`wrong-number:${id}:${kayit!.id}`);
      expect(JSON.stringify(await h.rows('SELECT envelope FROM event.outbox'))).not.toContain('555000');
      expect(JSON.stringify(await h.rows('SELECT data FROM audit.log WHERE entity_id = $1', [id]))).not.toContain(
        '555000',
      );
      await k.chain.close(id, OP, { outcome: 'FALSE_ALARM', note: 'komşu doğruladı' });
      const isler = await kapaninca(id);
      expect(isler.map((e) => [e.type, e.priority, e.state])).toEqual([['CALLBACK', 4, 'OPERATOR_QUEUE']]);
      expect((await k.events.get(isler[0]!.id)).transitions[0]!.note).toBe(t('O-NOTE-WRONG-NUMBER'));
    });

    it('S-B-042: numara doğruysa ve test olayında ne haber ne geri arama', async () => {
      const id = await adimda('SOS', 3);
      await k.chain.close(id, OP, { outcome: 'FALSE_ALARM', note: 'x' });
      expect([await haber(id), await kapaninca(id)]).toEqual([[], []]);
      const deneme = await kuyrukta(k, 'SOS', 'pp-2');
      await h.rows('UPDATE event.event SET is_test = true WHERE id = $1', [deneme]);
      const v = await k.chain.claim(deneme, OP);
      await k.chain.stepResult(deneme, v.chain!.current!, OP, { result: 'WRONG_NUMBER' });
      await k.chain.close(deneme, OP, { outcome: 'TEST', note: 'x' });
      expect(await haber(deneme)).toEqual([]);
      expect((await kapaninca(deneme)).filter((e) => e.id !== id)).toEqual([]);
    });

    it('S-B-042: geri arama da yanlış numarayla biterse yeni geri arama açılmaz', async () => {
      const id = await adimda('SOS', 2);
      await k.chain.stepResult(id, 2, OP, { result: 'WRONG_NUMBER' });
      await k.chain.close(id, OP, { outcome: 'FALSE_ALARM', note: 'x' });
      const [geri] = await kapaninca(id);
      await k.events.claim(geri!.id, OP);
      await k.chain.stepResult(geri!.id, 1, OP, { result: 'WRONG_NUMBER' });
      await k.chain.close(geri!.id, OP, { outcome: 'UNREACHABLE', note: 'x' });
      expect((await kapaninca(geri!.id)).map((e) => e.id)).toEqual([id]);
    });

    describe('kişinin başka açık olayı varken geri arama kaybolmaz', () => {
      /** Kapanışı, yeniden başlamış gibi yeni bir servis örneğine iki kez teslim eder. */
      const teslim = async (id: string) => {
        const yeni = new ChainService(h.db, k.events, loadProcedures('TR'), undefined, undefined, staticRules(PACK));
        const bus = new LocalBus();
        yeni.subscribe(bus);
        const ev = (await yayin(h, 'event.closed')).find((e) => e.id === id);
        expect(ev).toBeDefined();
        for (let i = 0; i < 2; i++)
          await bus.deliver('event.closed', { payload: ev } as unknown as KafkaEnvelope<unknown>);
      };
      const olaylar = async (type?: string) => (await k.events.all()).filter((e) => !type || e.type === type);
      const yanlisNumarali = async () => {
        const id = await adimda('SOS', 2);
        await k.chain.stepResult(id, 2, OP, { result: 'WRONG_NUMBER' });
        return id;
      };
      const kapat = async (id: string) => {
        await k.events.claim(id, OP);
        await k.chain.close(id, OP, { outcome: 'FALSE_ALARM', note: 'x' });
        await teslim(id);
      };

      it('S-B-042: "iyi" teyitli olay yeni SOS ile kapandı → geri arama SOS kapanınca açılır', async () => {
        const ilk = await yanlisNumarali();
        await k.chain.stepResult(ilk, 3, OP, { result: 'REACHED', assessment: 'OK' });
        const sos = await kuyrukta(k, 'SOS', 'pp-1');
        expect((await k.events.get(ilk)).state).toBe('CLOSED');
        await teslim(ilk);
        expect(await olaylar('CALLBACK')).toEqual([]);
        expect((await k.events.get(sos)).sourceSignalIds).toHaveLength(1);
        await kapat(sos);
        expect(await olaylar('CALLBACK')).toMatchObject([
          { priority: 4, state: 'OPERATOR_QUEUE', sourceSignalIds: [`wrong-number:${ilk}`] },
        ]);
      });

      it('S-B-042: açık olay geri arama isteğiyse de bekler, o kapanınca açılır', async () => {
        const ilk = await yanlisNumarali();
        await k.chain.close(ilk, OP, { outcome: 'FALSE_ALARM', note: 'x' });
        const istek = await kuyrukta(k, 'CALLBACK_REQUEST', 'pp-1');
        await teslim(ilk);
        expect(await olaylar('CALLBACK')).toMatchObject([{ id: istek, sourceSignalIds: [expect.anything()] }]);
        await kapat(istek);
        expect(
          (await olaylar('CALLBACK')).map((e) => [e.state, e.sourceSignalIds[0] === `wrong-number:${ilk}`]),
        ).toEqual([
          ['CLOSED', false],
          ['OPERATOR_QUEUE', true],
        ]);
      });

      it('S-B-042: kuyruktaki geri arama SOS’a dönüştüyse SOS kapanınca yeniden açılır (bir kez)', async () => {
        const ilk = await yanlisNumarali();
        await k.chain.close(ilk, OP, { outcome: 'FALSE_ALARM', note: 'x' });
        await teslim(ilk);
        const [geri] = await olaylar('CALLBACK');
        await kuyrukta(k, 'SOS', 'pp-1');
        expect((await k.events.get(geri!.id)).type).toBe('SOS');
        await kapat(geri!.id);
        const [yeni, ...fazla] = await olaylar('CALLBACK');
        expect(fazla).toEqual([]);
        expect(yeni).toMatchObject({ priority: 4, state: 'OPERATOR_QUEUE' });
        await kapat(yeni!.id); // geri arama yapıldı: iş bitti
        expect((await olaylar('CALLBACK')).filter((e) => e.state !== 'CLOSED')).toEqual([]);
      });

      it('S-B-042: bekleyen iki yanlış numara tek geri aramada birleşir', async () => {
        const ilk = await yanlisNumarali();
        await k.chain.stepResult(ilk, 3, OP, { result: 'REACHED', assessment: 'OK' });
        const sos = await kuyrukta(k, 'SOS', 'pp-1');
        await teslim(ilk);
        await k.chain.claim(sos, OP);
        await k.chain.stepResult(sos, 1, OP, { result: 'WRONG_NUMBER' });
        await kapat(sos);
        expect(await olaylar('CALLBACK')).toMatchObject([
          { sourceSignalIds: [`wrong-number:${ilk}`, `wrong-number:${sos}`] },
        ]);
      });
    });
  });
});

describe('telefon sonucu önerisi', () => {
  let fake: FakeProvider;
  let tel: TelephonyService;
  let zincir: ChainService;
  beforeEach(() => {
    fake = new FakeProvider({
      stepMs: 1,
      talkMs: 2,
      transport: async (url, p) => {
        const u = new URL(url);
        await tel.webhook(u.pathname.split('/').at(-1) as WebhookKind, u.searchParams.get('call')!, p);
      },
    });
    tel = new TelephonyService(h.db, h.outbox, fake, null, {
      CPAAS_WEBHOOK_BASE: 'https://api.test',
      CPAAS_AGENT_NUMBER: '+902120000000',
      COUNTRY_CODE: 'TR',
    });
    zincir = new ChainService(h.db, k.events, loadProcedures('TR'), tel, undefined, staticRules(PACK));
  });
  async function ara(hane: string, n = 1) {
    const id = await kuyrukta(k, 'SOS', 'pp-1');
    const no = `+90555000000${hane}`;
    await tel.setContacts('pp-1', [
      { role: 'WATCH', phone: no },
      { role: 'ELDER', phone: no },
      { role: 'CONTACT', priority: 1, phone: no },
    ]);
    await zincir.claim(id, OP);
    for (let i = 1; i < n; i++) await zincir.stepResult(id, i, OP, { result: 'NO_ANSWER' });
    await zincir.call(id, n, OP);
    await fake.settled;
    return { id, arama: (await zincir.get(id)).calls.at(-1)! };
  }

  it.each([
    ['0', 'no-answer', 'NO_ANSWER'],
    ['1', 'busy', 'BUSY'],
  ])('S-B-044: son hane %s (%s) → öneri %s; olay durumu operatör onaylamadan değişmez', async (hane, durum, oneri) => {
    const { id, arama } = await ara(hane);
    expect(arama).toMatchObject({ status: durum, suggestedResult: oneri, answered: false });
    const v = await zincir.get(id);
    expect([v.chain!.current, v.chain!.steps[0]!.result ?? null]).toEqual([1, null]);
  });

  it('S-B-044: son hane 9 (failed: kapalı, kapsama dışı, ağ hatası) → "yanlış numara" önerilmez', async () => {
    const { arama } = await ara('9');
    expect(arama).toMatchObject({ status: 'failed', suggestedResult: 'NO_ANSWER' });
  });

  it.each([
    ['saat', 1],
    ['telefon', 2],
    ['1. yakın', 4],
  ])(
    'S-B-041: %s meşgul: sonuç yazılmadan aynı adım yeniden aranabilir (iki arama kaydı, öneri BUSY)',
    async (_ad, n) => {
      const { id, arama } = await ara('1', n);
      expect(arama.suggestedResult).toBe('BUSY');
      await zincir.call(id, n, OP);
      await fake.settled;
      const v = await zincir.get(id);
      expect(v.calls.filter((c) => c.stepN === n).map((c) => c.status)).toEqual(['busy', 'busy']);
      expect(v.chain!.current).toBe(n);
    },
  );
});

describe('sessiz hat', () => {
  const KISI = '0190b000-0000-7000-8000-00000000d345';
  it.each([
    ['güçlüğü yok → olası acil durum uyarısı', false, true, 2],
    ['güçlüğü var → yalnız ulaşılamadı; sesli adımlar atlanır, sıra yakında', true, false, 4],
  ])('S-B-045: işitme/konuşma %s', async (_ad, engel, uyarir, sira) => {
    await h.rows(
      `INSERT INTO profile.protected_person (id, display_name, hearing_speech_impaired) VALUES ($1, 'Ayşe', $2)`,
      [KISI, engel],
    );
    const id = await adimda('SOS', 1, KISI);
    const v = await k.chain.stepResult(id, 1, OP, { result: 'SILENT' });
    expect(adimlar(v)[0]!.result).toBe('SILENT' satisfies StepResult);
    expect(v.event.state).toBe('CONTACT_CHAIN'); // kendiliğinden acil teyidi yok, 112 kararı operatörün
    expect(v.chain!.current).toBe(sira);
    expect(v.ladder.possibleEmergency).toBe(uyarir);
    const yayinlar = (await yayin(h, 'event.updated', id)).filter((p) => p.reason === 'POSSIBLE_EMERGENCY');
    expect(yayinlar).toHaveLength(uyarir ? 1 : 0);
    expect(await denetim(h, 'chain.possible_emergency', id)).toHaveLength(uyarir ? 1 : 0);
  });

  it('S-B-045: yakın adımında "sessiz" sonucu yazılamaz (400)', async () => {
    const id = await adimda('SOS', 4);
    expect(await sonuc(k.chain.stepResult(id, 4, OP, { result: 'SILENT' }))).toBe('400 O-ERR-SILENT-DEVICE-ONLY');
    expect((await k.chain.get(id)).chain!.current).toBe(4);
  });
});

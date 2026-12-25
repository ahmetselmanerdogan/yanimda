import type { EventType, KafkaEnvelope, Signal, SignalSource } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { DispatchService } from '../../src/modules/chain/dispatch.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import type { EventService } from '../../src/modules/event/event.service';
import type { Actor } from '../../src/modules/profile/contacts';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { createHarness, type Harness, sig } from '../support/harness';

/** S-B-131…136: "hastanede / seyahatte" modu. Kapsama saati sabit test saatidir (14:00 İstanbul). */
const P = '0190c000-0000-7000-8000-0000000000b1';
const OWNER: Actor = { kind: 'FAMILY', id: 'fam-owner' };
const OP = 'op-1';
const DAY = 86_400_000;
const T14 = new Date('2026-11-09T11:00:00Z');
const t = (base: Date, min: number) => new Date(base.getTime() + min * 60_000);
const WATCH: SignalSource = { kind: 'WEAROS_WATCH', role: 'WATCH' };
const HOME = { lat: 37.8714, lng: 32.4846 };
const FAR = { lat: 39.9334, lng: 32.8597 }; // yaklaşık 230 km
const MODES = ['HOSPITAL', 'TRAVEL'] as const;

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let chain: ChainService;
let profile: ProfileService;
let clock: Date | null = null;
let auditFrom = 0;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.pg.query(
    `INSERT INTO profile.protected_person (id, display_name, address_line, city, lat, lng)
     VALUES ($1, 'Ayşe Y.', 'Çınar Sk. 4', 'Konya', $2, $3)`,
    [P, HOME.lat, HOME.lng],
  );
  await h.pg.query(
    "INSERT INTO profile.family_member (id, protected_person_id, subject, role) VALUES (gen_random_uuid(), $1, 'fam-owner', 'OWNER')",
    [P],
  );
  timers = new InMemoryTimers();
  events = h.events(timers);
  profile = new ProfileService(h.db, new FieldCipher(`k1:${Buffer.alloc(32, 7).toString('base64')}`), undefined, null);
  chain = new ChainService(h.db, events, loadProcedures('TR'), undefined, profile);
  clock = null;
  auditFrom = Number((await h.rows<{ m: string }>('SELECT coalesce(max(id), 0) AS m FROM audit.log'))[0]!.m);
});
afterAll(async () => {
  await h.close();
});

/** Adımlar arasında 10 dk'da bir tarama. */
const step = async (at: Date) => {
  if (clock) for (let x = t(clock, 10); x < at; x = t(x, 10)) await events.sweepProtection(x);
  clock = at;
  await events.sweepProtection(at);
};
const send = async (kind: string, at: Date, extra: Record<string, unknown> = {}) => {
  await step(at);
  await bus.deliver<Signal>('signal.received', {
    payload: sig(kind, {
      protectedPersonId: P,
      deviceId: 'watch',
      occurredAt: at.toISOString(),
      source: WATCH,
      ...extra,
    }),
  } as unknown as KafkaEnvelope<Signal>);
};
const wornWatch = (at: Date) => send('ON_BODY', at, { device: { connectivity: 'LTE', onWrist: true, batteryPct: 80 } });
const hold = (kind: string | null, until: Date | null = new Date(Date.now() + DAY)) =>
  profile.update(OWNER, P, { holdMode: kind ? { kind, until: until!.toISOString() } : null });
/** Bitişi geçmişte olan mod (uçtan verilemez; süresi dolmuş hâl). */
const holdUntil = (kind: string, until: Date) =>
  h.pg.query('UPDATE profile.protected_person SET hold_mode = $2, hold_until = $3 WHERE id = $1', [P, kind, until]);
const types = async () => (await events.all()).map((e) => e.type).sort();
const notices = async () =>
  (
    await h.rows<{ code: string }>(
      "SELECT envelope->'payload'->>'code' AS code FROM event.outbox WHERE topic = 'notify.requested' ORDER BY id",
    )
  ).map((r) => r.code);
const suppressed = () =>
  h.rows<{ data: { type: string; reason: string } }>(
    `SELECT data FROM audit.log WHERE action = 'event.suppressed' AND id > ${auditFrom} ORDER BY id`,
  );
const reasons = async () =>
  (
    await h.rows<{ reasons: string[] }>('SELECT reasons FROM event.coverage_state WHERE protected_person_id = $1', [P])
  )[0]!.reasons;
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { status?: number }) => e.status,
  );

describe('S-B-131 mod açıkken', () => {
  it.each(MODES)('S-B-131: %s, saat çıkarıldı → olay yok, denetimde ON_HOLD', async (mode) => {
    await wornWatch(T14);
    await hold(mode);
    await send('OFF_BODY', t(T14, 5), { device: { connectivity: 'LTE' } });
    expect(await events.all()).toEqual([]);
    expect(await reasons()).toContain('ON_HOLD');
    expect((await suppressed()).map((a) => a.data)).toEqual([{ type: 'WATCH_OFF', reason: 'ON_HOLD' }]);
    await step(t(T14, 400));
    expect(await events.all()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it.each(MODES)('S-B-131: %s, pil %%8 ve ardından sessizlik (7 sa) → kapsama uyarısı ve olay yok', async (mode) => {
    await wornWatch(T14);
    await hold(mode);
    await send('BATTERY', t(T14, 5), { value: 8, device: { connectivity: 'LTE', onWrist: true, batteryPct: 8 } });
    await step(t(T14, 420));
    expect(await events.all()).toEqual([]);
    // Pil bildirimi (F-BAT-10) sürer: saat kişinin kolunda ve SOS yolu o. Kapsama uyarısı gitmez.
    expect((await notices()).filter((c) => c.startsWith('F-') && c !== 'F-BAT-10')).toEqual([]);
  });

  it.each(MODES.flatMap((m) => (['SOS', 'FALL'] as const).map((k) => [m, k] as const)))(
    'S-B-131: %s modunda %s → P1 kuyrukta',
    async (mode, kind) => {
      await wornWatch(T14);
      await hold(mode);
      await send(kind, t(T14, 10));
      const [ev] = await events.all();
      if (kind === 'FALL') await timers.fire(ev!.id, 'prompt-expire');
      expect(await events.queue()).toMatchObject([{ type: kind, priority: 1, state: 'OPERATOR_QUEUE' }]);
    },
  );
});

describe('S-B-132 mod açılınca bekleyen olaylar', () => {
  const TYPES: EventType[] = ['WATCH_OFF', 'COVERAGE_GAP', 'WELFARE_CHECK'];
  it.each(
    TYPES.flatMap((type) =>
      ['DEVICE_PROMPT', 'OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN'].map((state) => [type, state] as const),
    ),
  )('S-B-132: %s, %s', async (type, state) => {
    await wornWatch(T14);
    const id = '0190c000-0000-7000-8000-0000000000c1';
    const mine = state === 'OPERATOR_ASSIGNED' || state === 'CONTACT_CHAIN';
    await h.pg.query(
      `INSERT INTO event.event (id, protected_person_id, type, priority, state, operator_id, lock_until)
       VALUES ($1, $2, $3, 3, $4, $5, now() + interval '5 minutes')`,
      [id, P, type, state, mine ? OP : null],
    );
    await hold('HOSPITAL');
    await step(t(T14, 5));
    const ev = await events.get(id);
    if (mine) expect(ev).toMatchObject({ state, operatorId: OP });
    else
      expect(ev).toMatchObject({
        state: 'CLOSED',
        confirmedOutcome: 'SUPPRESSED',
        closeReason: 'hastanede / seyahatte modu',
      });
    expect(await notices()).not.toContain('F-COVERAGE-BACK');
  });

  it('S-B-132: operatördeki kapsama olayını mod açıkken operatör kapatır', async () => {
    await send('OFF_BODY', T14, { device: { connectivity: 'LTE' } });
    const [ev] = await events.all();
    expect(ev!.type).toBe('WATCH_OFF');
    await timers.fire(ev!.id, 'watch-off-operator');
    await chain.claim(ev!.id, OP);
    await hold('TRAVEL');
    await step(t(T14, 10));
    expect((await events.get(ev!.id)).state).toBe('OPERATOR_ASSIGNED');
    await chain.close(ev!.id, OP, { outcome: 'OK', note: 'hastanede' });
    expect((await events.get(ev!.id)).state).toBe('CLOSED');
  });
});

describe('S-B-133 bitiş tarihi', () => {
  it.each(
    MODES.flatMap((kind) =>
      (
        [
          ['-1 sn', -1000, 400],
          ['+1 dk', 60_000, 200],
          ['+180 gün', 180 * DAY, 200],
          ['+181 gün', 181 * DAY, 400],
        ] as const
      ).map(([n, ms, code]) => [kind, n, ms, code] as const),
    ),
  )('S-B-133: %s, until %s → doğru yanıt', async (kind, _n, ms, code) => {
    const until = new Date(Date.now() + ms);
    expect(await status(hold(kind, until))).toBe(code);
    expect((await profile.get(OWNER, P)).holdMode).toEqual(code === 200 ? { kind, until: until.toISOString() } : null);
  });

  it.each([
    [{ kind: 'BEACH', until: new Date(Date.now() + DAY).toISOString() }],
    [{ kind: 'hospital', until: new Date(Date.now() + DAY).toISOString() }],
    [{ kind: 'HOSPITAL' }],
    [{ kind: 'HOSPITAL', until: 'yarın' }],
    ['HOSPITAL'],
  ])('S-B-133: geçersiz mod %j → 400', async (holdMode) => {
    expect(await status(profile.update(OWNER, P, { holdMode }))).toBe(400);
    expect((await profile.get(OWNER, P)).holdMode).toBeNull();
  });

  it('S-B-133: null modu kapatır; kapsama nedeni kalkar', async () => {
    await wornWatch(T14);
    await hold('HOSPITAL');
    await step(t(T14, 1));
    expect(await reasons()).toContain('ON_HOLD');
    expect((await hold(null)).holdMode).toBeNull();
    await step(t(T14, 2));
    expect(await reasons()).not.toContain('ON_HOLD');
  });

  it.each(MODES)('S-B-133: %s süresi geçince sayım o andan başlar, boşluk olayı yeniden açılır', async (kind) => {
    await holdUntil(kind, t(T14, 90));
    await wornWatch(T14);
    await step(t(T14, 149)); // mod biteli 59 dk (son 74 dk'dır sessiz)
    expect(await types()).toEqual([]);
    await step(t(T14, 155));
    expect(await types()).toEqual(['COVERAGE_GAP']);
    expect(await notices()).toContain('F-COVERAGE-NONE');
  });
});

describe('S-B-134 seyahatteki kişiden SOS', () => {
  const LOCATIONS = ['yok', 'uzak', 'eski'] as const;
  const loc = {
    yok: {},
    uzak: { location: { ...FAR, accuracyM: 20 } },
    eski: { location: { ...FAR, accuracyM: 20 } },
  };
  /** SOS → üstlen → yakın adımları cevapsız → 112 adımına gelinir. */
  async function run(where: (typeof LOCATIONS)[number], mode: string | null) {
    for (const [role, n, key] of [
      ['CONTACT', 1, true],
      ['NEIGHBOR', 1, false],
    ] as const)
      await h.pg.query(
        `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164, has_key)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
        [P, role, n, `+90555000003${role.length}`, key],
      );
    if (mode) await hold(mode);
    const at = new Date(Date.now() - (where === 'eski' ? 30 * 60_000 : 0)).toISOString();
    const payload = sig('SOS', { protectedPersonId: P, occurredAt: at, ...loc[where] });
    // Konumun yaşı sinyal kaydından okunur (saat çevrimdışıyken biriken SOS geç gelir).
    await h.pg.query(
      `INSERT INTO signal.signal (time, device_id, protected_person_id, kind, payload, idempotency_key)
       VALUES ($1, 'watch', $2, 'SOS', '{}', $3)`,
      [at, P, payload.idempotencyKey],
    );
    await bus.deliver<Signal>('signal.received', { payload } as unknown as KafkaEnvelope<Signal>);
    const [ev] = await events.all();
    let v = await chain.claim(ev!.id, OP);
    const view = v;
    for (let i = 0; i < 12; i++) {
      const cur = v.chain!.steps.find((s) => s.n === v.chain!.current);
      if (!cur || cur.kind === 'CALL_112') break;
      v = await chain.stepResult(ev!.id, cur.n, OP, { result: 'NO_ANSWER' });
    }
    return { view, steps: v.chain!.steps, script: await chain.dispatchScript(ev!.id, OP, 'dispatch112') };
  }

  // E4 (kurul): mod olay görünümünde; konum yoksa betik ev adresinden önce uyarır. Konum bilinmiyorken komşu ve
  // anahtar sahibi atlanmaz (docs/07 S5.5): kişi eve dönmüş olabilir.
  it.each(LOCATIONS.flatMap((w) => [null, ...MODES].map((m) => [w, m] as const)))(
    'S-B-134: konum %s, mod %s',
    async (where, mode) => {
      const { view, steps, script } = await run(where, mode);
      expect(view.hold?.reason ?? null).toBe(mode);
      const keys = script.lines.map((l) => l.key);
      const pos = (k: string) => keys.indexOf(k);
      const near = steps.filter((s) => s.kind === 'CALL_NEIGHBOR' || s.kind === 'CALL_KEY_HOLDER');
      expect(near.length).toBeGreaterThan(0);
      if (where === 'uzak') {
        expect(view.location).toMatchObject({ state: 'AWAY' });
        expect(near.every((s) => s.result === 'SKIPPED')).toBe(true);
        expect(pos('O-112-AWAY')).toBeGreaterThanOrEqual(0);
        expect(pos('O-112-AWAY')).toBeLessThan(pos('O-112-HOME-REGISTERED'));
        expect(keys).not.toContain('O-112-ADDRESS');
        return;
      }
      expect(near.every((s) => s.result === 'NO_ANSWER')).toBe(true);
      if (mode) expect(pos(`O-112-HOLD-${mode}`)).toBeGreaterThanOrEqual(0);
      else expect(keys.some((k) => k.startsWith('O-112-HOLD'))).toBe(false);
      if (where === 'yok') {
        expect(view.location).toBeNull();
        expect(pos('O-112-ADDRESS')).toBeGreaterThan(pos(`O-112-HOLD-${mode}`));
      } else {
        // Eski ama isabetli ve uzak konum: önce son bilinen konum (yaşıyla), sonra kayıtlı ev adresi.
        expect(view.location).toMatchObject({ state: 'UNKNOWN' });
        expect(pos('O-112-LAST-LOCATION-ACC')).toBeGreaterThan(-1);
        expect(pos('O-112-LAST-LOCATION-ACC')).toBeLessThan(pos('O-112-HOME-REGISTERED'));
      }
      // Seyahatte ya da uzakta kayıtlı ilin adı kesinmiş gibi söylenmez.
      if (mode === 'TRAVEL' || where === 'eski') expect(keys).toContain('O-112-OPEN-NO-CITY');
    },
  );
});

describe('S-B-135 modda hareketsizlik', () => {
  it.each(MODES)('S-B-135: %s → hareketsizlik olayı açılır, soru cevapsız → P2 kuyruk', async (mode) => {
    await hold(mode);
    await bus.deliver<Signal>('signal.received', {
      payload: sig('INACTIVITY', { protectedPersonId: P }),
    } as unknown as KafkaEnvelope<Signal>);
    const [ev] = await events.all();
    expect(ev).toMatchObject({ type: 'INACTIVITY', state: 'DEVICE_PROMPT' });
    await step(new Date()); // tarama modda bekleyen hareketsizliği kapatmaz
    await timers.fire(ev!.id, 'silent-ask-expire');
    expect(await events.queue()).toMatchObject([{ id: ev!.id, type: 'INACTIVITY', priority: 2 }]);
    expect(await suppressed()).toEqual([]);
  });
});

describe('S-B-136 ambulansla hastaneye götürülen kişi', () => {
  /** SOS → 112 arandı; süreç açık (DispatchService abone olmalı). */
  async function called112() {
    await wornWatch(T14);
    await send('SOS', t(T14, 1));
    const id = (await events.all())[0]!.id;
    await chain.claim(id, OP);
    await chain.escalate112(id, OP, { reason: 'EMERGENCY_CONFIRMED' });
    const s = (await chain.get(id)).chain!.steps.find((x) => x.kind === 'CALL_112' && !x.result)!;
    await chain.stepResult(id, s.n, OP, { result: 'REACHED' });
    await h.worker().drain();
    return id;
  }
  /** 112 → hastane; olay kapanır, sonraki 7 saat saat sessiz. */
  async function transported(stage: 'AT_HOSPITAL' | 'COMPLETED', familyOpens: boolean) {
    const dispatch = new DispatchService(h.db, h.outbox, timers);
    dispatch.subscribe(bus);
    const id = await called112();
    const op = { kind: 'OPERATOR' as const, id: OP };
    await dispatch.update(id, op, { status: 'AT_HOSPITAL', hospital: 'Konya Şehir' }, t(T14, 40));
    if (stage === 'COMPLETED') await dispatch.update(id, op, { status: 'COMPLETED' }, t(T14, 45));
    await chain.close(id, OP, { outcome: 'EMERGENCY' });
    await h.worker().drain();
    if (familyOpens) await hold('HOSPITAL');
    await step(t(T14, 420));
    const out = {
      open: (await events.all()).filter((e) => e.state !== 'CLOSED').map((e) => e.type),
      family: (await notices()).filter((c) => c.startsWith('F-COVERAGE')),
      suggested: (
        await h.rows<{ vars: unknown }>(
          `SELECT envelope->'payload'->'vars' AS vars FROM event.outbox
           WHERE topic = 'notify.requested' AND envelope->'payload'->>'code' = 'F-112-HOSPITAL-MODE'`,
        )
      ).map((r) => r.vars),
      hold: (await h.rows<{ m: string | null }>('SELECT hold_mode AS m FROM profile.protected_person'))[0]!.m,
    };
    dispatch.onModuleDestroy();
    return out;
  }

  it.each([['AT_HOSPITAL'], ['COMPLETED']] as const)(
    'S-B-136: %s, aile modu açar → kapsama ve yerinde kontrol olayı yok',
    async (stage) => {
      expect(await transported(stage, true)).toMatchObject({ open: [], family: [] });
    },
  );

  // Karar (T-113, H30): mod kendiliğinden açılmaz, yerinde kontrol kuralı değişmez (hastane bilgisi yanlış ya da kişi
  // aynı gün eve dönmüş olabilir). Sistem süreli modu aileye ve olayın operatörüne önerir; docs/07 S4.10.
  it.each([['AT_HOSPITAL'], ['COMPLETED']] as const)(
    'S-B-136: %s → aileye bir kez "Hastanede" modu önerisi; mod kendiliğinden açılmaz',
    async (stage) => {
      const out = await transported(stage, false);
      expect(out.suggested).toEqual([{ days: '3' }]);
      expect(out.hold).toBeNull();
    },
  );

  it('S-B-136: operatör ekranında süreli öneri; mod açılınca ya da süre geçince kalkar', async () => {
    const dispatch = new DispatchService(h.db, h.outbox, timers);
    dispatch.subscribe(bus);
    const op = { kind: 'OPERATOR' as const, id: OP };
    const id = await called112();
    const at = t(T14, 40);
    expect((await dispatch.viewFor(id, op, at))!.hospitalModeSuggestion).toBeNull();
    const v = await dispatch.update(id, op, { status: 'AT_HOSPITAL' }, at);
    expect(v.stages.AT_HOSPITAL).toBe(at.toISOString());
    const later = async (min: number) => (await dispatch.viewFor(id, op, t(T14, min)))!.hospitalModeSuggestion;
    const until = new Date(at.getTime() + 3 * 86_400_000).toISOString();
    expect(await later(41)).toEqual({ code: 'O-DISPATCH-HOSPITAL-MODE', kind: 'HOSPITAL', until });
    expect(await later(40 + 3 * 1440)).toBeNull();
    await hold('HOSPITAL');
    expect(await later(41)).toBeNull();
    dispatch.onModuleDestroy();
  });

  it('S-B-136: mod zaten açıksa aileye öneri gitmez', async () => {
    const dispatch = new DispatchService(h.db, h.outbox, timers);
    dispatch.subscribe(bus);
    const id = await called112();
    await hold('HOSPITAL');
    await dispatch.update(id, { kind: 'OPERATOR', id: OP }, { status: 'AT_HOSPITAL' }, t(T14, 40));
    expect(await notices()).toContain('F-112-HOSPITAL-UNNAMED');
    expect(await notices()).not.toContain('F-112-HOSPITAL-MODE');
    dispatch.onModuleDestroy();
  });
});

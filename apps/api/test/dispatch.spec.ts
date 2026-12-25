import type { KafkaEnvelope, Signal } from '@yanimda/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bus } from '../src/common/bus';
import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { ChainController } from '../src/modules/chain/chain.controller';
import { ChainService } from '../src/modules/chain/chain.service';
import { DispatchService } from '../src/modules/chain/dispatch.service';
import { loadProcedures } from '../src/modules/chain/procedures';
import type { EventService } from '../src/modules/event/event.service';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * 112 bildirim ve intikal takibi: 112 adımı "ulaşıldı" → süreç açılır (NOTIFIED); aşamalar ileri gider, aileye
 * ekip ulaştı / hastane bildirimi, ulaşılmazsa amir uyarısı, olay kapansa da süreç sürer.
 */
const proc = loadProcedures('TR');
const OP = 'op-1';
const P = '01960000-0000-7000-8000-0000000000d1';

let h: Harness;
let timers: InMemoryTimers;
let events: EventService;
let chain: ChainService;
let dispatch: DispatchService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  timers = new InMemoryTimers();
  events = h.events(timers);
  chain = new ChainService(h.db, events, proc);
  dispatch = new DispatchService(h.db, h.outbox, timers);
  dispatch.subscribe(bus);
});
afterAll(async () => {
  await h.close();
});

const op = { kind: 'OPERATOR' as const, id: OP };
const status = async (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { status?: number }) => e.status,
  );
const outbox = async (topic: string) =>
  (
    await h.rows<{ envelope: { payload: Record<string, unknown> } }>(
      'SELECT envelope FROM event.outbox WHERE topic = $1 ORDER BY id',
      [topic],
    )
  ).map((r) => r.envelope.payload);

/** SOS → üstlen → 112'ye aktar → 112 adımı ulaşıldı (DISPATCH) → outbox teslim (süreç açılır). */
async function dispatched() {
  await bus.deliver<Signal>('signal.received', {
    payload: sig('SOS', { protectedPersonId: P }),
  } as unknown as KafkaEnvelope<Signal>);
  const [ev] = await events.all();
  await chain.claim(ev!.id, OP);
  await chain.escalate112(ev!.id, OP, { reason: 'sessiz hat' });
  const run = (await chain.get(ev!.id)).chain!;
  const n = run.steps.find((s) => s.kind === 'CALL_112' && !s.result)!.n;
  await chain.stepResult(ev!.id, n, OP, { result: 'REACHED' });
  await h.worker().drain();
  return ev!.id;
}

/** T-113: vakti gelmemiş takip işi uyarı yazmaz. Süreç `min` dakika önce başlamış (son denetim de o kadar önce) olur. */
const age = (id: string, min: number) =>
  h.pg.query(
    `UPDATE event.dispatch SET notified_at = notified_at - make_interval(mins => $2),
       on_scene_at = on_scene_at - make_interval(mins => $2), last_check_at = last_check_at - make_interval(mins => $2)
     WHERE event_id = $1`,
    [id, min],
  );

describe('112 süreci', () => {
  it('112 adımı ulaşıldı → süreç NOTIFIED, takip zamanlayıcısı kurulur (idempotent)', async () => {
    const id = await dispatched();
    const v = (await dispatch.get(id))!;
    expect(v).toMatchObject({ status: 'NOTIFIED', notifiedBy: OP, open: true });
    expect(v.timeline).toEqual([expect.objectContaining({ status: 'NOTIFIED', source: 'OPERATOR' })]);
    expect(timers.pendingIds()).toContain(`${id}.dispatch-check`);
    expect(await dispatch.open(id, OP)).toBe(false); // outbox tekrarı
  });

  it('aşamalar ileri gider; atlanan isteğe bağlı aşamaya zaman uydurulmaz; aileye ekip ulaştı + hastane; geri alınamaz', async () => {
    const id = await dispatched();
    await dispatch.update(id, op, { status: 'ACCEPTED', caseRef: '112-778', etaMin: 12, source: 'EMS' });
    const onScene = await dispatch.update(id, op, { status: 'ON_SCENE', note: 'ekip kapıda' });
    expect(onScene.stages).not.toHaveProperty('EN_ROUTE'); // T-105
    expect(onScene).toMatchObject({ status: 'ON_SCENE', caseRef: '112-778', etaMin: 12 });
    expect(onScene.arrivalMin).not.toBeNull();
    expect(await status(dispatch.update(id, op, { status: 'EN_ROUTE' }))).toBe(409);
    await dispatch.update(id, op, { status: 'TRANSPORTING', hospital: 'Kadıköy Devlet' });
    const done = await dispatch.update(id, op, { status: 'COMPLETED' });
    expect(done).toMatchObject({ status: 'COMPLETED', open: false, hospital: 'Kadıköy Devlet' });
    expect(done.timeline.map((t) => t.status)).toEqual([
      'NOTIFIED',
      'ACCEPTED',
      'ON_SCENE',
      'TRANSPORTING',
      'COMPLETED',
    ]);
    expect(await status(dispatch.update(id, op, { note: 'geç not' }))).toBe(409);
    const codes = (await outbox('notify.requested')).map((p) => p.code);
    expect(codes).toContain('F-112-ON-SCENE');
    expect(codes).toContain('F-112-TRANSPORT');
    expect(timers.pendingIds()).not.toContain(`${id}.dispatch-check`);
  });

  it('ekip ulaşmadıysa takip zamanlayıcısı amire uyarı verir ve yeniden kurulur; ulaşınca uyarı türü değişir', async () => {
    const id = await dispatched();
    await age(id, 15);
    await timers.fire(id, 'dispatch-check');
    let alerts = (await outbox('supervisor.alert')).map((p) => p.code);
    expect(alerts).toContain('O-DISPATCH-REMIND');
    expect(timers.pendingIds()).toContain(`${id}.dispatch-check`);
    expect((await dispatch.get(id))!.checks).toBe(1);
    await dispatch.update(id, op, { status: 'ON_SCENE' });
    await age(id, 60);
    await timers.fire(id, 'dispatch-check');
    alerts = (await outbox('supervisor.alert')).map((p) => p.code);
    expect(alerts).toContain('O-DISPATCH-OPEN');
  });

  it('olay kapansa da süreç sürer; süren süreçler listesi; geçersiz girdi 400', async () => {
    const id = await dispatched();
    await chain.close(id, OP, { outcome: 'EMERGENCY', note: 'ambulans çağrıldı', followUpAfterHours: 24 });
    expect((await events.get(id)).state).toBe('CLOSED');
    expect((await dispatch.list({ open: true })).map((d) => d.eventId)).toEqual([id]);
    await dispatch.update(id, op, { status: 'ON_SCENE' });
    expect(await status(dispatch.update(id, op, { status: 'UÇTU' }))).toBe(400);
    expect(await status(dispatch.update(id, op, { etaMin: 9999 }))).toBe(400);
    expect(await status(dispatch.update('01960000-0000-7000-8000-00000000ffff', op, { status: 'ON_SCENE' }))).toBe(404);
    await dispatch.update(id, op, { status: 'CANCELLED', note: 'aile özel araçla götürdü' });
    expect(await dispatch.list({ open: true })).toEqual([]);
  });

  it('yetki: başka operatör 403 (O-DISPATCH-NOT-OWNER), değişiklik yazılmaz; amir/yönetici her süreci günceller', async () => {
    const id = await dispatched();
    const other = { kind: 'OPERATOR' as const, id: 'op-2' };
    await expect(dispatch.update(id, other, { status: 'ON_SCENE' })).rejects.toMatchObject({
      status: 403,
      response: { code: 'O-DISPATCH-NOT-OWNER' },
    });
    expect((await dispatch.get(id))!.status).toBe('NOTIFIED');
    // Olay kapandıktan sonra da yalnız olayı yürüten operatör (ve amir).
    await chain.close(id, OP, { outcome: 'EMERGENCY', note: 'ambulans çağrıldı', followUpAfterHours: 24 });
    expect(await status(dispatch.update(id, other, { note: 'x' }))).toBe(403);
    expect((await dispatch.update(id, op, { status: 'EN_ROUTE' })).status).toBe('EN_ROUTE');
    expect((await dispatch.update(id, { kind: 'SUPERVISOR', id: 'sup-1' }, { status: 'ON_SCENE' })).status).toBe(
      'ON_SCENE',
    );
    expect((await dispatch.update(id, { kind: 'ADMIN', id: 'adm-1' }, { status: 'COMPLETED' })).status).toBe(
      'COMPLETED',
    );
    // Yok olan süreç önce 404 (kimin olduğu sızmaz).
    expect(await status(dispatch.update('01960000-0000-7000-8000-00000000ffff', other, {}))).toBe(404);
  });

  it('denetleyici: rol → aktör türü (ADMIN > SUPERVISOR > OPERATOR)', async () => {
    const id = await dispatched();
    const ctl = new ChainController(chain, dispatch);
    const req = (sub: string, roles: string[]) => ({ user: { sub, roles } }) as never;
    expect(await status(ctl.updateDispatch(id, req('op-2', ['OPERATOR']), { note: 'x' }))).toBe(403);
    expect(await status(ctl.updateDispatch(id, req('sup-1', ['SUPERVISOR']), { note: 'x' }))).toBe(200);
    expect(await status(ctl.updateDispatch(id, req('adm-1', ['ADMIN', 'SUPERVISOR']), { note: 'y' }))).toBe(200);
    expect(await status(ctl.updateDispatch(id, req(OP, ['OPERATOR']), { note: 'z' }))).toBe(200);
    const actors = (await dispatch.get(id))!.timeline.map((t) => t.actorKind);
    expect(actors).toEqual(expect.arrayContaining(['SUPERVISOR', 'ADMIN', 'OPERATOR']));
  });

  it('112 aranmadan acil kapanış: süreç yok, aileye 112 bildirimi yok, amire O-CLOSE-NO-112 (bulgu)', async () => {
    await bus.deliver<Signal>('signal.received', {
      payload: sig('SOS', { protectedPersonId: P }),
    } as unknown as KafkaEnvelope<Signal>);
    const [ev] = await events.all();
    await chain.claim(ev!.id, OP);
    await chain.stepResult(ev!.id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    await chain.close(ev!.id, OP, { outcome: 'EMERGENCY', note: 'aile kendi götürdü', followUpAfterHours: 24 });
    await h.worker().drain();
    expect((await events.get(ev!.id)).state).toBe('CLOSED');
    expect(await dispatch.get(ev!.id)).toBeNull();
    expect((await outbox('notify.requested')).map((p) => p.code)).not.toContain('F-EVT-112');
    expect((await outbox('supervisor.alert')).map((p) => p.code)).toContain('O-CLOSE-NO-112');
  });

  it('zincir dışında 112 arandı (notified112) → DISPATCH ve süreç açılır', async () => {
    await bus.deliver<Signal>('signal.received', {
      payload: sig('SOS', { protectedPersonId: P }),
    } as unknown as KafkaEnvelope<Signal>);
    const [ev] = await events.all();
    await chain.claim(ev!.id, OP);
    await chain.stepResult(ev!.id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' });
    await chain.close(ev!.id, OP, { outcome: 'EMERGENCY', followUpAfterHours: 24, notified112: true });
    await h.worker().drain();
    expect(await dispatch.get(ev!.id)).toMatchObject({ status: 'NOTIFIED' });
  });

  it('tekrar teslimde eksik takip zamanlayıcısı yeniden kurulur', async () => {
    const id = await dispatched();
    await timers.cancel(id, 'dispatch-check'); // önceki teslim commit ile kurulum arasında öldü
    expect(timers.pendingIds()).not.toContain(`${id}.dispatch-check`);
    expect(await dispatch.open(id, OP)).toBe(false);
    expect(timers.pendingIds()).toContain(`${id}.dispatch-check`);
  });

  it('ekip yolda + tahmini varış: süre dolmadan uyarı yok; en çok 2 uyarı (T-105), sonra ESCALATE (T-113: 30 dk arayla)', async () => {
    const id = await dispatched();
    const t0 = new Date();
    await dispatch.update(id, op, { status: 'EN_ROUTE', etaMin: 25 }, t0);
    await dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0.getTime() + 16 * 60_000));
    expect((await outbox('supervisor.alert')).map((p) => p.code)).toEqual([]);
    const at = (min: number) =>
      dispatch.check({ eventId: id, kind: 'dispatch-check' }, new Date(t0.getTime() + min * 60_000));
    for (let i = 0; i < 6; i++) await at(31 + i * 5); // ESCALATE 41. dk
    const first = ['O-DISPATCH-REMIND', 'O-DISPATCH-REMIND', 'O-DISPATCH-ESCALATE'];
    expect((await outbox('supervisor.alert')).map((p) => p.code)).toEqual(first);
    await at(71);
    expect((await outbox('supervisor.alert')).map((p) => p.code)).toEqual([...first, 'O-DISPATCH-ESCALATE']);
  });

  it('sınır 3 iken üç uyarısı gitmiş açık süreç (T-105 öncesi): sıradaki denetim ESCALATE yayar; hemen gelen tekrar iş yaymaz, takip sürer (T-113)', async () => {
    const id = await dispatched();
    await h.pg.query('UPDATE event.dispatch SET checks = 3 WHERE event_id = $1', [id]);
    await age(id, 15);
    await timers.fire(id, 'dispatch-check');
    await dispatch.check({ eventId: id, kind: 'dispatch-check' });
    expect((await outbox('supervisor.alert')).map((p) => p.code)).toEqual(['O-DISPATCH-ESCALATE']);
    expect(timers.pendingIds()).toContain(`${id}.dispatch-check`);
  });

  it('nakil ve hastaneye ulaşma ayrı aile bildirimleri; test olayında süreç açılmaz', async () => {
    const id = await dispatched();
    await dispatch.update(id, op, { status: 'TRANSPORTING', hospital: 'Şehir Hastanesi' });
    await dispatch.update(id, op, { status: 'AT_HOSPITAL' });
    const codes = (await outbox('notify.requested')).map((p) => p.code);
    expect(codes).toContain('F-112-TRANSPORT');
    expect(codes).toContain('F-112-HOSPITAL');
    await h.pg.query('UPDATE event.event SET is_test = true WHERE id = $1', [id]);
    await h.pg.query('DELETE FROM event.dispatch_update WHERE event_id = $1', [id]);
    await h.pg.query('DELETE FROM event.dispatch WHERE event_id = $1', [id]);
    expect(await dispatch.open(id, OP)).toBe(false);
    expect(await dispatch.get(id)).toBeNull();
  });

  it('T-105: yola çıktı ve iptal aileye gider (hastane adı gerekmez); doğrudan hastane "olay yerinde" zamanını doldurur', async () => {
    const id = await dispatched();
    await dispatch.update(id, op, { status: 'EN_ROUTE' });
    let codes = (await outbox('notify.requested')).map((p) => p.code);
    expect(codes).toContain('F-112-EN-ROUTE');
    const v = await dispatch.update(id, op, { status: 'AT_HOSPITAL' });
    expect(Object.keys(v.stages).sort()).toEqual(['AT_HOSPITAL', 'EN_ROUTE', 'NOTIFIED', 'ON_SCENE']);
    await dispatch.update(id, op, { status: 'CANCELLED' });
    codes = (await outbox('notify.requested')).map((p) => p.code);
    expect(codes).toContain('F-112-CANCELED');
    expect(codes).not.toContain('F-112-HOSPITAL'); // hastane adı girilmedi: adsız metin gider
    expect(codes).toContain('F-112-HOSPITAL-UNNAMED');
  });

  it('T-105: aranma nedeni — operatörün kodu, acil teyit ya da ulaşılamama', async () => {
    expect(await dispatch.viewFor(await dispatched(), op)).toMatchObject({ reason: 'UNREACHABLE', spokenPlace: null });
    const open = async (person: string, act: (id: string) => Promise<unknown>) => {
      await bus.deliver<Signal>('signal.received', {
        payload: sig('SOS', { protectedPersonId: person }),
      } as unknown as KafkaEnvelope<Signal>);
      const id = (await events.all()).find((e) => e.protectedPersonId === person)!.id;
      await chain.claim(id, OP);
      await act(id);
      await chain.stepResult(id, (await chain.get(id)).chain!.current!, OP, { result: 'REACHED' });
      await h.worker().drain();
      return (await dispatch.get(id))!.reason;
    };
    expect(await open('pp-r1', (id) => chain.escalate112(id, OP, { reason: 'CONTACT_REQUESTED' }))).toBe(
      'CONTACT_REQUESTED',
    );
    expect(
      await open('pp-r2', (id) => chain.stepResult(id, 1, OP, { result: 'REACHED', assessment: 'EMERGENCY' })),
    ).toBe('EMERGENCY_CONFIRMED');
  });

  it("T-105: 112'ye söylenen yer — evden uzaktaysa konum, konum kabaysa ev adresi; denetimde yer yok", async () => {
    const at = async (pid: string, location: object) => {
      await h.pg.query(
        `INSERT INTO profile.protected_person (id, display_name, address_line, city, lat, lng)
         VALUES ($1, 'Ayşe', 'Çınar Sk. 4', 'Konya', 41.0, 29.0)`,
        [pid],
      );
      await bus.deliver<Signal>('signal.received', {
        payload: sig('SOS', { protectedPersonId: pid, location }),
      } as unknown as KafkaEnvelope<Signal>);
      const id = (await events.all()).find((e) => e.protectedPersonId === pid)!.id;
      await chain.claim(id, OP);
      await chain.escalate112(id, OP, { reason: 'UNREACHABLE' });
      await chain.stepResult(id, (await chain.get(id)).chain!.current!, OP, { result: 'REACHED' });
      await h.worker().drain();
      return { id, place: (await dispatch.viewFor(id, op))!.spokenPlace };
    };
    const away = await at('01960000-0000-7000-8000-0000000000d2', { lat: 41.05, lng: 29, accuracyM: 20 });
    expect(away.place).toBe('41.05000, 29.00000');
    const coarse = await at('01960000-0000-7000-8000-0000000000d3', { lat: 41.05, lng: 29, accuracyM: 500 });
    expect(coarse.place).toBe('Çınar Sk. 4, Konya');
    const audit = await h.rows('SELECT data FROM audit.log WHERE entity_id = ANY($1)', [[away.id, coarse.id]]);
    expect(JSON.stringify(audit)).not.toMatch(/Çınar|41\.05/);
  });

  describe("T-105: 112'ye söylenen yer betiğin gösterdiğidir", () => {
    const PP = '01960000-0000-7000-8000-0000000000d4';
    const HOME = 'Çınar Sk. 4, Konya';
    const AWAY = '41.05000, 29.00000';
    const T0 = Date.now();
    const min = (m: number) => new Date(T0 + m * 60_000);
    let id: string;
    beforeEach(async () => {
      await h.pg.query(
        `INSERT INTO profile.protected_person (id, display_name, address_line, city, lat, lng)
         VALUES ($1, 'Ayşe', 'Çınar Sk. 4', 'Konya', 41.0, 29.0)`,
        [PP],
      );
      await bus.deliver<Signal>('signal.received', {
        payload: sig('SOS', { protectedPersonId: PP }),
      } as unknown as KafkaEnvelope<Signal>);
      id = (await events.all())[0]!.id;
      await chain.claim(id, OP);
      await chain.escalate112(id, OP, { reason: 'UNREACHABLE' });
    });
    const locate = (lat: number) =>
      h.pg.query('UPDATE event.event SET location = $2 WHERE id = $1', [
        id,
        JSON.stringify({ lat, lng: 29, accuracyM: 20, at: min(0).toISOString() }),
      ]);
    const script = async (at: Date) => (await chain.dispatchScript(id, OP, 'dispatch112', at)).text;
    const n112 = async () => (await chain.get(id)).chain!.current!;
    const reached = async (at: Date) => {
      await chain.stepResult(id, await n112(), OP, { result: 'REACHED' }, at);
      await h.worker().drain();
      return (await dispatch.viewFor(id, op))!.spokenPlace;
    };

    it('yer listede yok; tek süreçte yalnız yürüten operatöre ve amire, her görüntüleme denetimde (yer yazılmadan)', async () => {
      await script(min(1));
      expect(await reached(min(2))).toBe(HOME);
      const ctl = new ChainController(chain, dispatch);
      const as = async (sub: string, ...roles: string[]) =>
        (await ctl.dispatchOf(id, { user: { sub, roles } } as never)) as object;
      expect(await as('op-2', 'OPERATOR')).not.toHaveProperty('spokenPlace');
      expect(await as(OP, 'OPERATOR')).toHaveProperty('spokenPlace', HOME);
      expect(await as('sup-1', 'SUPERVISOR')).toHaveProperty('spokenPlace', HOME);
      for (const open of ['1', undefined]) {
        const [row] = await ctl.dispatches(open);
        expect(row).toMatchObject({ eventId: id });
        expect(row).not.toHaveProperty('spokenPlace');
      }
      const seen = await h.rows<{ who: string; data: unknown }>(
        "SELECT actor_kind || ':' || actor_id AS who, data FROM audit.log WHERE action = 'dispatch.place_viewed' AND entity_id = $1 ORDER BY id",
        [id],
      );
      expect(seen.map((x) => x.who)).toEqual([`OPERATOR:${OP}`, `OPERATOR:${OP}`, 'SUPERVISOR:sup-1']);
      expect(JSON.stringify(seen)).not.toContain('Çınar');
      expect(
        await status(ctl.dispatchOf('01960000-0000-7000-8000-00000000ffff', { user: { sub: OP, roles: [] } } as never)),
      ).toBe(404);
    });

    it('betik ev adresini okuttu, sonuç yazılmadan konum geldi: kayıtta okunan yer', async () => {
      expect(await script(min(1))).toContain(HOME);
      await locate(41.05);
      expect(await reached(min(2))).toBe(HOME);
    });

    it('betik 9. dakikada konumu okuttu, sonuç 11. dakikada yazıldı: kayıtta konum', async () => {
      await locate(41.05);
      expect(await script(min(9))).toContain(`Son konumu: ${AWAY}`);
      expect(await reached(min(11))).toBe(AWAY);
    });

    it('yeniden açılan betik kaydı günceller; "Okundu"dan sonra değişmez; 112 yeniden denenirse son okunan', async () => {
      await script(min(1));
      await locate(41.05);
      await script(min(2));
      await chain.scriptRead(id, await n112(), OP, min(3));
      await locate(41.0);
      await script(min(4));
      await chain.stepResult(id, await n112(), OP, { result: 'BUSY' }, min(5));
      expect(await reached(min(6))).toBe(AWAY);
    });

    it('betik hiç açılmadıysa hesaplanır: eskimiş ama uzak ve isabetli konum ev adresinden önce', async () => {
      await locate(41.05);
      expect(await reached(min(14))).toBe(AWAY);
    });

    it('yer ne olay görünümünde ne denetimde ne outbox’ta', async () => {
      await script(min(1));
      expect(JSON.stringify((await chain.get(id, OP)).chain)).not.toContain('Çınar');
      await reached(min(2));
      const trace = [await h.rows('SELECT data FROM audit.log'), await h.rows('SELECT envelope FROM event.outbox')];
      expect(JSON.stringify(trace)).not.toContain('Çınar');
    });
  });

  it('112 takip araması işaretlenir, sayılır ve denetlenir; geçersiz followUp 400', async () => {
    const id = await dispatched();
    const v = await dispatch.update(id, op, { followUp: true, note: '112: ekip 5 dk uzakta' });
    expect(v.followUps).toBe(1);
    expect(v.timeline.at(-1)).toMatchObject({ source: 'EMS', followUp: true, note: '112: ekip 5 dk uzakta' });
    expect(await status(dispatch.update(id, op, { followUp: 'evet' }))).toBe(400);
    const [a] = await h.rows<{ data: { followUp?: boolean } }>(
      "SELECT data FROM audit.log WHERE action = 'dispatch.updated' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
      [id],
    );
    expect(a!.data.followUp).toBe(true);
  });
});

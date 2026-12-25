import type { KafkaEnvelope, Signal } from '@yanimda/contracts';

import { bus } from '../../src/common/bus';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainService } from '../../src/modules/chain/chain.service';
import { LadderService } from '../../src/modules/chain/ladder.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import type { EventService } from '../../src/modules/event/event.service';
import { loadRulePack, type RulePack, staticRules } from '../../src/modules/event/rules.loader';
import { AlertsService } from '../../src/modules/metrics/alerts.service';
import { SupervisorService } from '../../src/modules/metrics/supervisor.service';
import { AssignmentService } from '../../src/modules/queue/assignment.service';
import { HandoverService } from '../../src/modules/queue/handover.service';
import { type Harness, sig } from '../support/harness';

/** g3 senaryolarının (kuyruk, üstlenme, zincir) ortak kurulumu: gerçek servisler, gömülü veritabanı. */
export const PACK = loadRulePack('TR');

export interface Kurulum {
  h: Harness;
  timers: InMemoryTimers;
  events: EventService;
  chain: ChainService;
  ladder: LadderService;
  alerts: AlertsService;
  sup: SupervisorService;
  handover: HandoverService;
  assign: (acceptSec?: number) => AssignmentService;
}

export function kur(h: Harness, pack: RulePack = PACK): Kurulum {
  const timers = new InMemoryTimers();
  const events = h.events(timers, pack);
  const rules = staticRules(pack);
  return {
    h,
    timers,
    events,
    chain: new ChainService(h.db, events, loadProcedures('TR'), undefined, undefined, rules),
    ladder: new LadderService(h.db, h.outbox, rules),
    alerts: new AlertsService(h.db, h.outbox, rules),
    sup: new SupervisorService(h.db),
    handover: new HandoverService(h.db, events, { acceptSec: 20 }, h.outbox),
    assign: (acceptSec = 20) => new AssignmentService(h.db, events, { acceptSec }, undefined, h.outbox),
  };
}

export const ver = (s: ReturnType<typeof sig>) =>
  bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);

/** Sinyal verir, kişinin en yeni olayının kimliğini döner. */
export async function ac(h: Harness, kind: string, person: string, extra: Record<string, unknown> = {}) {
  await ver(sig(kind, { protectedPersonId: person, deviceId: `dev-${person}`, ...extra }));
  return sonOlay(h, person);
}

export const sonOlay = async (h: Harness, person: string) =>
  (
    await h.rows<{ id: string }>(
      'SELECT id FROM event.event WHERE protected_person_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [person],
    )
  )[0]!.id;

/** Cihaz sorusu süresini doldurur (olay kuyruğa çıkar). */
export async function soruyuDoldur(k: Kurulum, id: string) {
  await k.h.rows(`UPDATE event.event SET device_prompt_until = now() - interval '1 hour' WHERE id = $1`, [id]);
  await k.events.recoverOverdue(0);
}

/** Kuyrukta bekleyen olay: soru varsa süresi doldurulur. */
export async function kuyrukta(k: Kurulum, kind: string, person: string, extra: Record<string, unknown> = {}) {
  const id = await ac(k.h, kind, person, extra);
  if ((await k.events.get(id)).state === 'DEVICE_PROMPT') await soruyuDoldur(k, id);
  return id;
}

export const operator = (
  h: Harness,
  subject: string,
  o: { status?: string; kind?: string; now?: Date; idleSec?: number } = {},
) => {
  const now = (o.now ?? new Date()).getTime();
  return h.rows(
    `INSERT INTO identity.operator (subject, display_name, kind, status, status_at, last_seen_at)
     VALUES ($1, $1, $2, $3, $4, $5)`,
    [subject, o.kind ?? 'OPERATOR', o.status ?? 'AVAILABLE', new Date(now - (o.idleSec ?? 600) * 1000), new Date(now)],
  );
};

export const otomatikAtama = async (h: Harness, enabled = true) => {
  await h.rows('DELETE FROM event.supervisor_flag');
  await h.rows("INSERT INTO event.supervisor_flag (key, enabled, changed_by) VALUES ('auto_assign', $1, 'sup')", [
    enabled,
  ]);
};

/** Outbox'taki yayınların yükleri, sırayla. */
export const yayin = async (h: Harness, topic: string, eventId?: string) =>
  (
    await h.rows<{ envelope: { payload: Record<string, unknown> } }>(
      'SELECT envelope FROM event.outbox WHERE topic = $1 ORDER BY id',
      [topic],
    )
  )
    .map((r) => r.envelope.payload)
    .filter((p) => !eventId || p.eventId === eventId);

export const uyarilar = async (h: Harness, eventId?: string) =>
  (await yayin(h, 'supervisor.alert', eventId)).map((p) => p.code as string);

export const say = (list: string[], code: string) => list.filter((c) => c === code).length;

/** audit.log testler arasında boşaltılmaz: her zaman kendi kaydıyla süzülür. */
export const denetim = (h: Harness, action: string, entityId: string) =>
  h.rows<{ actor_kind: string; actor_id: string | null; data: Record<string, unknown> }>(
    'SELECT actor_kind, actor_id, data FROM audit.log WHERE action = $1 AND entity_id = $2 ORDER BY at, id',
    [action, entityId],
  );

/** Reddedilen isteğin HTTP kodu ve katalog kodu; geçerse 'ok'. */
export async function sonuc(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const x = e as { status?: number; response?: { code?: string }; message?: string };
    return x.status ? `${x.status} ${x.response?.code ?? ''}`.trim() : `HATA ${x.message}`;
  }
}

export const saniye = (from: Date | string, sec: number) => new Date(new Date(from).getTime() + sec * 1000);

/** Olayın kuyruğa son giriş anı (uyarı saatlerinin başlangıcı). */
export const kuyrukGirisi = async (h: Harness, id: string) =>
  new Date(
    (
      await h.rows<{ at: Date }>(
        `SELECT at FROM event.transition WHERE event_id = $1 AND to_state = 'OPERATOR_QUEUE' ORDER BY at DESC LIMIT 1`,
        [id],
      )
    )[0]!.at,
  );

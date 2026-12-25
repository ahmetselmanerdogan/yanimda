import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { type INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ChainStep, EventState, KafkaEnvelope, Signal, StepResult } from '@yanimda/contracts';

import { bus } from '../../src/common/bus';
import { FieldCipher } from '../../src/common/field-cipher';
import { configureHttpSecurity } from '../../src/common/http-security';
import { configureServerTimeouts } from '../../src/common/http-server';
import { ProblemFilter } from '../../src/common/problem.filter';
import { InMemoryTimers } from '../../src/common/timers/memory-timers';
import { ChainController } from '../../src/modules/chain/chain.controller';
import { ChainService } from '../../src/modules/chain/chain.service';
import { DispatchService } from '../../src/modules/chain/dispatch.service';
import { LadderService } from '../../src/modules/chain/ladder.service';
import { loadProcedures } from '../../src/modules/chain/procedures';
import { RecordingPush } from '../../src/modules/device/push.port';
import { EventService } from '../../src/modules/event/event.service';
import { ProtectionService } from '../../src/modules/event/protection.service';
import { OidcVerifier } from '../../src/modules/identity/oidc-verifier';
import { AlertsService } from '../../src/modules/metrics/alerts.service';
import { CoverageBoardService } from '../../src/modules/metrics/coverage-board.service';
import { SupervisorController } from '../../src/modules/metrics/metrics.module';
import { OncallService } from '../../src/modules/metrics/oncall.service';
import { SupervisorService } from '../../src/modules/metrics/supervisor.service';
import { NotifyService } from '../../src/modules/notify/notify.service';
import { ProfileService } from '../../src/modules/profile/profile.service';
import { HandoverService } from '../../src/modules/queue/handover.service';
import { QueueController } from '../../src/modules/queue/queue.controller';
import { FakeProvider } from '../../src/modules/telephony/fake-cpaas';
import type { TelephonyService } from '../../src/modules/telephony/telephony.service';
import { createHarness, type Harness, sig } from '../support/harness';

/**
 * g4 (zincir, 112, kapanış, yeni alarm, amir) senaryolarının ortak kurulumu: PGlite + gerçek servisler + gerçek HTTP
 * katmanı (denetleyici, OidcGuard, OpenApiBody, ProblemFilter). Yalnız token doğrulayıcı sahtedir: `<sub>:<ROL>`.
 */
export const OP = 'op-1';
export const SUP = 'sup-1';
export const as = (sub: string, role: 'OPERATOR' | 'SUPERVISOR' | 'ADMIN' = 'OPERATOR') => `${sub}:${role}`;
export const MIN = 60_000;
export const HOME = { lat: 41.0, lng: 29.0 };

export interface Services {
  timers: InMemoryTimers;
  events: EventService;
  chain: ChainService;
  dispatch: DispatchService;
  alerts: AlertsService;
  ladder: LadderService;
  profile: ProfileService;
  supervisor: SupervisorService;
}
export interface Reply<T = Record<string, unknown>> {
  status: number;
  body: T & { code?: string };
}
type Row = Record<string, unknown>;

/** Servisler her testte yeniden kurulur; HTTP uygulaması bir kez açılır ve o anki servise yönlenir. */
const LIFECYCLE = /^(then|onModuleInit|onModuleDestroy|onApplicationBootstrap|onApplicationShutdown|before.*)$/;
const live = (get: () => object | undefined): object =>
  new Proxy(
    {},
    {
      get(_t, p) {
        const s = get() as Record<PropertyKey, unknown> | undefined;
        if (!s || typeof p === 'symbol' || LIFECYCLE.test(p)) return undefined;
        const v = s[p];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v;
      },
    },
  );

export class World {
  h!: Harness;
  s!: Services;
  private notify?: NotifyService;
  private app!: INestApplication;
  private base = '';

  async open(): Promise<void> {
    this.h = await createHarness();
    const of = (k: keyof Services) => live(() => this.s?.[k]);
    const verifier = {
      enabled: true,
      verify: async (token: string) => {
        const [sub, role] = token.split(':');
        return { sub, realm: 'operations', roles: [role] };
      },
      auditGrace: async () => undefined,
    };
    class ScenarioModule {}
    Module({
      controllers: [ChainController, QueueController, SupervisorController],
      providers: [
        { provide: OidcVerifier, useValue: verifier },
        { provide: ChainService, useValue: of('chain') },
        { provide: DispatchService, useValue: of('dispatch') },
        { provide: EventService, useValue: of('events') },
        { provide: AlertsService, useValue: of('alerts') },
        { provide: SupervisorService, useValue: of('supervisor') },
        { provide: HandoverService, useValue: {} },
        { provide: ProtectionService, useValue: {} },
        { provide: CoverageBoardService, useValue: {} },
        { provide: OncallService, useValue: {} },
      ],
    })(ScenarioModule);
    this.app = await NestFactory.create(ScenarioModule, { logger: false });
    this.app.setGlobalPrefix('v1');
    this.app.useGlobalFilters(new ProblemFilter());
    configureHttpSecurity(this.app);
    configureServerTimeouts(this.app.getHttpServer(), {}); // main.ts ile aynı: 5 sn boşta kapanan bağlantı ECONNRESET verir (S-B-001)
    await this.app.listen(0, '127.0.0.1');
    this.base = `http://127.0.0.1:${(this.app.getHttpServer().address() as AddressInfo).port}/v1`;
  }

  /** Testler arası: tablolar boş, servisler yeni; 112 süreci ve amir uyarıları olay yayınına abone. */
  async reset(): Promise<void> {
    await this.stopNotify();
    await this.h.reset();
    const { h } = this;
    const timers = new InMemoryTimers();
    const events = h.events(timers);
    const profile = new ProfileService(h.db, new FieldCipher(`k1:${Buffer.alloc(32, 7).toString('base64')}`));
    this.s = {
      timers,
      events,
      profile,
      chain: new ChainService(h.db, events, loadProcedures('TR'), undefined, profile),
      dispatch: new DispatchService(h.db, h.outbox, timers),
      alerts: new AlertsService(h.db, h.outbox),
      ladder: new LadderService(h.db, h.outbox),
      supervisor: new SupervisorService(h.db),
    };
    this.s.dispatch.subscribe(bus);
    this.s.alerts.subscribe(bus);
  }

  /** Bildirim modülünü olay yayınına bağlar (sahte push / SMS / arama). `reset` ve `close` bitmesini bekler. */
  withNotify(): void {
    const fcm = { send: async () => ({ status: 'ok' as const, id: 'm1' }) };
    const cpaas = new FakeProvider({ stepMs: 1, talkMs: 1, transport: async () => undefined });
    this.notify = new NotifyService(this.h.db, new RecordingPush(), fcm, cpaas, { NOTIFY_SWEEP_MS: '0' });
    this.notify.subscribe(bus);
  }
  private async stopNotify(): Promise<void> {
    await this.notify?.settled();
    this.notify?.onModuleDestroy();
    this.notify = undefined;
  }
  /** Olay için aileye planlanan bildirim satırları: `KOD:KANAL`. */
  async planned(id: string): Promise<string[]> {
    await this.drain();
    const r = await this.h.rows<{ code: string; channel: string }>(
      `SELECT code, channel FROM notify.notification WHERE event_id = $1 AND audience = 'FAMILY'
       ORDER BY code, channel, recipient_id`,
      [id],
    );
    return r.map((x) => `${x.code}:${x.channel}`);
  }
  /** Hesap sahibi (uygulaması kurulu) ve iki yakını olan kişi. */
  async familyPerson(): Promise<string> {
    const p = await this.person();
    await this.contact(p, 'CONTACT', '+905550000023');
    await this.contact(p, 'CONTACT', '+905550000024', { priority: 2 });
    await this.h.rows(
      `INSERT INTO profile.family_member (id, protected_person_id, subject, role)
       VALUES (gen_random_uuid(), $1, $2, 'OWNER')`,
      [p, `fam-${p}`],
    );
    await this.h.rows(
      `INSERT INTO notify.push_target (id, subject, platform, token) VALUES (gen_random_uuid(), $1, 'FCM', $2)`,
      [`fam-${p}`, `tok-${p}`],
    );
    return p;
  }

  async close(): Promise<void> {
    await this.stopNotify();
    await this.app?.close();
    await this.h.close();
  }

  /** Zinciri verilen telefoniyle yeniden kurar (Ara → CPaaS). */
  withTelephony(tel: TelephonyService): void {
    this.s.chain = new ChainService(this.h.db, this.s.events, loadProcedures('TR'), tel, this.s.profile);
  }

  // ---- HTTP ----
  async api<T = Row>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, token = as(OP)): Promise<Reply<T>> {
    const r = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        connection: 'close', // boşta kalan bağlantıyı sunucu kapatınca sonraki istek düşmesin
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : {}) as Reply<T>['body'] };
  }
  result(id: string, n: number | string, body: unknown, token?: string) {
    return this.api('POST', `/events/${id}/chain/steps/${n}/result`, body, token);
  }
  close112(id: string, body: unknown, token?: string) {
    return this.api('POST', `/events/${id}/dispatch`, body, token);
  }
  closeEvent(id: string, body: unknown, token?: string) {
    return this.api('POST', `/events/${id}/close`, body, token);
  }
  escalate(id: string, body: unknown = {}, token?: string) {
    return this.api('POST', `/events/${id}/escalate-112`, body, token);
  }

  // ---- sinyal ve olay ----
  async send(kind: string, extra: Row = {}): Promise<ReturnType<typeof sig>> {
    const s = sig(kind, extra);
    await this.redeliver(s);
    return s;
  }
  redeliver(s: ReturnType<typeof sig>): Promise<void> {
    return bus.deliver<Signal>('signal.received', { payload: s } as unknown as KafkaEnvelope<Signal>);
  }
  drain() {
    return this.h.worker().drain();
  }
  /** Kişinin açık olayı. */
  async openEvent(person: string): Promise<{ id: string; type: string; state: EventState; priority: number }> {
    const [r] = await this.h.rows<{ id: string; type: string; state: EventState; priority: number }>(
      `SELECT id::text AS id, type, state, priority FROM event.event
       WHERE protected_person_id = $1 AND state <> 'CLOSED' ORDER BY created_at DESC`,
      [person],
    );
    if (!r) throw new Error('açık olay yok');
    return r;
  }
  eventsOf(person: string) {
    return this.h.rows<{ id: string; type: string; state: EventState; priority: number; is_test: boolean }>(
      `SELECT id::text AS id, type, state, priority, is_test FROM event.event
       WHERE protected_person_id = $1 ORDER BY created_at, id`,
      [person],
    );
  }
  async event(id: string) {
    const [r] = await this.h.rows<{
      type: string;
      state: EventState;
      priority: number;
      is_test: boolean;
      operator_id: string | null;
      confirmed_outcome: string | null;
      source_signal_ids: string[];
    }>(
      `SELECT type, state, priority, is_test, operator_id, confirmed_outcome, source_signal_ids
       FROM event.event WHERE id = $1`,
      [id],
    );
    return r!;
  }
  /** Alarm → kuyruk: düşme / hareketsizlik sorusunun süresi geçmiş sayılır. */
  async queued(kind: string, extra: Row = {}, person: string = randomUUID()): Promise<{ id: string; person: string }> {
    await this.send(kind, { protectedPersonId: person, ...extra });
    await this.expirePrompts(person);
    const ev = await this.openEvent(person);
    if (ev.state !== 'OPERATOR_QUEUE') throw new Error(`kuyrukta değil: ${ev.state}`);
    return { id: ev.id, person };
  }
  async expirePrompts(person: string): Promise<void> {
    await this.h.rows(
      `UPDATE event.event SET device_prompt_until = now() - interval '1 hour'
       WHERE protected_person_id = $1 AND state = 'DEVICE_PROMPT'`,
      [person],
    );
    await this.s.events.recoverOverdue(0);
  }
  async claimed(kind: string, extra: Row = {}, person?: string): Promise<{ id: string; person: string }> {
    const q = await this.queued(kind, extra, person);
    await this.s.chain.claim(q.id, OP);
    return q;
  }
  /** Olayı istenen operatör durumuna getirir. */
  async inState(kind: string, state: EventState, person?: string): Promise<{ id: string; person: string }> {
    const e = await (state === 'OPERATOR_QUEUE' ? this.queued(kind, {}, person) : this.claimed(kind, {}, person));
    const step = (body: Row) => this.s.chain.stepResult(e.id, 1, OP, body);
    if (state === 'CONTACT_CHAIN') await step({ result: 'NO_ANSWER' });
    if (state === 'CONFIRMED_OK') await step({ result: 'REACHED', assessment: 'OK' });
    if (state === 'CONFIRMED_EMERGENCY' || state === 'DISPATCH')
      await step({ result: 'REACHED', assessment: 'EMERGENCY' });
    if (state === 'DISPATCH') await this.reach112(e.id);
    const now = (await this.event(e.id)).state;
    if (now !== state) throw new Error(`beklenen ${state}, olan ${now}`);
    return e;
  }

  // ---- zincir ----
  async steps(id: string): Promise<ChainStep[]> {
    return (await this.s.chain.get(id)).chain!.steps;
  }
  async current(id: string): Promise<ChainStep | undefined> {
    return (await this.steps(id)).find((s) => !s.result);
  }
  /** Sıradaki adım `kind` olana dek adımları `result` ile geçer. */
  async walkTo(id: string, kind: string, result: StepResult = 'NO_ANSWER'): Promise<ChainStep> {
    for (let i = 0; i < 20; i++) {
      const cur = await this.current(id);
      if (!cur) break;
      if (cur.kind === kind) return cur;
      await this.s.chain.stepResult(id, cur.n, OP, { result });
    }
    throw new Error(`${kind} sırası gelmedi`);
  }
  /** Bekleyen 112 adımına "ulaşıldı" yazar ve yayını teslim eder (112 süreci açılır). */
  async reach112(id: string): Promise<void> {
    const n = (await this.steps(id)).find((s) => s.kind === 'CALL_112' && !s.result)!.n;
    await this.s.chain.stepResult(id, n, OP, { result: 'REACHED' });
    await this.drain();
  }

  // ---- gözlem ----
  async outbox(topic: string): Promise<Row[]> {
    const r = await this.h.rows<{ envelope: { payload: Row } }>(
      'SELECT envelope FROM event.outbox WHERE topic = $1 ORDER BY id',
      [topic],
    );
    return r.map((x) => x.envelope.payload);
  }
  /** Olayın kalıcı amir uyarıları (yayın teslim edildikten sonra). */
  async alertsOf(id: string): Promise<string[]> {
    await this.drain();
    const r = await this.h.rows<{ code: string }>(
      'SELECT code FROM event.supervisor_alert WHERE event_id = $1 ORDER BY at, code',
      [id],
    );
    return r.map((x) => x.code);
  }
  /** Olay için aileye istenen bildirim kodları. */
  async notices(id: string): Promise<string[]> {
    return (await this.outbox('notify.requested')).filter((p) => p.eventId === id).map((p) => String(p.code));
  }
  async audit(id: string, action: string): Promise<{ actor_kind: string; actor_id: string | null; data: Row }[]> {
    return this.h.rows(
      'SELECT actor_kind, actor_id, data FROM audit.log WHERE entity_id = $1 AND action = $2 ORDER BY id',
      [id, action],
    );
  }

  // ---- kişi ----
  async person(o: { impaired?: boolean; home?: boolean; id?: string } = {}): Promise<string> {
    const id = o.id ?? randomUUID();
    await this.h.rows(
      `INSERT INTO profile.protected_person (id, display_name, hearing_speech_impaired, lat, lng)
       VALUES ($1, 'Ayşe', $2, $3, $4)`,
      [id, !!o.impaired, o.home ? HOME.lat : null, o.home ? HOME.lng : null],
    );
    return id;
  }
  async device(person: string, kind: string, lastSeenMinAgo: number | null, onWrist: boolean | null = true) {
    const id = randomUUID();
    await this.h.rows(
      `INSERT INTO device.device (id, protected_person_id, kind, last_seen_at, on_wrist, charging)
       VALUES ($1, $2, $3, $4, $5, false)`,
      [
        id,
        person,
        kind,
        lastSeenMinAgo === null ? null : new Date(Date.now() - lastSeenMinAgo * MIN).toISOString(),
        onWrist,
      ],
    );
    return id;
  }
  async contact(person: string, role: string, phone: string, o: { priority?: number; hasKey?: boolean } = {}) {
    await this.h.rows(
      `INSERT INTO profile.contact (id, protected_person_id, role, priority, phone_e164, has_key, arrival_min)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 10)`,
      [person, role, o.priority ?? 1, phone, !!o.hasKey],
    );
  }
}

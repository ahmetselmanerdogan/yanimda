import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { type KafkaEnvelope, type SupervisorAlert, TOPICS } from '@yanimda/contracts';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { withTimeout } from '../../common/redis';
import { safeError } from '../../common/safe-error';
import { EventService } from '../event/event.service';
import { loadRulePack, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { OidcVerifier, type Role, type UserPrincipal } from '../identity/oidc-verifier';
import { type SupervisorDashboard, SupervisorService } from '../metrics/supervisor.service';
import { SyntheticService } from '../metrics/synthetic.service';
import { REDIS } from '../signal/idempotency.store';
import { queueRow, queueRows, visibleQueue } from './queue-view';

export const QUEUE_WS_PATH = '/v1/ws/queue';
const CHANNEL = 'yanimda:queue';
const AUTH_TIMEOUT_MS = 5_000;
const PING_MS = 30_000;
/** Yayın çekirdek teslimin içindedir: Redis susarsa SOS'un olayı bunu beklemesin, yerel istemcilere geçilir. */
const PUBLISH_TIMEOUT_MS = 500;
const SNAPSHOT_LIMIT = 200;
const ALLOWED: Role[] = ['OPERATOR', 'SUPERVISOR'];
/** Kimlik sunucusu kapalıyken süresi dolan bağlantı bu aralıkla yeniden denetlenir (sunucu dönünce uzatma biter). */
const GRACE_RECHECK_MS = 30_000;
/** Tüm personele giden uyarılar: sahipsiz iş ya da servis durumu; üstlenebilecek herkes görmeli. */
const EVERYONE: ReadonlySet<string> = new Set([
  'O-QUEUE-UNCLAIMED',
  'O-P1-UNCLAIMED',
  'O-NO-OPERATOR',
  'O-CPAAS-DOWN',
  'O-INBOUND-WAITING',
  'O-ALARM-DLQ',
]);
/** Amirle birlikte olayın operatörüne de giden uyarılar; olay sahipsizse herkese. */
const OWNER_TOO: ReadonlySet<string> = new Set(['O-112-DEADLINE', 'O-FIRST-CALL-LATE', 'O-EMERGENCY-NO-112']);
export const QUEUE_ENV = Symbol('QUEUE_ENV');

/** Sunucu → istemci mesajları (T-022). */
export type QueueMessage =
  | { type: 'ready'; user: { sub: string; roles: Role[] } }
  | { type: 'snapshot'; items: unknown[]; total: number }
  | { type: 'upsert'; item: unknown; alarm?: string }
  | { type: 'remove'; eventId: string }
  | { type: 'alert'; alert: SupervisorAlert }
  /** T-074: yalnız amire, bağlanınca ve SUPERVISOR_PUSH_MS (5 sn) aralıkla. */
  | { type: 'dashboard'; dashboard: SupervisorDashboard }
  /**
   * İnceleme bulgusu 8: tüm personele kuyrukta bekleyen gelen SOS araması sayısı (bağlanınca ve değişince;
   * SUPERVISOR_PUSH_MS aralıkla denetlenir). Kişi adı / numara yok.
   */
  | { type: 'inbound'; queued: number; oldestQueuedSec: number | null }
  /**
   * T-101: `SUPERVISOR_PUSH_MS` aralıkla kuyruk veritabanıyla eşitlenir; liste değiştiyse `snapshot`, değişmediyse
   * `tick`. Konsol 20 sn hiçbir mesaj almazsa bağlantıyı kopmuş sayar (donmuş ekran "Canlı" görünmesin).
   */
  | { type: 'tick'; at: string };

/** Örnekler arası yayın: değişen olay kimliği veya amir uyarısı. */
type Fanout = { eventId: string; alarm?: string } | { alert: SupervisorAlert };

/**
 * Denetim bulgu 9: mevcut olaya gelen yeni / yükselen alarm (operatördeki ya da kuyruktaki olaya NEW_ALARM, kuyruktaki olayın türü
 * yükseldi veya SOS ile öncelik yükseldi, kişi yardım istedi) → konsol ses ve uyarı verir. Diğer güncellemeler sessiz.
 */
export function alarmOf(payload: unknown): string | undefined {
  const p = (payload ?? {}) as {
    reason?: string;
    alarm?: string;
    type?: string;
    priority?: number;
    previousPriority?: number;
  };
  if (p.reason === 'NEW_ALARM') return p.alarm;
  if (p.reason === 'UPGRADED') return p.type;
  if (p.reason === 'HELP_ASKED') return p.reason; // zaten P1 olan olayda öncelik değişmez, yine de uyarır
  if (typeof p.previousPriority === 'number' && typeof p.priority === 'number' && p.priority < p.previousPriority)
    return p.reason;
  return undefined;
}

interface Client {
  ws: WebSocket;
  user?: UserPrincipal;
  expiry?: NodeJS.Timeout;
  alive: boolean;
}

/**
 * T-022 canlı kuyruk: `GET /v1/ws/queue` (WebSocket). Tarayıcı WS'de başlık gönderemediği için kimlik ilk mesajla:
 * `{type:'auth', token}` (5 sn içinde; token yenilenince tekrar gönderilir, süresi dolan bağlantı 4401 ile kapanır).
 * Bağlanınca/yeniden bağlanınca tam liste (`snapshot`), sonra `upsert` / `remove` / `alert`.
 *
 * Outbox işçisi tek örnekte çalışır (kira); değişiklik Redis pub/sub ile tüm API örneklerine dağıtılır, her örnek
 * kendi istemcilerine yayınlar. Redis yoksa yalnız yerel istemcilere (tek örnek kurulumunda kayıp yok).
 */
@Injectable()
export class QueueGateway implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('QueueWs');
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  private readonly clients = new Set<Client>();
  private readonly unsub: (() => void)[] = [];
  private sub?: Redis;
  private ping?: NodeJS.Timeout;
  private push?: NodeJS.Timeout;
  private pushing = false;
  private server?: Server;
  private readonly rules: RulesProvider;
  private readonly onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(req, socket, head);

  constructor(
    @Inject(EventService) private readonly events: EventService,
    @Inject(OidcVerifier) private readonly verifier: OidcVerifier,
    @Optional() @Inject(REDIS) private readonly redis?: Redis,
    @Optional() @Inject(HttpAdapterHost) private readonly host?: HttpAdapterHost,
    @Optional() @Inject(SupervisorService) private readonly supervisor?: SupervisorService,
    @Optional() @Inject(QUEUE_ENV) private readonly env: NodeJS.ProcessEnv = process.env,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject(SyntheticService) private readonly synthetic?: SyntheticService,
  ) {
    this.rules = rules ?? staticRules(loadRulePack());
  }

  onApplicationBootstrap() {
    const server = this.host?.httpAdapter?.getHttpServer() as Server | undefined;
    if (server) this.attach(server);
  }

  async onApplicationShutdown() {
    await this.close();
  }

  /** HTTP sunucusuna bağlan (Nest dışında testlerde de kullanılır). */
  attach(server: Server, bus: LocalBus = globalBus) {
    this.server = server;
    server.on('upgrade', this.onUpgrade);
    for (const topic of [TOPICS.eventCreated, TOPICS.eventTransitioned, TOPICS.eventClosed, TOPICS.eventUpdated])
      this.unsub.push(
        bus.subscribe<{ eventId?: string; id?: string }>(topic, (e) => {
          const alarm = topic === TOPICS.eventUpdated ? alarmOf(e.payload) : undefined;
          return this.fanout({ eventId: eventIdOf(e), ...(alarm ? { alarm } : {}) });
        }),
      );
    this.unsub.push(bus.subscribe<SupervisorAlert>(TOPICS.supervisorAlert, (e) => this.fanout({ alert: e.payload })));
    this.subscribeRedis();
    this.ping = setInterval(() => this.heartbeat(), PING_MS);
    this.ping.unref();
    const every = Number(this.env.SUPERVISOR_PUSH_MS ?? 5_000);
    if (every > 0) {
      this.push = setInterval(() => {
        void this.syncQueue();
        void this.pushDashboard();
        void this.pushInbound();
      }, every);
      this.push.unref();
    }
  }

  async close() {
    this.server?.off('upgrade', this.onUpgrade);
    for (const u of this.unsub.splice(0)) u();
    clearInterval(this.ping);
    clearInterval(this.push);
    for (const c of this.clients) c.ws.terminate();
    this.clients.clear();
    this.sub?.disconnect();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }

  get size() {
    return this.clients.size;
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = (req.url ?? '').split('?')[0];
    if (path !== QUEUE_WS_PATH) return; // başka WS yolu yok; Nest/ws dışındaki dinleyicilere bırak
    this.wss.handleUpgrade(req, socket, head, (ws) => this.connect(ws));
  }

  private connect(ws: WebSocket) {
    const c: Client = { ws, alive: true };
    this.clients.add(c);
    const authTimer = setTimeout(() => !c.user && ws.close(4401, 'auth'), AUTH_TIMEOUT_MS);
    ws.on('pong', () => (c.alive = true));
    ws.on('close', () => {
      clearTimeout(authTimer);
      clearTimeout(c.expiry);
      this.clients.delete(c);
    });
    ws.on('error', () => ws.terminate());
    ws.on('message', (raw) => void this.onMessage(c, raw.toString()).catch(() => ws.close(1011, 'error')));
  }

  private async onMessage(c: Client, raw: string) {
    let msg: { type?: unknown; token?: unknown };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return c.ws.close(4400, 'json');
    }
    if (msg.type !== 'auth' || typeof msg.token !== 'string') return c.ws.close(4400, 'type');
    let user: UserPrincipal;
    let exp: number;
    try {
      user = await this.verifier.verify(msg.token, new Date(), { grace: true });
      exp = expOf(msg.token);
    } catch {
      return c.ws.close(4401, 'auth');
    }
    if (!user.roles.some((r) => ALLOWED.includes(r))) return c.ws.close(4403, 'role');
    const first = !c.user;
    c.user = user;
    await this.verifier.auditGrace(user, GRACE_USE);
    this.watchExpiry(c, msg.token, user.graceExp === undefined ? exp * 1000 - Date.now() : GRACE_RECHECK_MS);
    if (!first) return; // token yenileme
    this.send(c, { type: 'ready', user: { sub: user.sub, roles: user.roles } });
    this.send(c, { type: 'snapshot', ...(await this.snapshot()) });
    await this.markSeen(c);
    if (isSupervisor(c)) await this.pushDashboard(c);
    await this.pushInbound(c);
  }

  private async snapshot() {
    const { items, total } = await visibleQueue(this.events, { limit: SNAPSHOT_LIMIT, offset: 0 }, this.synthetic);
    return { items: queueRows(items, this.rules.current()), total };
  }

  /**
   * Token süresi dolunca bağlantı 4401 ile kapanır. Kimlik sunucusu kapalıysa (T-104) kapanmaz: operatör elindeki olayı
   * kaybetmesin; en çok AUTH_GRACE_SEC, 30 sn'de bir yeniden denetlenerek sürer.
   */
  private watchExpiry(c: Client, token: string, ms: number) {
    clearTimeout(c.expiry);
    c.expiry = setTimeout(
      () => {
        void this.verifier
          .verify(token, new Date(), { grace: true })
          .then(async (u) => {
            if (c.ws.readyState !== WebSocket.OPEN) return;
            // exp anında token saat kayması payıyla (30 sn) hâlâ geçerlidir: kararı sunucunun durumu verir.
            if (u.graceExp === undefined && !(await this.verifier.idpDown())) return c.ws.close(4401, 'expired');
            await this.verifier.auditGrace(u, GRACE_USE);
            this.watchExpiry(c, token, GRACE_RECHECK_MS);
          })
          .catch(() => c.ws.close(4401, 'expired'));
      },
      Math.max(0, ms),
    );
    c.expiry.unref?.();
  }

  private lastQueue = '';
  private syncing = false;

  /**
   * T-101: canlı yayın Redis pub/sub'a bağlı ve outbox işçisi ayrı kapta çalışır; Redis kesilirse yeni SOS hiçbir
   * ekrana düşmezdi. Bu yüzden her örnek kuyruğu aralıkla veritabanından okur. Hata fırlatmaz (veritabanı da yoksa
   * mesaj gitmez, konsol bunu bağlantı kaybı olarak gösterir).
   */
  private async syncQueue() {
    if (this.syncing || ![...this.clients].some((c) => c.user)) return;
    this.syncing = true;
    try {
      const { items, total } = await this.snapshot();
      const key = JSON.stringify(items);
      this.broadcast(
        key === this.lastQueue ? { type: 'tick', at: new Date().toISOString() } : { type: 'snapshot', items, total },
      );
      this.lastQueue = key;
    } catch (e) {
      this.log.warn(`Kuyruk eşitlemesi başarısız: ${safeError(e)}`);
    } finally {
      this.syncing = false;
    }
  }

  private lastInbound = '';

  /** Gelen arama kuyruğu özeti: bağlanana hemen, diğerlerine yalnız değişince. Hata fırlatmaz. */
  private async pushInbound(only?: Client) {
    if (!this.supervisor || (!only && !this.clients.size)) return;
    try {
      const s = await this.supervisor.inbound();
      const m: QueueMessage = { type: 'inbound', queued: s.queued, oldestQueuedSec: s.oldestQueuedSec };
      const key = `${s.queued}`;
      if (only) return this.send(only, m);
      // Sayı değişince yayınla; kuyruk doluyken bekleme süresi de güncel kalsın (her turda).
      if (key === this.lastInbound && s.queued === 0) return;
      this.lastInbound = key;
      this.broadcast(m);
    } catch (e) {
      this.log.warn(`Gelen arama özeti yayını başarısız: ${safeError(e)}`);
    }
  }

  /** T-074: amir istemcilerine pano (tek hesap, hepsine aynı). Hata fırlatmaz. */
  private async pushDashboard(only?: Client) {
    if (!this.supervisor) return;
    const targets = only ? [only] : [...this.clients].filter(isSupervisor);
    if (!targets.length || (!only && this.pushing)) return;
    if (!only) this.pushing = true;
    try {
      const data = JSON.stringify({ type: 'dashboard', dashboard: await this.supervisor.dashboard() });
      for (const c of targets) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
    } catch (e) {
      this.log.warn(`Amir panosu yayını başarısız: ${safeError(e)}`);
    } finally {
      if (!only) this.pushing = false;
    }
  }

  /** T-074: bağlı personel "görüldü" (amir kartı: bağlı mı, ad). Ad log'a yazılmaz. */
  private async markSeen(c: Client) {
    if (!this.supervisor || !c.user) return;
    try {
      const kind = c.user.roles.includes('OPERATOR') ? 'OPERATOR' : 'SUPERVISOR';
      await this.supervisor.seen(c.user.sub, c.user.name ?? null, kind);
    } catch (e) {
      this.log.warn(`Operatör görüldü yazılamadı: ${safeError(e)}`);
    }
  }

  /** Bus aboneliği: hata fırlatmaz (outbox teslimini tekrarlatmamak için). */
  private async fanout(f: Fanout) {
    if ('eventId' in f && !f.eventId) return;
    if (this.redis && this.redis.status === 'ready') {
      try {
        await withTimeout(this.redis.publish(CHANNEL, JSON.stringify(f)), PUBLISH_TIMEOUT_MS);
        return;
      } catch (e) {
        this.log.warn(`Redis yayını başarısız, yalnız yerel: ${safeError(e)}`);
      }
    }
    await this.deliver(f);
  }

  private subscribeRedis() {
    if (!this.redis || typeof this.redis.duplicate !== 'function') return;
    const sub = this.redis.duplicate();
    this.sub = sub;
    sub.on('error', () => undefined); // ana bağlantı zaten raporluyor
    sub.on('message', (_ch: string, m: string) => {
      try {
        void this.deliver(JSON.parse(m) as Fanout);
      } catch {
        /* bozuk mesaj */
      }
    });
    const subscribe = () => void sub.subscribe(CHANNEL).catch(() => undefined);
    sub.on('ready', subscribe);
    if (sub.status === 'ready') subscribe();
  }

  private async deliver(f: Fanout) {
    if (!this.clients.size) return;
    try {
      // Amir uyarıları SUPERVISOR/ADMIN'e; sahipsiz iş ve servis durumu herkese; geciken olay sahibine de.
      if ('alert' in f) {
        const { code, operatorId } = f.alert;
        const all = EVERYONE.has(code) || (OWNER_TOO.has(code) && !operatorId);
        return this.broadcast(
          { type: 'alert', alert: f.alert },
          all
            ? undefined
            : (c) =>
                !!c.user?.roles.some((r) => r === 'SUPERVISOR' || r === 'ADMIN') ||
                (OWNER_TOO.has(code) && c.user?.sub === operatorId),
        );
      }
      const item = await this.events.queueItem(f.eventId);
      if (item?.isTest && (await this.synthetic?.among([item]))?.size) return; // sentetik sonda ekrana çıkmaz
      this.broadcast(
        item
          ? { type: 'upsert', item: queueRow(item, this.rules.current()), ...(f.alarm ? { alarm: f.alarm } : {}) }
          : { type: 'remove', eventId: f.eventId },
      );
    } catch (e) {
      this.log.warn(`Kuyruk yayını başarısız: ${safeError(e)}`);
    }
  }

  private broadcast(m: QueueMessage, only?: (c: Client) => boolean) {
    const data = JSON.stringify(m);
    for (const c of this.clients)
      if (c.user && c.ws.readyState === WebSocket.OPEN && (!only || only(c))) c.ws.send(data);
  }

  private send(c: Client, m: QueueMessage) {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(m));
  }

  private heartbeat() {
    // Abone bağlantısı komut göndermez: yarı açık kalırsa yalnız bu yoklama fark eder (cevap yoksa soket yenilenir).
    if (this.sub?.status === 'ready') void this.sub.ping().catch(() => undefined);
    for (const c of this.clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
      void this.markSeen(c);
    }
  }
}

/** Denetim: canlı kuyruk bağlantısının uzatılması (okuma sayılır, dakikada bir). */
const GRACE_USE = { method: 'GET', what: 'QueueGateway' };

const isSupervisor = (c: Client) => !!c.user?.roles.includes('SUPERVISOR');

function eventIdOf(e: KafkaEnvelope<{ eventId?: string; id?: string }>): string {
  return e.payload?.eventId ?? e.payload?.id ?? '';
}

function expOf(token: string): number {
  const p = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: number };
  return p.exp ?? 0;
}

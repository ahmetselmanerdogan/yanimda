import type { QueueItem, SupervisorDashboard } from './api';

export type ServerMessage =
  | { type: 'ready'; user: { sub: string; roles: string[] } }
  | { type: 'snapshot'; items: QueueItem[]; total: number }
  | { type: 'upsert'; item: QueueItem; alarm?: string }
  | { type: 'remove'; eventId: string }
  | {
      type: 'alert';
      alert: {
        code: string;
        eventId: string | null;
        eventType: string;
        operatorId?: string;
        protectedPersonId?: string;
        at: string;
        persistent?: boolean;
      };
    }
  | { type: 'dashboard'; dashboard: SupervisorDashboard }
  | { type: 'inbound'; queued: number; oldestQueuedSec: number | null }
  /** Kuyruk değişmedi, bağlantı canlı (5 sn'de bir). */
  | { type: 'tick'; at: string };

export interface LiveHandlers {
  onMessage(m: ServerMessage): void;
  onStatus(online: boolean): void;
}

/** Sunucu en geç 5 sn'de bir mesaj gönderir; bu süre sessizse bağlantı açık görünse de ekran donmuştur. */
export const SILENT_MS = 20_000;

/**
 * T-022 canlı kuyruk istemcisi: bağlanınca token'ı ilk mesajla gönderir, token yenilenince tekrar gönderir,
 * koparsa 1→10 sn artan aralıkla yeniden bağlanır (sunucu yeniden bağlanınca tam liste gönderir).
 */
export class QueueSocket {
  private ws?: WebSocket;
  private retry = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private watchdog?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly url: string,
    private readonly token: () => Promise<string | null>,
    private readonly h: LiveHandlers,
  ) {}

  start() {
    this.closed = false;
    this.connect();
  }

  stop() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.watchdog);
    this.ws?.close(1000);
  }

  /** Token yenilendi: açık bağlantıda yeniden kimlik. */
  async reauth() {
    const t = await this.token();
    if (t && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'auth', token: t }));
  }

  /** Her mesajda yeniden kurulur; dolarsa bağlantı bırakılıp yeniden kurulur (yarı açık TCP, donmuş sunucu). */
  private watch(ws: WebSocket) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      if (this.ws !== ws || this.closed) return;
      this.ws = undefined;
      ws.onclose = ws.onmessage = ws.onopen = null; // yarı açık bağlantıda onclose dakikalarca gelmeyebilir
      ws.close();
      this.dropped();
    }, SILENT_MS);
  }

  private dropped() {
    clearTimeout(this.watchdog);
    this.h.onStatus(false);
    if (this.closed) return;
    const wait = Math.min(1000 * 2 ** this.retry++, 10_000);
    this.timer = setTimeout(() => this.connect(), wait);
  }

  private connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    this.watch(ws);
    ws.onopen = async () => {
      const t = await this.token();
      if (!t) return ws.close(4401);
      ws.send(JSON.stringify({ type: 'auth', token: t }));
    };
    ws.onmessage = (e) => {
      this.watch(ws);
      const m = JSON.parse(String(e.data)) as ServerMessage;
      if (m.type === 'ready') {
        this.retry = 0;
        this.h.onStatus(true);
      }
      this.h.onMessage(m);
    };
    ws.onclose = () => this.dropped();
  }
}

import { Logger } from '@nestjs/common';

import { safeError } from '../safe-error';
import { assertKind, type TimerHandler, type TimerJob, timerJobId, type TimerKind, type Timers } from './timers';

/** Süreç içi zamanlayıcı (setTimeout). Yalnız testler içindir: yeniden başlatmada işler kaybolur. */
export class InMemoryTimers implements Timers {
  private readonly log = new Logger('InMemoryTimers');
  private readonly handlers = new Map<TimerKind, TimerHandler>();
  private readonly jobs = new Map<string, { job: TimerJob; delayMs: number; t: NodeJS.Timeout }>();
  private readonly running = new Set<Promise<void>>();

  on(kind: TimerKind, handler: TimerHandler): void {
    this.handlers.set(kind, handler);
  }

  async schedule(eventId: string, kind: TimerKind, delayMs: number, data?: Record<string, unknown>): Promise<void> {
    assertKind(kind);
    const id = timerJobId(eventId, kind);
    if (this.jobs.has(id)) return;
    const job: TimerJob = { eventId, kind, ...(data ? { data } : {}) };
    const t = setTimeout(() => {
      this.jobs.delete(id);
      // Kendiliğinden tetiklenen işin hatasını bekleyen yoktur (ör. test veritabanını kapatmış): süreci düşürmesin.
      this.run(job).catch((e) => this.log.warn(`Zamanlayıcı işleyicisi başarısız (${kind}): ${safeError(e)}`));
    }, delayMs);
    this.jobs.set(id, { job, delayMs, t });
  }

  async cancel(eventId: string, kind: TimerKind): Promise<void> {
    const id = timerJobId(eventId, kind);
    clearTimeout(this.jobs.get(id)?.t);
    this.jobs.delete(id);
  }

  /**
   * Test: işi süresini beklemeden, kurulduğu veriyle çalıştır. Bekleyen yoksa da çalıştırır (geç gelen/çift teslim
   * benzetimi); öyleyse veri `data`'dan gelir.
   */
  async fire(eventId: string, kind: TimerKind, data = this.jobs.get(timerJobId(eventId, kind))?.job.data) {
    await this.cancel(eventId, kind);
    await this.run({ eventId, kind, ...(data ? { data } : {}) });
  }

  pendingIds(): string[] {
    return [...this.jobs.keys()];
  }

  delayOf(id: string): number | undefined {
    return this.jobs.get(id)?.delayMs;
  }

  /** Test: tetiklenmiş işleyicilerin bitmesini bekle. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  private run(job: TimerJob): Promise<void> {
    const p = (async () => {
      await this.handlers.get(job.kind)?.(job);
    })();
    this.running.add(p);
    return p.finally(() => this.running.delete(p));
  }
}

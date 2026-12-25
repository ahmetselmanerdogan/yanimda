import { Redis } from 'ioredis';
import { afterEach, describe, expect, inject, it } from 'vitest';

import { BullTimers, type BullTimersOptions } from '../src/common/timers/bull-timers';

/**
 * T-113 denetim 2: iki API kopyası. İşi kuran kopyanın (A) yerel yedeği, işi öbür kopya (B) bitirmiş olsa da süre +
 * pay sonra yeniden çalışıyordu. Yedek önce Redis'e bakar; kesin kanıt yoksa (iz yok, Redis sessiz) yine çalışır.
 * A'nın işçisi başlatılmaz: işi her zaman B alır, A yalnız yedeğiyle çalışabilir.
 */
const url = inject('redisTestUrl');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!url)('BullTimers, iki kopya', () => {
  const open: BullTimers[] = [];
  const admin: Redis[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((t) => t.close()));
    for (const r of admin.splice(0)) r.disconnect();
  });
  const setup = (o: Partial<BullTimersOptions> = {}) => {
    const prefix = `kopya-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const runs: string[] = [];
    const make = (name: string) => {
      const t = new BullTimers({ url: url!, prefix, addTimeoutMs: 800, backupGraceMs: 700, ...o });
      t.on('prompt-expire', async (j) => void runs.push(`${name}:${j.eventId}`));
      open.push(t);
      return t;
    };
    const redis = new Redis(url!);
    admin.push(redis);
    return { a: make('A'), b: make('B'), runs, redis, prefix };
  };

  it('işi öbür kopya bitirdiyse kuran kopyanın yedeği çalışmaz', async () => {
    const { a, b, runs } = setup();
    await b.start();
    for (let i = 0; i < 5; i++) await a.schedule(`ev-${i}`, 'prompt-expire', 200);
    await sleep(2000);
    expect(runs.sort()).toEqual([0, 1, 2, 3, 4].map((i) => `B:ev-${i}`));
  });

  it('öbür kopya işi bitirip ileri bir ana yeniden kurduysa eski yedek erken çalışmaz; iş zamanında bir kez çalışır', async () => {
    const { a, b, runs } = setup();
    let n = 0;
    b.on('prompt-expire', async (j) => {
      runs.push(`B${++n}`);
      if (n === 1) await b.schedule(j.eventId, 'prompt-expire', 2500);
    });
    await b.start();
    await a.schedule('ev-r', 'prompt-expire', 200);
    await sleep(1800); // A'nın yedeği 900 ms'de doldu
    expect(runs).toEqual(['B1']);
    await sleep(2500);
    expect(runs).toEqual(['B1', 'B2']);
  });

  it('işi kimse almadıysa yedek çalışır (işçi yok)', async () => {
    const { a, runs } = setup();
    await a.schedule('ev-w', 'prompt-expire', 100);
    await sleep(1500);
    expect(runs).toEqual(['A:ev-w']);
  });

  it('Redis verisi silindiyse yedek çalışır: iz yokluğu bitti sayılmaz', async () => {
    const { a, b, runs, redis, prefix } = setup();
    await b.start();
    await a.schedule('ev-k', 'prompt-expire', 1000);
    await redis.del(...(await redis.keys(`${prefix}:*`)));
    await sleep(2300);
    expect(runs).toEqual(['A:ev-k']);
  });

  it('Redis süre dolunca susmuşsa yedek çalışır', async () => {
    const { a, runs, redis } = setup();
    await a.schedule('ev-s', 'prompt-expire', 200);
    await redis.call('CLIENT', 'PAUSE', '3000', 'ALL');
    await sleep(2200); // 900 ms yedek + 800 ms sorgu sınırı
    expect(runs).toEqual(['A:ev-s']);
    await sleep(1200);
  });

  it('öbür kopyada başarısız kalan iş yedekten çalışır', async () => {
    const { a, b, runs } = setup({ attempts: 1 });
    b.on('prompt-expire', async () => {
      runs.push('B!');
      throw new Error('işlenemedi');
    });
    await b.start();
    await a.schedule('ev-f', 'prompt-expire', 200);
    await sleep(1600);
    expect(runs).toEqual(['B!', 'A:ev-f']);
  });
});

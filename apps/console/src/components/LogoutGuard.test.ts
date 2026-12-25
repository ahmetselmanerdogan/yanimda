import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type QueueItem } from '../lib/api';
import { heldEvents, releaseAll } from './LogoutGuard';

/** T-108 (operasyon-9): çıkış denetimi üç görünümde ortak; elde olay varken sessizce çıkılmaz. */
const item = (id: string, x: Partial<QueueItem> = {}): QueueItem => ({
  eventId: id,
  type: 'SOS',
  priority: 1,
  state: 'CONTACT_CHAIN',
  createdAt: '2026-12-01T10:00:00Z',
  escalatedAt: null,
  lockedBy: 'me',
  lockUntil: null,
  isTest: false,
  person: null,
  ...x,
});
const api = (x: Partial<Parameters<typeof heldEvents>[0]> = {}) => ({
  queue: async () => ({ items: [] as QueueItem[], total: 0 }),
  handover: vi.fn(async () => undefined),
  ...x,
});
const ids = (xs: QueueItem[]) => xs.map((i) => i.eventId);

describe('elimdeki olaylar', () => {
  afterEach(() => void vi.useRealTimers());
  it('sunucudan: yalnız benim, açık ve kabul edilmiş olanlar', async () => {
    const items = [
      item('a'),
      item('b', { lockedBy: 'other' }),
      item('c', { state: 'OPERATOR_QUEUE', lockedBy: null }),
      item('d', { state: 'OPERATOR_ASSIGNED', offerUntil: new Date(Date.now() + 10_000).toISOString() }),
      item('e', { state: 'DISPATCH' }),
    ];
    expect(ids(await heldEvents(api({ queue: async () => ({ items, total: 5 }) }), 'me'))).toEqual(['a', 'e']);
  });
  it('sunucu hata verir ya da 3 sn cevap vermezse ekranın bildiği liste; çıkış kilitlenmez', async () => {
    const fail = api({ queue: async () => Promise.reject(new ApiError(503, 'x')) });
    expect(ids(await heldEvents(fail, 'me', [item('k')]))).toEqual(['k']);
    expect(await heldEvents(fail, 'me')).toEqual([]);
    vi.useFakeTimers();
    const hung = heldEvents(api({ queue: () => new Promise<never>(() => undefined) }), 'me', [item('k')]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ids(await hung)).toEqual(['k']);
  });
});

describe('bırakma', () => {
  it('hepsi notla bırakılır; başkasına geçmiş olan atlanır', async () => {
    const done: string[] = [];
    const a = api({
      handover: vi.fn(async (id: string) => {
        if (id === 'a') throw new ApiError(409, 'x', 'O-ERR-NOT-YOURS');
      }),
    });
    await releaseAll(a, [item('a'), item('b')], 'not', (id) => done.push(id));
    expect(done).toEqual(['a', 'b']);
    expect(a.handover).toHaveBeenLastCalledWith('b', null, 'not');
  });
  it('hata çıkışı durdurur, bırakılan yeniden denenmez; eski API (uç yok) durdurmaz', async () => {
    const done: string[] = [];
    const a = api({
      handover: vi.fn(async (id: string) => {
        if (id === 'b') throw new ApiError(500, 'x');
      }),
    });
    await expect(releaseAll(a, [item('a'), item('b')], 'not', (id) => done.push(id))).rejects.toThrow();
    expect(done).toEqual(['a']);
    const old = api({
      handover: vi.fn(async () => Promise.reject(new ApiError(404, 'Cannot POST /v1/events/a/handover'))),
    });
    await expect(releaseAll(old, [item('a'), item('b')], 'not', () => undefined)).resolves.toBeUndefined();
    expect(old.handover).toHaveBeenCalledTimes(1);
  });
});

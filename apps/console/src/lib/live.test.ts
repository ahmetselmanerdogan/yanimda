import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QueueSocket, SILENT_MS } from './live';

class FakeWs {
  static OPEN = 1;
  static all: FakeWs[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  send = vi.fn();
  constructor() {
    FakeWs.all.push(this);
  }
}

describe('T-101 donmuş bağlantı', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWs.all = [];
    vi.stubGlobal('WebSocket', FakeWs);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('20 sn mesaj gelmezse çevrimdışı gösterir ve yeniden bağlanır; mesaj geldikçe bağlı kalır', () => {
    const status: boolean[] = [];
    const s = new QueueSocket('ws://x', async () => 't', {
      onStatus: (o) => status.push(o),
      onMessage: () => undefined,
    });
    s.start();
    const ws = FakeWs.all[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: 'ready', user: { sub: 'a', roles: [] } }) });
    expect(status).toEqual([true]);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(SILENT_MS - 1000);
      ws.onmessage!({ data: JSON.stringify({ type: 'tick', at: '' }) });
    }
    expect(status).toEqual([true]);
    vi.advanceTimersByTime(SILENT_MS);
    expect(status).toEqual([true, false]);
    expect(ws.close).toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(FakeWs.all).toHaveLength(2);
    s.stop();
    vi.advanceTimersByTime(60_000);
    expect(FakeWs.all).toHaveLength(2);
  });
});

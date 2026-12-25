import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { onNotificationOpen } from './push';

/** T-108: bildirim acilse ekranda kalır; tıklayınca olayın adresi, süren görüşmeyi koparmadan açılır. */
const ORIGIN = 'https://konsol.test';
type Handler = (e: Record<string, unknown>) => void;
function load(clients: unknown[]) {
  const on: Record<string, Handler> = {};
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => undefined);
  const self = {
    addEventListener: (k: string, fn: Handler) => void (on[k] = fn),
    location: { origin: ORIGIN },
    registration: { showNotification },
    clients: { matchAll: async () => clients, openWindow },
  };
  const code = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8');
  runInContext(code, createContext({ self, caches: {}, URL, MessageChannel, setTimeout, clearTimeout, Promise }));
  const fire = async (kind: string, e: Record<string, unknown>) => {
    let done: unknown;
    on[kind]!({ ...e, waitUntil: (p: unknown) => (done = p) });
    await done;
  };
  return { fire, showNotification, openWindow };
}
const click = (url?: string) => ({ notification: { close: () => undefined, data: { url } } });

describe('service worker bildirimi', () => {
  it('acil bildirim kapanana dek kalır', async () => {
    const sw = load([]);
    await sw.fire('push', { data: { json: () => ({ title: 'x', urgent: true, url: '/konsol?event=e1' }) } });
    expect(sw.showNotification).toHaveBeenCalledWith(
      'x',
      expect.objectContaining({ requireInteraction: true, renotify: true, data: { url: '/konsol?event=e1' } }),
    );
  });
  it('açık sekme yoksa bildirimin adresi yeni pencerede; dış adres açılmaz', async () => {
    const sw = load([]);
    await sw.fire('notificationclick', click('/konsol?event=e1'));
    await sw.fire('notificationclick', click('https://evil.example/x'));
    await sw.fire('notificationclick', click());
    expect(sw.openWindow.mock.calls).toEqual([['/konsol?event=e1'], ['/'], ['/']]);
  });
  it('açık sekme adresi kendisi açar (sayfa yenilenmez)', async () => {
    const w = {
      focus: vi.fn(async () => undefined),
      navigate: vi.fn(async () => undefined),
      postMessage: vi.fn((_m: unknown, ports: MessagePort[]) => ports[0]!.postMessage('ok')),
    };
    const sw = load([w]);
    await sw.fire('notificationclick', click('/konsol?event=e1'));
    expect(w.postMessage).toHaveBeenCalledWith({ type: 'open', url: '/konsol?event=e1' }, expect.anything());
    expect(w.focus).toHaveBeenCalled();
    expect(w.navigate).not.toHaveBeenCalled();
  });
  it('sekme yanıt vermezse (eski sürüm) yönlendirilir', async () => {
    const w = {
      focus: vi.fn(async () => undefined),
      navigate: vi.fn(async () => undefined),
      postMessage: (_m: unknown, ports: MessagePort[]) => ports[0]!.close(),
    };
    await load([w]).fire('notificationclick', click('/supervisor'));
    expect(w.navigate).toHaveBeenCalledWith('/supervisor');
  });
});

describe('sekme tarafı', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('yalnız kendi adresini açar ve yanıt verir', () => {
    let handler: (e: unknown) => void = () => undefined;
    vi.stubGlobal('window', { location: { origin: ORIGIN } });
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: (_k: string, fn: typeof handler) => void (handler = fn),
        removeEventListener: () => undefined,
      },
    });
    const open = vi.fn();
    const ack = vi.fn();
    onNotificationOpen(open);
    const send = (data: unknown) => handler({ data, ports: [{ postMessage: ack }] });
    send({ type: 'open', url: '/konsol?event=e1' });
    send({ type: 'open', url: 'https://evil.example/' });
    send({ type: 'baska' });
    send(null);
    expect(open.mock.calls).toEqual([['/konsol?event=e1']]);
    expect(ack).toHaveBeenCalledTimes(1);
  });
});

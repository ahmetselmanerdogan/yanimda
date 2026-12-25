import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Banners } from '../components/Banners';
import { BreakDialog, SoundCheckDialog } from '../components/Dialogs';
import { ApiError, type OpsStatus } from './api';
import { action, t } from './i18n';
import { commandFor } from './keys';
import { bannersOf, OPS_EVERY_MS, watchOps } from './ops';

/** T-108 (operasyon-3, sistem-5, E1): kalıcı bantlar, servis durumu eşitlemesi, hoparlör testi ve mola nedeni. */
const ok: OpsStatus = { operatorsAvailable: 2, waitingP1: 0, cpaas: 'up', auth: 'ok' };
const kinds = (x: Parameters<typeof bannersOf>[0]) => bannersOf(x).map((b) => b.kind);

describe('kalıcı bantlar', () => {
  it('sorun yoksa ve eski API (durum yok) bant yok', () => {
    expect(kinds({ status: ok })).toEqual([]);
    expect(kinds({ status: null })).toEqual([]);
    expect(kinds({ status: { ...ok, cpaas: 'unknown' } })).toEqual([]);
  });
  it('operatör yok, telefon yok, kimlik sunucusu yok; konsolun kendi uzatması da sayılır', () => {
    expect(kinds({ status: { ...ok, operatorsAvailable: 0, cpaas: 'down', auth: 'grace' } })).toEqual([
      'no-operator',
      'cpaas',
      'auth',
    ]);
    expect(kinds({ status: null, authGrace: true })).toEqual(['auth']);
  });
  it('bekleyen acil olay yalnız elinde olay varken', () => {
    const status = { ...ok, waitingP1: 2 };
    expect(kinds({ status })).toEqual([]);
    expect(bannersOf({ status, holding: true })).toEqual([
      { kind: 'waiting', code: 'O-UI-WAITING-P1', tone: 'danger', n: 2 },
    ]);
  });
  it('iki teklif kaçıran operatör: müsait sayılmadığı ve çözümü yazar; Müsait seçince kalkar', () => {
    const items = bannersOf({ status: ok, notResponding: true });
    expect(items.map((b) => [b.kind, b.tone])).toEqual([['not-responding', 'danger']]);
    const html = renderToStaticMarkup(createElement(Banners, { items, onAction: () => undefined }));
    expect(html).toContain(t('O-UI-NOT-RESPONDING'));
    expect(html).toContain(`>${action('O-UI-NOT-RESPONDING')}<`);
    expect(kinds({ status: ok, notResponding: false })).toEqual([]);
  });
  it('ses askıda ya da hoparlör testi bekliyorsa; bantta kapatma düğmesi yok, yalnız çözüm düğmesi', () => {
    const items = bannersOf({ status: { ...ok, operatorsAvailable: 0 }, sound: 'suspended', soundPending: true });
    const html = renderToStaticMarkup(createElement(Banners, { items, onAction: () => undefined }));
    expect(html).toContain(t('O-UI-NO-OPERATOR'));
    expect(html).toContain(action('O-UI-SOUND-OFF'));
    expect(html).toContain(action('O-UI-SOUND-PENDING'));
    expect(html.match(/<button/g)).toHaveLength(2);
    // Sunucuda Müsait görünen operatöre "Müsait olamazsınız" denmez.
    expect(bannersOf({ status: ok, soundPending: true, available: true }).map((b) => b.code)).toEqual([
      'O-UI-SOUND-PENDING-AVAILABLE',
    ]);
    expect(kinds({ status: ok, sound: 'running' })).toEqual([]);
  });
});

describe('servis durumu eşitlemesi', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('5 sn aralıkla; geçici hatada son durum kalır, dördüncü hatada kalkar', async () => {
    let fail = false;
    const load = vi.fn(async () => {
      if (fail) throw new TypeError('fetch');
      return ok;
    });
    const seen: (OpsStatus | null)[] = [];
    const stop = watchOps(load, (s) => seen.push(s));
    await settle();
    expect(seen).toEqual([ok]);
    fail = true;
    await vi.advanceTimersByTimeAsync(3 * OPS_EVERY_MS);
    expect(seen).toEqual([ok]);
    await vi.advanceTimersByTimeAsync(OPS_EVERY_MS);
    expect(seen).toEqual([ok, null]);
    stop();
    const n = load.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(n);
  });

  it('eski API (uç yok): bant yok, 5 sn değil dakikada bir denenir; bozuk yanıt durum sayılmaz', async () => {
    const load = vi.fn(async (): Promise<OpsStatus> => {
      throw new ApiError(404, 'Cannot GET /v1/ops/status');
    });
    const seen: (OpsStatus | null)[] = [];
    const stop = watchOps(load, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([null]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
    const stop2 = watchOps(
      async () => ({}) as OpsStatus,
      (s) => seen.push(s),
    );
    await settle();
    expect(seen.at(-1)).toBeNull();
    stop2();
  });
});

describe('hoparlör testi ve mola', () => {
  it('ses çalmadan "duydum" denemez', () => {
    const html = renderToStaticMarkup(
      createElement(SoundCheckDialog, {
        play: async () => true,
        onConfirm: () => undefined,
        onLater: () => undefined,
      }),
    );
    expect(html).toContain(t('O-UI-SOUND-CHECK'));
    expect(html).toMatch(new RegExp(`disabled=""[^>]*>${action('O-UI-SOUND-CHECK')}`));
  });
  it('molada neden seçilmeden gönderilemez', () => {
    const html = renderToStaticMarkup(
      createElement(BreakDialog, { busy: false, onSubmit: () => undefined, onCancel: () => undefined }),
    );
    for (const r of ['MEAL', 'TRAINING', 'TECH']) expect(html).toContain(t(`O-UI-BREAK-REASON-${r}`));
    expect(html).toMatch(new RegExp(`disabled=""[^>]*>${t('O-UI-BREAK-START')}`));
  });
  it('küçük pencere açıkken kısayollar çalışmaz; Esc ve Ctrl+1 çalışır', () => {
    const k = (key: string, ctrlKey = false) => ({ key, ctrlKey, metaKey: false, altKey: false, editing: false });
    expect(commandFor(k('1'), 'dialog')).toBeNull();
    expect(commandFor(k('Enter'), 'dialog')).toBeNull();
    expect(commandFor(k('Escape'), 'dialog')).toEqual({ kind: 'escape' });
    expect(commandFor(k('1', true), 'dialog')).toEqual({ kind: 'escalate' });
  });
});

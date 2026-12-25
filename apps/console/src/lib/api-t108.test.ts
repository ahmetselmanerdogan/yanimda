import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, createApi, errorText, isUnsupported } from './api';
import { t } from './i18n';

/** T-108: yeni uçların yolu ve gövdesi (S4 sözleşmesi); eski sunucuda ekran bozulmaz. */
const calls: { method: string; path: string; body: unknown }[] = [];
const stub = (status: number, body?: unknown) =>
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, path: url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  });
const api = createApi(async () => 'tok', '/v1');

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

describe('T-108 uçları', () => {
  it('devret, kuyruğa bırak, geri ara: gövdesiz yanıt (204 / 202) hata değil', async () => {
    stub(204);
    await expect(api.handover('e1', null, 'vardiya bitti')).resolves.toBeUndefined();
    stub(202);
    await expect(api.callbackMissed('i1')).resolves.toBeUndefined();
    stub(204);
    await api.assignEvent('e1', 'op2');
    await api.setOncall(null);
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/events/e1/handover', body: { toOperatorId: null, note: 'vardiya bitti' } },
      { method: 'POST', path: '/v1/telephony/inbound/i1/callback', body: undefined },
      { method: 'POST', path: '/v1/supervisor/events/e1/assign', body: { operatorId: 'op2' } },
      { method: 'PUT', path: '/v1/supervisor/oncall', body: { phone: null } },
    ]);
  });

  it('numara göster, adımı geri aç, kişi ara (gövdede), elle olay, mola nedeni, aileye özet', async () => {
    stub(200, {});
    await api.revealNumber('e1', 3, 'CPAAS_DOWN');
    await api.reopenStep('e1', 3, 'saat dışı ama yakında');
    await api.searchPersons('ayş', 'i1');
    await api.searchPersons(null, 'i1');
    await api.manualEvent('p1', 'SOS', 'telefonda yardım istedi');
    await api.availableOperators();
    await api.setMyStatus('BREAK', 'MEAL');
    await api.setMyStatus('AVAILABLE');
    await api.close('e1', 'OK', undefined, undefined, undefined, { code: 'F-SUM-OK', note: 'iyi' });
    await api.close('e1', 'UNREACHABLE', undefined, undefined, undefined, undefined, 0); // T-113
    expect(calls.map((c) => [c.path, c.body])).toEqual([
      ['/v1/events/e1/chain/steps/3/reveal-number', { reason: 'CPAAS_DOWN' }],
      ['/v1/events/e1/chain/steps/3/reopen', { reason: 'saat dışı ama yakında' }],
      ['/v1/operator/persons/search', { q: 'ayş', inboundId: 'i1' }],
      ['/v1/operator/persons/search', { inboundId: 'i1' }],
      ['/v1/events/manual', { personId: 'p1', type: 'SOS', reason: 'telefonda yardım istedi' }],
      ['/v1/operators/available', undefined],
      ['/v1/operators/me/status', { status: 'BREAK', reason: 'MEAL' }],
      ['/v1/operators/me/status', { status: 'AVAILABLE' }],
      ['/v1/events/e1/close', { outcome: 'OK', familySummary: { code: 'F-SUM-OK', note: 'iyi' } }],
      ['/v1/events/e1/close', { outcome: 'UNREACHABLE', seenSources: 0 }],
    ]);
  });

  it.each(['O-ERR-OPEN-URGENT', 'O-ERR-LAST-OPERATOR'])(
    'durum değişikliği 409 %s: katalog metni, genel hata değil',
    async (code) => {
      stub(409, { code, detail: 'x' });
      expect(errorText(await api.setMyStatus('BREAK', 'MEAL').catch((x: unknown) => x))).toBe(t(code));
      expect(errorText(await api.setOperatorStatus('o1', 'OFFLINE').catch((x: unknown) => x))).toBe(t(code));
    },
  );
  it('"Adımı geri aç" süren aramada 409: ne yapılacağı yazılır', async () => {
    stub(409, { code: 'O-ERR-CALL-IN-PROGRESS', detail: 'x' });
    expect(errorText(await api.reopenStep('e1', 2, 'neden').catch((x: unknown) => x))).toBe(
      t('O-ERR-CALL-IN-PROGRESS'),
    );
  });

  it('eski sunucu (uç yok): İngilizce "Cannot GET" gösterilmez; katalog kodlu 404 "uç yok" sayılmaz', async () => {
    stub(404, { detail: 'Cannot GET /v1/ops/status' });
    const e = await api.opsStatus().catch((x: unknown) => x);
    expect(isUnsupported(e)).toBe(true);
    expect(errorText(e)).toBe(t('O-UI-UNSUPPORTED'));
    expect(isUnsupported(new ApiError(404, 'Olay yok', 'O-ERR-EVENT-NOT-FOUND'))).toBe(false);
    expect(isUnsupported(new TypeError('fetch'))).toBe(false);
  });
});

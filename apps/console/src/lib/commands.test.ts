import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DeviceSummary } from '@yanimda/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, createApi, type DeviceCommandType } from './api';
import { sendCommands } from './devices';
import { t } from './i18n';
import { TrainingSim } from './training';

/**
 * T-113: 202 yanıtının gövdesi okunur, "Tümünü çaldır" bir cihazda hata olsa da ötekilere gider. Eğitim arka ucu ve
 * konsol, openapi.yaml'daki yanıtla aynı biçimi kullanır (gerçek sunucununki apps/api/test/device-commands.spec.ts'te).
 */
const spec = readFileSync(join(__dirname, '../../../../packages/contracts/openapi.yaml'), 'utf8');
/** İşlemin 202 yanıtının metni; `operationId`den sonraki uca kadar. */
const accepted = (op: string) => {
  const from = spec.indexOf(`operationId: ${op}\n`);
  const body = spec.slice(from, spec.indexOf('\n  /', from));
  return /\n {8}'202':[^]*?(?=\n {8}'|$)/.exec(body)![0];
};
const listOf = (s: string, key: string) =>
  new RegExp(`${key}: \\[([^\\]]+)\\]`)
    .exec(s)![1]!
    .split(',')
    .map((x) => x.trim())
    .sort();

const dev = (id: string, nickname: string) => ({ id, nickname, category: 'WATCH' }) as DeviceSummary;
const reply = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });
const api = createApi(async () => 'tok', '/v1');
afterEach(() => vi.unstubAllGlobals());

describe('202 yanıtı', () => {
  it('gövde varsa okunur, boşsa undefined', async () => {
    const body = { type: 'RING', eventId: 'e1', sent: false, outcome: 'no-token' };
    vi.stubGlobal('fetch', async () => reply(202, body));
    expect(await api.deviceCommand('d1', 'RING', 'e1')).toEqual(body);
    vi.stubGlobal('fetch', async () => reply(202));
    expect(await api.callbackMissed('i1')).toBeUndefined();
    vi.stubGlobal('fetch', async () => reply(200));
    expect(await api.personCard('e1')).toBeNull(); // Nest null dönüşünü boş gövdeyle yazar
  });

  it('sözleşme: cihaz komutunun yanıtı eğitimde de openapi alanlarıyla; geri arama gövdesiz', async () => {
    const schema = accepted('deviceCommand');
    const sim = new TrainingSim();
    const e = sim.spawn('SOS');
    for (const type of ['RING', 'PROMPT', 'LOCATE', 'TEST'] satisfies DeviceCommandType[]) {
      const r = await sim.api.deviceCommand('training-watch', type, e);
      expect(Object.keys(r).sort()).toEqual(listOf(schema, 'required'));
      expect(listOf(schema, 'outcome:\\s+enum')).toContain(r.outcome);
    }
    expect(accepted('callbackInbound')).not.toContain('content');
  });
});

describe('cihaz komutu birden çok cihaza', () => {
  it('bir cihazdaki hata ötekileri durdurmaz; sonuç cihaz başına söylenir', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const id = url.split('/')[3]!;
      asked.push(id);
      if (id === 'b') throw new TypeError('Failed to fetch');
      if (id === 'c') return reply(404, { code: 'F-ERR-DEVICE-NOT-FOUND', detail: 'x' });
      return reply(202, { type: 'RING', eventId: 'e1', sent: id === 'a', outcome: id === 'a' ? 'sent' : 'no-token' });
    });
    const out = await sendCommands(
      api,
      [dev('a', 'Saat'), dev('b', 'Telefon'), dev('c', 'Kolye'), dev('d', 'Yüzük')],
      'RING',
      'e1',
    );
    expect(asked).toEqual(['a', 'b', 'c', 'd']);
    expect(out).toEqual([
      { id: 'a', ok: true, text: t('O-UI-DEV-SENT', { device: 'Saat' }) },
      { id: 'b', ok: false, text: t('O-UI-DEV-FAILED', { device: 'Telefon', detail: t('O-UI-NETWORK') }) },
      {
        id: 'c',
        ok: false,
        text: t('O-UI-DEV-FAILED', {
          device: 'Kolye',
          detail: new ApiError(404, 'x', 'F-ERR-DEVICE-NOT-FOUND').message,
        }),
      },
      { id: 'd', ok: false, text: t('O-UI-DEV-NOT-DELIVERED', { device: 'Yüzük' }) },
    ]);
  });
});

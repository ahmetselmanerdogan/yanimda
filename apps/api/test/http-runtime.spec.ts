import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * H55 (S-C-027): `tsx` altında çatının hata sınıfı uygulamanınkinden başka bir kopyadan gelir; `instanceof HttpException`
 * tutmaz. Bozuk JSON ve büyük gövde yine 400 / 413 döner (eskiden 500 A-ERR-INTERNAL; dev ve e2e sonucu yanıltıyordu).
 */
const API = join(__dirname, '..');
let proc: ChildProcess;
let base: string;
beforeAll(async () => {
  proc = spawn(join(API, 'node_modules/.bin/tsx'), [join(API, 'test/fixtures/problem-app.ts')], {
    cwd: API,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  base = await new Promise<string>((ok, no) => {
    let out = '';
    proc.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /PORT=(\d+)/.exec(out);
      if (m) ok(`http://127.0.0.1:${m[1]}`);
    });
    proc.once('exit', (c) => no(new Error(`tsx kapandı: ${c}`)));
  });
}, 60_000);
afterAll(() => {
  proc?.kill('SIGTERM');
});

const post = async (path: string, body: string) => {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return { status: r.status, code: ((await r.json()) as { code?: string }).code };
};

describe('tsx altında çatı hataları', () => {
  it('bozuk JSON → 400 A-ERR-BODY-NOT-JSON', async () => {
    expect(await post('/echo', '{"a":')).toEqual({ status: 400, code: 'A-ERR-BODY-NOT-JSON' });
  });
  it('büyük gövde → 413', async () => {
    expect((await post('/echo', JSON.stringify({ a: 'x'.repeat(150_000) }))).status).toBe(413);
  });
  it('olmayan yol → 404', async () => {
    expect((await post('/yok', '{}')).status).toBe(404);
  });
});

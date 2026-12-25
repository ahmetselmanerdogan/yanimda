import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { createDevice } from './device.mjs';

/** H43 (S-A-101): bağlantı reddinde ve okunamayan Retry-After'da bekleme NaN olup araçtan yoğun istek çıkmasın. */
const freePort = () =>
  new Promise((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

test('API kapalıyken yeniden denemeler geri çekilmeyle aralanır; API açılınca sinyal teslim edilir', async () => {
  const port = await freePort();
  const at = [];
  const dev = createDevice({
    api: `http://127.0.0.1:${port}`,
    person: 'pp_demo',
    device: 'sim-test',
    log: (m) => /yeniden\)/.test(m) && at.push([Date.now(), m]),
    minBackoffMs: 50,
    maxBackoffMs: 200,
  });
  const sent = dev.send('SOS');
  await new Promise((r) => setTimeout(r, 600));
  const n = at.length;
  assert.ok(n >= 2 && n <= 6, `600 ms içinde ${n} deneme (50, 100, 200, 200 … beklenir)`);
  assert.ok(at.every(([, m]) => !m.includes('NaN')));
  const s = createServer((q, r) => {
    r.writeHead(202, { 'content-type': 'application/json' });
    r.end(JSON.stringify({ accepted: 1, duplicates: 0, rejected: [] }));
  }).listen(port, '127.0.0.1');
  await sent;
  assert.equal(dev.stats.delivered, 1);
  s.closeAllConnections();
  s.close();
});

test('Retry-After okunamıyorsa kendi beklemesi kullanılır', async () => {
  let n = 0;
  const s = createServer((q, r) => {
    n++;
    r.writeHead(n < 3 ? 503 : 202, {
      'content-type': 'application/json',
      'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT',
    });
    r.end(JSON.stringify(n < 3 ? {} : { accepted: 1, duplicates: 0, rejected: [] }));
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  const t0 = Date.now();
  const dev = createDevice({
    api: `http://127.0.0.1:${s.address().port}`,
    person: 'pp_demo',
    device: 'sim-test',
    log: () => {},
    minBackoffMs: 50,
    maxBackoffMs: 200,
  });
  await dev.send('SOS');
  assert.ok(Date.now() - t0 >= 140, '50 + 100 ms beklenir');
  s.closeAllConnections();
  s.close();
});

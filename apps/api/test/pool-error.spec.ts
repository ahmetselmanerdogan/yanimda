import { createServer, type Server, type Socket } from 'node:net';

import { describe, expect, it, vi } from 'vitest';

import { isTransient } from '../src/common/problem.filter';
import { createDb, createPool } from '../src/db/client';

/** Boştaki Postgres bağlantısı koparsa süreç çökmemeli (failover / DB yeniden başlatma). */
describe('Postgres havuzu', () => {
  it("havuz 'error' olayı dinleniyor (dinleyici yoksa Node süreci kapanır)", async () => {
    const pool = createPool('postgres://kimse@127.0.0.1:1/yok');
    expect(pool.listenerCount('error')).toBeGreaterThan(0);
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    await pool.end();
  });

  /**
   * Kaos (Postgres 10 sn kapalı) CI'da iki kez: Postgres dönerken açılan bir bağlantı yanıt almadan asılı kaldı;
   * outbox işçisi o sorguyu sonsuza dek bekledi, SOS API yeniden başlayana kadar kuyruğa düşmedi. Zaman aşımları
   * olmadan tek asılı bağlantı acil akışını durdurur.
   */
  it('TCP kabul edip hiç yanıt vermeyen sunucu: bağlantı zaman aşımıyla hata (asılı kalmaz), geçici sayılır', async () => {
    const sockets: Socket[] = [];
    const server: Server = createServer((s) => void sockets.push(s)); // el sıkışmaya hiç yanıt yok
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const pool = createPool(`postgres://x@127.0.0.1:${port}/x`, { connectTimeoutMs: 300 });
    const t0 = Date.now();
    const err = await pool.query('SELECT 1').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(isTransient(err)).toBe(true); // API 503 + Retry-After döner, cihaz yeniden dener
    await pool.end();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('varsayılanlar: bağlantı 5 sn, sorgu 30 sn, TCP keepalive; ortamdan ayarlanır', async () => {
    const pool = createPool('postgres://kimse@127.0.0.1:1/yok');
    expect(pool.options).toMatchObject({
      connectionTimeoutMillis: 5_000,
      query_timeout: 30_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    await pool.end();
    const tuned = createPool('postgres://kimse@127.0.0.1:1/yok', {
      env: { DATABASE_CONNECT_TIMEOUT_MS: '2000', DATABASE_QUERY_TIMEOUT_MS: '10000' },
    });
    expect(tuned.options).toMatchObject({ connectionTimeoutMillis: 2_000, query_timeout: 10_000 });
    await tuned.end();
  });

  it('sorgu okuma zaman aşımında bağlantı kapatılır: havuza asılı bağlantı geri dönmez', async () => {
    const pool = createPool('postgres://kimse@127.0.0.1:1/yok');
    const destroy = vi.fn();
    const client = {
      on: vi.fn(),
      connection: { stream: { destroy } },
      query: () => Promise.reject(new Error('Query read timeout')),
    };
    pool.emit('connect', client);
    await expect(client.query()).rejects.toThrow('Query read timeout');
    await new Promise((r) => setImmediate(r));
    expect(destroy).toHaveBeenCalledTimes(1);

    const ok = {
      on: vi.fn(),
      connection: { stream: { destroy: vi.fn() } },
      query: () => Promise.reject(new Error('syntax')),
    };
    pool.emit('connect', ok);
    await expect(ok.query()).rejects.toThrow('syntax');
    expect(ok.connection.stream.destroy).not.toHaveBeenCalled(); // normal SQL hatası bağlantıyı kapatmaz
    await pool.end();
  });

  /**
   * Kaos (Postgres 10 sn kapalı) CI'da, #51: havuzdan alınmış bağlantının sorgusu zaman aşımına düştü, soket kapatıldı,
   * pg istemcisi 'error' yaydı. Havuz dinleyicisi yalnız boştaki istemcide olduğundan süreç çöktü (Unhandled 'error').
   */
  it('kullanımdaki bağlantı sorgu zaman aşımında kapanınca süreç çökmez; bağlantı havuza geri dönmez', async () => {
    const sockets: Socket[] = [];
    // Postgres el sıkışması: AuthenticationOk + ReadyForQuery(I); sonra sorgulara hiç yanıt yok.
    const ready = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);
    const server: Server = createServer((s) => {
      sockets.push(s);
      s.once('data', () => s.write(ready));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const pool = createPool(`postgres://x@127.0.0.1:${port}/x`, { connectTimeoutMs: 2_000, queryTimeoutMs: 200 });
    const client = await pool.connect();
    const ended = new Promise<void>((r) => client.once('end', () => r()));
    await expect(client.query('SELECT 1')).rejects.toThrow('Query read timeout');
    await ended; // soket kapatıldı; dinleyici yoksa bu noktada 'error' yakalanmamış istisna olurdu
    client.release();
    expect(pool.totalCount).toBe(0); // ölü bağlantı havuzdan atıldı
    await pool.end();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('zaman aşımı hataları geçici (503)', () => {
    expect(isTransient(new Error('Query read timeout'))).toBe(true);
    expect(isTransient(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(isTransient(new Error('Connection terminated due to connection timeout'))).toBe(true);
    // pg'nin kod taşımayan iki iletisi: istemci kopmuş ya da kapanmış bağlantıya sorgu gönderdi.
    expect(isTransient(new Error('Client has encountered a connection error and is not queryable'))).toBe(true);
    expect(isTransient(new Error('Client was closed and is not queryable'))).toBe(true);
  });

  /**
   * Senaryo matrisi (veritabanı kesintisi), 2026-12-25: bağlantı tam BEGIN sırasında koptu; drizzle BEGIN'i try/finally
   * dışında çağırdığı için bağlantıyı havuza geri vermedi. Havuz (1 bağlantı) veritabanı döndükten sonra da dolu
   * kaldı, API yeniden başlatılana kadar hiçbir SOS işlenmedi.
   */
  it('bağlantı BEGIN sırasında koparsa havuzdaki yeri geri gelir; sonraki işlem çalışır', async () => {
    let drop = true;
    const msg = (type: string, body: Buffer) => {
      const head = Buffer.alloc(5);
      head.write(type);
      head.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([head, body]);
    };
    const ready = msg('Z', Buffer.from('I'));
    const server = createServer((s) => {
      let started = false;
      s.on('error', () => undefined);
      s.on('data', () => {
        if (!started) {
          started = true;
          s.write(Buffer.concat([msg('R', Buffer.alloc(4)), ready]));
        } else if (drop) s.destroy();
        else s.write(Buffer.concat([msg('C', Buffer.from('OK\0')), ready]));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    const pool = createPool(`postgres://x@127.0.0.1:${port}/x`, {
      connectTimeoutMs: 500,
      env: { DATABASE_POOL_MAX: '1' },
    });
    const db = createDb(pool);
    for (let i = 0; i < 3; i++) await expect(db.transaction(async () => 'olmaz')).rejects.toThrow();
    drop = false;
    expect(await db.transaction(async () => 'oldu')).toBe('oldu');
    expect({ all: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }).toEqual({
      all: 1,
      idle: 1,
      waiting: 0,
    });
    // Gövdede hata: geri alınır, bağlantı havuza döner.
    await expect(db.transaction(() => Promise.reject(new Error('iş hatası')))).rejects.toThrow('iş hatası');
    expect(pool.idleCount).toBe(1);
    await pool.end();
    await new Promise<void>((r) => server.close(() => r()));
  });
});

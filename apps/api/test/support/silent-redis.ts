import { type AddressInfo, createServer, type Socket } from 'node:net';

/**
 * "Bağlı ama sessiz" Redis: TCP bağlantısını kabul eder, el sıkışmaya (INFO ve bağlantı komutları) cevap verir; `mute`
 * sonrası hiçbir şeye cevap vermez. `handshakeOnly`: her yeni bağlantıda el sıkışır, veri komutlarında susar (önünde
 * vekil olan bozuk Redis) — istemci her yeniden bağlanışta kendini "hazır" sanır.
 */
export async function silentRedis(opts: { handshakeOnly?: boolean } = {}) {
  let muted = false;
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  const srv = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
    s.on('data', (d) => {
      const names = [...d.toString().matchAll(/\*\d+\r\n\$\d+\r\n([a-zA-Z]+)\r\n/g)].map((m) => m[1]!.toLowerCase());
      commands.push(...names);
      if (muted) return;
      for (const n of names) {
        const info = 'redis_version:7.0.0\r\nloading:0\r\n';
        if (n === 'info') s.write(`$${info.length}\r\n${info}\r\n`);
        else if (!opts.handshakeOnly || ['client', 'select', 'hello'].includes(n)) s.write('+OK\r\n');
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `redis://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    commands,
    mute: () => (muted = true),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => srv.close(r));
    },
  };
}
export type SilentRedis = Awaited<ReturnType<typeof silentRedis>>;

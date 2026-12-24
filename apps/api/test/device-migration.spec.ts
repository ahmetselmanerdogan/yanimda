import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { down, migrate } from '../src/db/migrate';
import { ProtectionService } from '../src/modules/event/protection.service';
import { createHarness, type Harness } from './support/harness';

/** T-103 · 0041: geri alınıp yeniden kurulabilir; hiç sinyal göndermemiş kayıtlı cihazı olan kişiye kapsama satırı. */
const P = (n: number) => `01960000-0000-7000-8000-0000000410${n}0`;
const D = (n: number) => `01960000-0000-7000-8000-0000000410d${n}`;
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

describe('0041 device_health', () => {
  it('kapsama satırı geriye doldurulur; satırı olan, kaydolmamış ve kaldırılmış cihaz dokunulmaz', async () => {
    const [{ n }] = await h.rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.schema_migrations WHERE name >= '0041'",
    );
    await down(h.exec, n);
    expect(
      await h.rows(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'device' AND column_name = 'health'`),
    ).toEqual([]);
    for (const n of [1, 2, 3, 4])
      await h.pg.query(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'x')`, [P(n)]);
    const dev = (n: number, person: number, kind: string, enrolled: boolean, revoked = false) =>
      h.pg.query(
        `INSERT INTO device.device (id, protected_person_id, kind, enrolled_at, revoked_at) VALUES ($1, $2, $3, $4, $5)`,
        [D(n), P(person), kind, enrolled ? '2026-10-01T00:00:00Z' : null, revoked ? '2026-10-02T00:00:00Z' : null],
      );
    await dev(1, 1, 'WEAROS_WATCH', true);
    await dev(2, 1, 'ANDROID_PHONE', true);
    await dev(3, 2, 'WEAROS_WATCH', true); // satırı var
    await dev(4, 3, 'WEAROS_WATCH', false); // tohum / simülatör
    await dev(5, 4, 'WEAROS_WATCH', true, true); // kaldırılmış
    await h.pg.query(
      `INSERT INTO event.coverage_state (protected_person_id, level, raw_level, since, reasons, capabilities, devices)
       VALUES ($1, 'FULL', 'FULL', now(), '{}', '{}'::jsonb, '{}'::jsonb)`,
      [P(2)],
    );

    await migrate(h.exec);

    const rows = await h.rows<{ id: string; level: string; devices: Record<string, unknown> }>(
      'SELECT protected_person_id AS id, level, devices FROM event.coverage_state ORDER BY 1',
    );
    expect(rows.map((r) => [r.id, r.level, Object.keys(r.devices).sort()])).toEqual([
      [P(1), 'NONE', [D(1), D(2)]],
      [P(2), 'FULL', []],
    ]);
    // Geriye doldurulan satır motorun okuduğu biçimde: tarama "kapsama yok" zamanlayıcısını başlatır.
    const protection = new ProtectionService(h.db, h.outbox);
    // Yarın 12:00 (İstanbul): koşu saatinden bağımsız, gece penceresi dışında.
    const now = new Date(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T09:00:00Z`);
    await protection.sweep(now);
    const kinds: string[] = [];
    for (let m = 5; m <= 240; m += 5)
      for (const u of await protection.sweep(new Date(now.getTime() + m * 60_000)))
        if (u.protectedPersonId === P(1)) kinds.push(...u.events.map((e) => e.kind));
    const [row] = await h.rows<{ none_since: Date | null }>(
      'SELECT none_since FROM event.coverage_state WHERE protected_person_id = $1',
      [P(1)],
    );
    expect(row!.none_since).not.toBeNull();
    expect(kinds).toContain('gap-event');
    // Yeni kişide konum paylaşımı kapalı, yaşlının kararı boş.
    await h.pg.query(`INSERT INTO profile.protected_person (id, display_name) VALUES ($1, 'y')`, [P(5)]);
    expect(
      await h.rows('SELECT location_sharing, elder_location_optout FROM profile.protected_person WHERE id = $1', [
        P(5),
      ]),
    ).toEqual([{ location_sharing: false, elder_location_optout: false }]);
    expect(await h.rows('SELECT location_sharing FROM profile.protected_person WHERE id = $1', [P(1)])).toEqual([
      { location_sharing: true },
    ]); // mevcut kişinin ayarı değişmez
  });
});

import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';

import {
  coverageOf,
  DEFAULT_HEARTBEAT,
  DEFAULT_LADDER,
  heartbeatOf,
  heartbeatProblem,
  loadRulePack,
  type RulePack,
} from '../src/modules/event/rules.loader';
import { RULES_DIR, RulesService } from '../src/modules/rules/rules.service';
import { createHarness, type Harness } from './support/harness';

/**
 * T-103 canlılık sözleşmesi (cihaz-1): sağlıklı saat hiçbir zaman çevrimdışı sayılmaz. Saat canlılığı 30 dk
 * bekletirken sunucu 15 dk'da çevrimdışı sayıyordu ve P1 merdiveni çalışan saati atlıyordu.
 */
const withBeat = (A: number, everySec: number, maxHoldSec: number): RulePack => ({
  ...loadRulePack(),
  coverage: { onlineMin: { A, B: 30 }, heartbeat: { everySec, maxHoldSec } },
});

describe('canlılık sözleşmesi', () => {
  it("A sınıfı cihaz en geç 10 dk'da bir sinyal gönderir ve çevrimdışı eşiğine en az 5 dk pay kalır", () => {
    const pack = loadRulePack();
    const { everySec, maxHoldSec } = heartbeatOf(pack);
    expect(everySec + maxHoldSec).toBeLessThanOrEqual(600);
    expect(coverageOf(pack).onlineMin.A * 60 - (everySec + maxHoldSec)).toBeGreaterThanOrEqual(300);
    expect(heartbeatProblem(pack)).toBeNull();
  });

  it('paket alanı vermezse varsayılan; varsayılanlar tr.yaml ile aynı', () => {
    const pack = loadRulePack();
    expect(heartbeatOf(pack)).toEqual(DEFAULT_HEARTBEAT);
    expect(heartbeatOf({ ...pack, coverage: { onlineMin: { A: 15, B: 30 } } })).toEqual(DEFAULT_HEARTBEAT);
    expect(pack.ladder?.deviceFallbackCallSec).toBe(DEFAULT_LADDER.deviceFallbackCallSec);
  });

  it.each([
    [15, 300, 300, null],
    [15, 300, 301, { sum: 601, max: 600 }],
    [15, 300, 1800, { sum: 2100, max: 600 }], // eski saat: 30 dk bekletme
    [10, 300, 300, { sum: 600, max: 300 }],
  ])('onlineMin.A=%i, everySec=%i, maxHoldSec=%i → %j', (A, e, m, want) => {
    expect(heartbeatProblem(withBeat(A, e, m))).toEqual(want);
  });
});

describe('uymayan paket yüklenmez', () => {
  let h: Harness;
  let dir: string;
  beforeAll(async () => {
    h = await createHarness();
    await h.pg.exec('TRUNCATE chain.procedure_template');
    dir = mkdtempSync(join(tmpdir(), 'rules-beat-'));
    copyFileSync(join(RULES_DIR, 'tr.yaml'), join(dir, 'tr.yaml'));
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await h.close();
  });

  it('RulesService reddeder (400, katalog kodu), geçerli paket değişmez', async () => {
    const rules = new RulesService(h.db, { dir });
    await rules.init();
    const before = rules.current().version;
    const doc = YAML.parse(readFileSync(join(dir, 'tr.yaml'), 'utf8')) as RulePack;
    doc.version = before + 1;
    doc.coverage!.heartbeat = { everySec: 300, maxHoldSec: 1800 };
    writeFileSync(join(dir, 'tr.yaml'), YAML.stringify(doc));
    await expect(rules.reload()).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: 'O-ERR-RULES-HEARTBEAT' }),
    });
    expect(rules.current().version).toBe(before);
    expect(heartbeatOf(rules.current())).toEqual(DEFAULT_HEARTBEAT);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';

import { InMemoryTimers } from '../src/common/timers/memory-timers';
import { CoverageAccess, type CoverageActor, DeviceManageController } from '../src/modules/device/coverage.controller';
import { defaultRegistry, DeviceService } from '../src/modules/device/device.service';
import { RecordingPush } from '../src/modules/device/push.port';
import { ProtectionService } from '../src/modules/event/protection.service';
import { SupervisorService } from '../src/modules/metrics/supervisor.service';
import { InboundService } from '../src/modules/telephony/inbound.service';
import { createHarness, type Harness, sig } from './support/harness';

/**
 * T-113: gerçek yanıt openapi.yaml'daki şemaya uyar ve şemada olmayan alan taşımaz. İstemcinin yanıtın gövdesine
 * dayandığı uçlar: cihaz komutu (202), operatörün kendi durumu, cihazın koruma durumu.
 */
const doc = YAML.parse(readFileSync(join(__dirname, '../../../packages/contracts/openapi.yaml'), 'utf8')) as {
  paths: Record<
    string,
    Record<string, { responses: Record<string, { content?: Record<string, { schema: object }> }> }>
  >;
};
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(doc, 'openapi');
const esc = (s: string) => encodeURIComponent(s.replace(/~/g, '~0').replace(/\//g, '~1'));
const errorsOf = (method: string, path: string, status: number, body: unknown) => {
  expect(
    doc.paths[path]?.[method]?.responses[status]?.content?.['application/json'],
    `${method} ${path}`,
  ).toBeDefined();
  const $ref = `openapi#/paths/${esc(path)}/${method}/responses/${status}/content/${esc('application/json')}/schema`;
  const ok = ajv.compile({ $ref, unevaluatedProperties: false });
  ok(JSON.parse(JSON.stringify(body)));
  return (ok.errors ?? []).map((e) => `${e.instancePath} ${e.message} ${JSON.stringify(e.params)}`);
};

const PERSON = '00000000-0000-0000-0000-0000000000d1';
const PHONE = '00000000-0000-0000-0000-00000000d0f1';
let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await h.pg.exec(`
    INSERT INTO profile.protected_person (id, display_name) VALUES ('${PERSON}', 'A');
    INSERT INTO device.device (id, protected_person_id, kind, enrolled_at)
      VALUES ('${PHONE}', '${PERSON}', 'ANDROID_PHONE', now());`);
});
afterAll(async () => {
  await h.close();
});

describe('gerçek yanıt sözleşmeye uyar', () => {
  it('denetim boş geçmez: eksik ve fazla alan bulunur', () => {
    const bad = { subject: 'op-1', status: 'BREAK', statusAt: new Date().toISOString(), fazla: 1 };
    expect(errorsOf('put', '/operators/me/status', 200, bad)).toHaveLength(2);
    expect(errorsOf('get', '/devices/{id}/status', 200, { state: 'NIGHT' }).length).toBeGreaterThan(0);
  });

  it('PUT /operators/me/status: müsait ve mola', async () => {
    const sup = new SupervisorService(h.db);
    const inbound = Object.assign(Object.create(InboundService.prototype) as InboundService, { db: h.db });
    for (const sub of ['op-1', 'op-2']) await sup.seen(sub, sub, 'OPERATOR', new Date());
    await sup.setStatus('op-2', 'AVAILABLE', 'op-2');
    for (const body of [await sup.setStatus('op-1', 'AVAILABLE', 'op-1'), await inbound.takeBreak('op-1', 'MEAL')])
      expect(errorsOf('put', '/operators/me/status', 200, body)).toEqual([]);
  });

  it('GET /devices/{id}/status ve POST /devices/{id}/commands: açık olay varken', async () => {
    const protection = new ProtectionService(h.db, h.outbox);
    const events = h.events(new InMemoryTimers());
    const registry = defaultRegistry(new RecordingPush());
    const access = new CoverageAccess(h.db, protection);
    const devices = new DeviceManageController(
      h.db,
      undefined as never,
      protection,
      access,
      new DeviceService(h.db, registry),
    );
    await h.signals.accept([sig('SOS', { protectedPersonId: PERSON, deviceId: PHONE })]);
    await h.worker().drain();
    const [open] = await events.all();
    const status = await protection.status(PERSON);
    expect(status.openEvent).toMatchObject({ id: open!.id });
    expect(errorsOf('get', '/devices/{id}/status', 200, status)).toEqual([]);
    const actor: CoverageActor = { kind: 'OPS', sub: 'op-1', supervisor: false };
    const sent = await devices.command(PHONE, { type: 'RING', eventId: open!.id }, {
      headers: {},
      coverageActor: actor,
    } as never);
    expect(errorsOf('post', '/devices/{id}/commands', 202, sent)).toEqual([]);
  });
});

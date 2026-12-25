import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { EnrollmentService } from '../src/modules/device/enrollment.service';
import { NotifyService } from '../src/modules/notify/notify.service';
import { chainContacts, contactForStep } from '../src/modules/profile/contacts';
import { FakeProvider } from '../src/modules/telephony/fake-cpaas';
import { InboundService } from '../src/modules/telephony/inbound.service';
import { MemoryRecordingStore } from '../src/modules/telephony/recording-store';
import { TelephonyService } from '../src/modules/telephony/telephony.service';
import { createHarness, type Harness } from './support/harness';

/**
 * T-107: "Beni çıkar" diyen kişi (profile.contact.active = false) hiçbir yolda seçilmez: zincir, anahtar sahibi,
 * konferans, telefonun aile kısayolu, bildirim, gelen aramada tanıma. Satır burada bilerek öncelik 1 ve has_key ile
 * bırakılır: süzgeç önceliğin 101 olmasına ya da has_key'in temizlenmesine dayanmaz.
 */
const PERSON = '0190b000-0000-7000-8000-0000000000aa';
const GONE = '+905550000021';
const LEFT = '+905550000022';
const ENV = { CPAAS_WEBHOOK_BASE: 'https://api.test', CPAAS_AGENT_NUMBER: '+902120000000', COUNTRY_CODE: 'TR' };
const G = '0190b000-0000-7000-8000-0000000000c1';
const L = '0190b000-0000-7000-8000-0000000000c2';

let h: Harness;
let fake: FakeProvider;
let tel: TelephonyService;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  fake = new FakeProvider({ stepMs: 1, transport: async () => undefined });
  tel = new TelephonyService(h.db, h.outbox, fake, new MemoryRecordingStore(), ENV);
  await h.pg.exec(`
    INSERT INTO profile.protected_person (id, display_name) VALUES ('${PERSON}', 'Fatma Kaya');
    INSERT INTO profile.contact (id, protected_person_id, role, priority, display_name, phone_e164, has_key, arrival_min, active, relation)
      VALUES ('${G}', '${PERSON}', 'CONTACT', 1, 'Çıkan', '${GONE}', true, 5, false, 'Kızı'),
             ('${L}', '${PERSON}', 'CONTACT', 2, 'Kalan', '${LEFT}', true, 30, true, 'Oğlu');`);
});
afterAll(() => h.close());

describe('listeden çıkan kişi seçilmez', () => {
  it('zincir ve anahtar sahibi', async () => {
    const rows = await chainContacts(h.db, PERSON);
    const at = { now: new Date(), timeZone: 'Europe/Istanbul' };
    expect(rows.map((r) => [r.id, r.relation])).toEqual([[L, 'Oğlu']]);
    expect(contactForStep(rows, { target: 'KEY_HOLDER' }, at)?.id).toBe(L);
    expect(contactForStep(rows, { target: 'CONTACT', contactIndex: 1 }, at)).toBeNull();
  });

  it('telefonun aile kısayolu kalan yakındır', async () => {
    const { EnrollmentService: Svc } = await import('../src/modules/device/enrollment.service');
    const first = (Svc.prototype as unknown as { firstContact(id: string): Promise<unknown> }).firstContact;
    expect(await first.call({ db: h.db } as unknown as EnrollmentService, PERSON)).toEqual({
      displayName: 'Kalan',
      phone: LEFT,
    });
  });

  it('gelen aramada numarası yakın sayılmaz', async () => {
    const inbound = new InboundService(h.db, h.outbox, tel, fake, null, ENV);
    const ring = async (from: string, sid: string) => {
      await inbound.webhook('call', undefined, { CallSid: sid, From: from, To: '+908500000000' });
      const [r] = await h.rows(
        'SELECT protected_person_id, caller_role FROM telephony.inbound_call WHERE provider_call_id = $1',
        [sid],
      );
      return r;
    };
    expect(await ring(GONE, 'CA1')).toEqual({ protected_person_id: null, caller_role: null });
    expect(await ring(LEFT, 'CA2')).toEqual({ protected_person_id: PERSON, caller_role: 'KEY_HOLDER' });
  });

  it('bildirim sıradayken çıkan kişiye SMS gitmez', async () => {
    const notify = new NotifyService(h.db, { send: async () => undefined } as never, null as never, fake, {
      NOTIFY_SWEEP_MS: '0',
    });
    const send = (id: string) =>
      (notify as unknown as { sendPhone(r: unknown, text: string): Promise<{ kind: string }> }).sendPhone(
        { id: G, recipientKind: 'CONTACT', recipientId: id, channel: 'SMS', code: 'F-EVT-SOS', dedupeKey: 'k' },
        'metin',
      );
    expect(await send(G)).toMatchObject({ kind: 'failed', error: 'no-contact' });
    expect(await send(L)).toMatchObject({ kind: 'sent' });
  });
});

describe('yönetici rehber yazımı (telephony.setContacts)', () => {
  it('çıkan kişiyi geri eklemez; ilişkiyi, kimliği ve SMS durumunu korur', async () => {
    await h.pg.exec(`UPDATE profile.contact SET notice_sent_at = now() WHERE id = '${L}'`);
    await tel.setContacts(PERSON, [
      { role: 'CONTACT', displayName: 'Çıkan', phone: GONE },
      { role: 'CONTACT', displayName: 'Kalan', phone: LEFT },
    ]);
    const rows = await h.rows(
      `SELECT id, active, relation, priority, notice_sent_at IS NOT NULL AS told FROM profile.contact ORDER BY active DESC`,
    );
    expect(rows).toEqual([
      { id: L, active: true, relation: 'Oğlu', priority: 1, told: true },
      { id: G, active: false, relation: 'Kızı', priority: 101, told: false },
    ]);
  });

  it('çıkan kişinin numarası yaşlının kendi hattıysa (ortak ev telefonu) ELDER kaydı yazılır', async () => {
    await tel.setContacts(PERSON, [
      { role: 'ELDER', phone: GONE },
      { role: 'CONTACT', displayName: 'Kalan', phone: LEFT },
    ]);
    const rows = await chainContacts(h.db, PERSON);
    expect(rows.map((r) => `${r.role} ${r.phoneE164}`).sort()).toEqual([`CONTACT ${LEFT}`, `ELDER ${GONE}`]);
  });
});

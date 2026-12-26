import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { OperatorCard, SupervisorAlertView } from '../lib/api';
import { t } from '../lib/i18n';
import { alarmPerson, AlertList, alertText, OncallTile, openAlerts } from './Alerts';

/** T-108 amir uyarıları: süregelen uyarıda "Gördüm" yok, düzelen kalkar, olay açılır / üstlenilir / atanır. */
const alert = (id: string, x: Partial<SupervisorAlertView> = {}): SupervisorAlertView => ({
  id,
  code: 'O-P1-UNCLAIMED',
  eventId: 'e1',
  eventType: 'SOS',
  operatorId: null,
  at: '2026-12-01T10:00:00Z',
  ackedAt: null,
  ackedBy: null,
  ...x,
});
const op = (subject: string, x: Partial<OperatorCard> = {}): OperatorCard => ({
  subject,
  name: `Ad ${subject}`,
  status: 'AVAILABLE',
  online: true,
  lastSeenAt: null,
  open: [],
  claims24h: 0,
  avgClaimSec: null,
  closed24h: 0,
  ...x,
});
const noop = () => undefined;
const list = (alerts: SupervisorAlertView[], operators: OperatorCard[] = []) =>
  renderToStaticMarkup(
    createElement(AlertList, {
      alerts,
      operators,
      busy: false,
      onAck: noop,
      onOpen: noop,
      onClaim: noop,
      onAssign: noop,
      onManual: noop,
      onMissed: noop,
    }),
  );

describe('uyarı metni', () => {
  it('katalogda varsa metin; yoksa kod kaybolmaz; bilinmeyen olay türü ekranı bozmaz', () => {
    expect(alertText({ code: 'O-P1-UNCLAIMED', eventType: 'SOS' })).toBe(
      t('O-P1-UNCLAIMED', { type: t('O-TYPE-SOS') }),
    );
    expect(alertText({ code: 'O-HENUZ-YOK', eventType: 'SOS' })).toBe('Uyarı: O-HENUZ-YOK');
    expect(alertText({ code: 'O-P1-UNCLAIMED', eventType: 'YENI' })).not.toContain('O-TYPE');
  });
});

describe('uyarı listesi', () => {
  it('düzelen kalkar, süregelen üstte; eski API satırı (alanlar yok) "Gördüm" ile', () => {
    const items = [alert('a'), alert('b', { persistent: true }), alert('c', { resolvedAt: '2026-12-01T10:01:00Z' })];
    expect(openAlerts(items).map((x) => x.id)).toEqual(['b', 'a']);
    const html = list(items);
    expect(html.match(new RegExp(t('O-UI-ALERT-ACK'), 'g'))).toHaveLength(1);
    expect(html).toContain(t('O-UI-ALERT-PERSISTENT'));
  });
  it('olaya bağlı değilse (servis, ortak) yalnız metin; olay düğmeleri yok', () => {
    for (const eventId of [null, 'partner:acme']) {
      const html = list([alert('a', { eventId, persistent: true })], [op('o1')]);
      expect(html).not.toContain('<button');
    }
  });
  it('olayı açılamamış alarm: kişi ve "Olay aç ve ara"; olay düğmeleri yok', () => {
    const a = alert('a', {
      code: 'O-ALARM-NO-EVENT',
      eventId: null,
      eventType: 'FALL',
      protectedPersonId: 'p1',
      personName: 'Deneme Kişisi',
    });
    expect(alarmPerson(a)).toEqual({ personId: 'p1', type: 'FALL' });
    expect(alarmPerson({ ...a, eventId: 'signal:k1', eventType: 'SOS' })).toEqual({ personId: 'p1', type: 'SOS' });
    expect(alarmPerson({ ...a, eventId: 'e1' })).toBeNull(); // olayı var: olaydan gidilir
    expect(alarmPerson({ ...a, protectedPersonId: null })).toBeNull(); // eski API
    const html = list([a]);
    expect(html).toContain(t('O-ALARM-NO-EVENT'));
    expect(html).toContain(t('O-UI-ALERT-PERSON', { name: 'Deneme Kişisi' }));
    expect(html).not.toContain(t('O-UI-ALERT-PERSON-HIDDEN'));
    expect(list([{ ...a, personName: null }])).toContain(t('O-UI-ALERT-PERSON-HIDDEN'));
    expect(html).toContain(t('O-UI-ALERT-MANUAL'));
    expect(html).not.toContain(`>${t('O-UI-ALERT-OPEN')}<`);
    expect(html).not.toContain('p1'); // kişi kimliği sayfaya yazılmaz
  });
  it('bağlanamadan kapanan belirsiz arama: olay değil, cevapsız aramalar açılır', () => {
    for (const eventId of [null, 'inbound:i1']) {
      const html = list([alert('a', { code: 'O-INBOUND-AMBIGUOUS-LOST', eventId, eventType: 'SYSTEM' })]);
      expect(html).toContain(`>${t('O-UI-MISSED-TITLE')}<`);
      expect(html).not.toContain(`>${t('O-UI-ALERT-OPEN')}<`);
      expect(html).not.toContain(t('O-UI-ALERT-MANUAL'));
    }
  });
  it('renk: müdahale isteyen kırmızı, bakılacak sarı, süregelen hep kırmızı', () => {
    const cls = (x: Partial<SupervisorAlertView>) => /class="alert-item (\w+)"/.exec(list([alert('a', x)]))![1];
    expect(cls({ code: 'O-112-DEADLINE' })).toBe('danger');
    expect(cls({ code: 'O-ENROLL-LIMIT', eventType: 'SYSTEM' })).toBe('warn');
    expect(cls({ code: 'O-OEM-LATENCY', persistent: true })).toBe('danger');
  });
  it('T-113 ödeme uyarısı: bakılacak kayıt yazar, olay düğmesi yok, "Gördüm" ile kapanır; alan yoksa yazmaz', () => {
    const pay = { code: 'O-PAYMENT-REVIEW', eventId: null, eventType: 'SYSTEM' };
    const html = list([alert('a', { ...pay, paymentRef: 'subscription:s1' })]);
    expect(html).toContain('Kayıt: subscription:s1');
    expect(html).toContain(`>${t('O-UI-ALERT-ACK')}<`);
    expect(html).not.toContain(`>${t('O-UI-ALERT-OPEN')}<`);
    expect(list([alert('a', pay)])).not.toContain('Kayıt:');
  });
  it('T-113 yeni kodlar: metni katalogda; sahipsiz P2, ulaşılamayan ve iptal edilen 112 kırmızı', () => {
    for (const code of ['O-P2-UNCLAIMED', 'O-112-UNREACHED', 'O-DISPATCH-CANCELED']) {
      const html = list([alert('a', { code, eventType: 'FALL' })]);
      expect(html, code).toContain('alert-item danger');
      expect(html, code).toContain(`(${t('O-TYPE-FALL')})`);
    }
    expect(list([alert('a', { code: 'O-PAYMENT-REVIEW', eventId: null })])).toContain('alert-item warn');
  });
  it('atama yalnız müsait ve çevrimiçi operatöre', () => {
    const html = list(
      [alert('a')],
      [op('o1'), op('o2', { status: 'BREAK' }), op('o3', { online: false }), op('o4', { name: null })],
    );
    expect([...html.matchAll(/<option value="(o\d)"/g)].map((m) => m[1])).toEqual(['o1', 'o4']);
    expect(list([alert('a')], [op('o2', { status: 'BREAK' })])).toContain(t('O-UI-ALERT-ASSIGN-NONE'));
    const silent = list([alert('a')], [op('o1', { notResponding: true }), op('o2')]);
    expect(silent).toContain(`>Ad o1 · ${t('O-UI-SUP-NOT-RESPONDING')}<`);
    expect(silent).toContain('>Ad o2<');
  });
});

describe('nöbetçi numarası', () => {
  const tile = (oncall?: { phones: number }) =>
    renderToStaticMarkup(createElement(OncallTile, { oncall, busy: false, onSave: async () => true }));
  it('eski API’de yok; numara yokken uyarır, varken silinebilir', () => {
    expect(tile()).toBe('');
    expect(tile({ phones: 0 })).toContain(t('O-UI-ONCALL-UNSET'));
    expect(tile({ phones: 0 })).not.toContain(t('O-UI-ONCALL-CLEAR'));
    expect(tile({ phones: 1 })).toContain(t('O-UI-ONCALL-CLEAR'));
  });
});

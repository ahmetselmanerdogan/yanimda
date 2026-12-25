import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { OperatorCard, SupervisorAlertView } from '../lib/api';
import { t } from '../lib/i18n';
import { AlertList, alertText, OncallTile, openAlerts } from './Alerts';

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
  it('atama yalnız müsait ve çevrimiçi operatöre', () => {
    const html = list(
      [alert('a')],
      [op('o1'), op('o2', { status: 'BREAK' }), op('o3', { online: false }), op('o4', { name: null })],
    );
    expect([...html.matchAll(/<option value="(o\d)"/g)].map((m) => m[1])).toEqual(['o1', 'o4']);
    expect(list([alert('a')], [op('o2', { status: 'BREAK' })])).toContain(t('O-UI-ALERT-ASSIGN-NONE'));
  });
});

describe('nöbetçi numarası', () => {
  const tile = (oncall?: { phones: number }) =>
    renderToStaticMarkup(createElement(OncallTile, { oncall, busy: false, onSave: noop }));
  it('eski API’de yok; numara yokken uyarır, varken silinebilir', () => {
    expect(tile()).toBe('');
    expect(tile({ phones: 0 })).toContain(t('O-UI-ONCALL-UNSET'));
    expect(tile({ phones: 0 })).not.toContain(t('O-UI-ONCALL-CLEAR'));
    expect(tile({ phones: 1 })).toContain(t('O-UI-ONCALL-CLEAR'));
  });
});

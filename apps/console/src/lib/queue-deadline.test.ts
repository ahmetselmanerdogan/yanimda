import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { QueueList } from '../components/Queue';
import type { QueueItem } from './api';
import { t } from './i18n';
import {
  arrivalText,
  byUrgency,
  canTakeOver,
  deadlineLeftSec,
  order,
  overdueMine,
  queueReducer,
  releasesTo,
  waitingAlarms,
} from './queue';
import { delayedMin } from './sla';

/** T-108 (operasyon-1): kuyrukta 112 son sınırı, sınır geçince en üst + ses, geç gelen alarm etiketi. */
const now = Date.parse('2026-12-01T10:05:00Z');
const item = (id: string, x: Partial<QueueItem> = {}): QueueItem => ({
  eventId: id,
  type: 'SOS',
  priority: 1,
  state: 'OPERATOR_QUEUE',
  createdAt: '2026-12-01T10:04:00Z',
  escalatedAt: null,
  lockedBy: null,
  lockUntil: null,
  isTest: false,
  person: { displayName: 'Ayşe K.', age: 80 },
  ...x,
});
const render = (items: QueueItem[], me = 'me') =>
  renderToStaticMarkup(createElement(QueueList, { items, selected: null, me, now, onSelect: () => undefined }));

describe('112 son sınırı kuyrukta', () => {
  const soon = item('soon', { call112DeadlineAt: '2026-12-01T10:06:30Z' });
  const passed = item('passed', {
    type: 'INACTIVITY',
    priority: 2,
    state: 'CONTACT_CHAIN',
    lockedBy: 'other',
    lockUntil: '2026-12-01T10:06:00Z',
    call112DeadlineAt: '2026-12-01T10:04:30Z',
  });

  it('kalan süre; 112 arandıktan ya da "iyi" çıktıktan sonra ve sınırsız / eski API satırında yok', () => {
    expect(deadlineLeftSec(soon, now)).toBe(90);
    expect(deadlineLeftSec(passed, now)).toBe(-30);
    expect(deadlineLeftSec({ ...soon, state: 'DISPATCH' }, now)).toBeUndefined();
    expect(deadlineLeftSec({ ...soon, state: 'CONFIRMED_OK' }, now)).toBeUndefined();
    expect(deadlineLeftSec({ ...soon, call112DeadlineAt: null }, now)).toBeUndefined();
    expect(deadlineLeftSec(item('eski'), now)).toBeUndefined();
  });

  it('P1 sırası son sınıra göre (sunucuyla aynı); sınırı geçen, önceliği düşük de olsa en üstte', () => {
    const older = item('older', { createdAt: '2026-12-01T10:01:00Z', call112DeadlineAt: '2026-12-01T10:09:00Z' });
    const none = item('none', { createdAt: '2026-12-01T10:00:00Z' });
    const sorted = [none, older, passed, soon].sort(order);
    expect(sorted.map((i) => i.eventId)).toEqual(['soon', 'older', 'none', 'passed']);
    expect(byUrgency(sorted, now).map((i) => i.eventId)).toEqual(['passed', 'soon', 'older', 'none']);
    // Sınırı geçen yoksa aynı dizi (gereksiz yeniden çizim yok).
    const calm = [soon, none];
    expect(byUrgency(calm, now)).toBe(calm);
  });

  it('öne alınan P1 (acil teyitli, yardım isteyen) sınırı olmasa da en başta; sınırı geçen de önüne geçmez', () => {
    const front = item('front', { headOfQueue: true, createdAt: '2026-12-01T10:04:50Z' });
    const p2 = item('p2', { priority: 2, headOfQueue: true });
    const sorted = [p2, soon, passed, front].sort(order);
    expect(sorted.map((i) => i.eventId)).toEqual(['front', 'soon', 'p2', 'passed']);
    expect(byUrgency(sorted, now).map((i) => i.eventId)).toEqual(['front', 'passed', 'soon', 'p2']);
  });

  it('satır: geri sayım; sınır geçince kırmızı sınıf ve metin; eski API satırı değişmez', () => {
    const html = render([soon]);
    expect(html).toContain(t('O-UI-ROW-112', { time: '1:30' }));
    expect(html).not.toContain('deadline-passed');
    const late = render([passed]);
    expect(late).toContain('deadline-passed');
    expect(late).toContain(t('O-UI-ROW-112-PASSED'));
    expect(render([item('eski')])).not.toContain('row-112');
  });

  it('sınır geçince elimdeki olay ayrı sesle çalar; başkasının yürüttüğü yalnız görsel, bekleyen alarm onu örtmez', () => {
    const ids = (xs: QueueItem[]) => xs.map((i) => i.eventId);
    const mine = { ...passed, lockedBy: 'me' };
    expect(ids(overdueMine([passed], 'me', now))).toEqual([]);
    expect(ids(waitingAlarms([passed], 'me', now))).toEqual([]);
    expect(ids(overdueMine([soon, mine], 'me', now))).toEqual(['passed']);
    expect(ids(waitingAlarms([soon, mine], 'me', now))).toEqual(['soon']); // iki liste birbirinden bağımsız
    expect(ids(waitingAlarms([{ ...passed, lockUntil: '2026-12-01T10:04:59Z' }], 'me', now))).toEqual(['passed']);
    expect(ids(overdueMine([{ ...mine, call112DeadlineAt: '2026-12-01T10:05:30Z' }], 'me', now))).toEqual([]);
    expect(ids(overdueMine([{ ...mine, isTest: true }], 'me', now))).toEqual([]);
  });
});

describe('bırakılan olay nereye gider (sunucu kuralı)', () => {
  it.each([
    ['OPERATOR_ASSIGNED', 'queue'],
    ['CONTACT_CHAIN', 'queue'],
    ['CONFIRMED_EMERGENCY', 'front'],
    ['CONFIRMED_OK', 'ownerless'],
    ['DISPATCH', 'ownerless'],
  ] as const)('%s → %s', (state, to) => expect(releasesTo(state)).toBe(to));

  it('acil teyitli olay kuyrukta ve teklifte satırda yazar; öne alınmış olmak yetmez, eski API’de yok', () => {
    const label = t('O-UI-ROW-EMERGENCY');
    const back = item('back', { headOfQueue: true, emergencyConfirmed: true });
    expect(render([back])).toContain(label);
    expect(render([{ ...back, state: 'OPERATOR_ASSIGNED', lockedBy: 'other' }])).toContain(label);
    expect(render([{ ...back, state: 'CONFIRMED_EMERGENCY', lockedBy: 'other' }])).not.toContain(label); // durumu yazıyor
    expect(render([{ ...back, state: 'DISPATCH', lockedBy: 'other' }])).not.toContain(label);
    expect(render([{ ...back, emergencyConfirmed: false }])).not.toContain(label);
    expect(render([item('eski', { headOfQueue: true })])).not.toContain(label);
    expect(waitingAlarms([back], 'me', now)).toHaveLength(1);
  });
});

describe('geliş bildirimi', () => {
  const type = t('O-TYPE-WATCH_OFF');
  const off = (x: Partial<QueueItem> = {}) => item('w', { type: 'WATCH_OFF', ...x });
  it.each([
    ['yeni olay', off(), undefined, 'O-UI-NEW-EVENT', type],
    ['yeni alarm', off({ state: 'CONTACT_CHAIN', lockedBy: 'me' }), 'FALL', 'O-UI-NEW-ALARM', t('O-TYPE-FALL')],
    ['kişi yardım istedi', off({ headOfQueue: true }), 'HELP_ASKED', 'O-UI-HELP-ASKED', type],
    ['yürütülürken yardım istedi', off({ state: 'CONTACT_CHAIN' }), 'HELP_ASKED', 'O-UI-HELP-ASKED', type],
    ['acil teyitle bırakıldı', off({ emergencyConfirmed: true }), undefined, 'O-UI-EMERGENCY-BACK', type],
    [
      'teyitle önceliği yükseldi',
      off({ emergencyConfirmed: true }),
      'EMERGENCY_CONFIRMED',
      'O-UI-EMERGENCY-BACK',
      type,
    ],
    ['sahipsiz', off({ state: 'DISPATCH', emergencyConfirmed: true }), undefined, 'O-UI-ORPHAN', type],
  ] as const)('%s', (_, i, alarm, code, label) => {
    const text = arrivalText(i, alarm, 'me', now);
    expect(text).toBe(t(code, { type: label }));
    expect(text).not.toMatch(/HELP_ASKED|EMERGENCY_CONFIRMED|O-TYPE/);
  });
});

describe('sahipsiz bırakılan olay (inceleme)', () => {
  const held = (x: Partial<QueueItem> = {}) =>
    item('acil', {
      state: 'CONFIRMED_EMERGENCY',
      lockedBy: 'other',
      lockUntil: '2026-12-01T10:06:00Z',
      ...x,
    });
  const ids = (xs: QueueItem[]) => xs.map((i) => i.eventId);

  it.each(['CONFIRMED_EMERGENCY', 'DISPATCH', 'CONFIRMED_OK', 'CONTACT_CHAIN'] as const)(
    '%s: bırakılınca ya da kilidi düşünce herkeste çalar, yürütülürken çalmaz',
    (state) => {
      expect(ids(waitingAlarms([held({ state })], 'me', now))).toEqual([]);
      expect(ids(waitingAlarms([held({ state, lockedBy: null, lockUntil: null })], 'me', now))).toEqual(['acil']);
      expect(ids(waitingAlarms([held({ state, lockUntil: '2026-12-01T10:04:00Z' })], 'me', now))).toEqual(['acil']);
      expect(ids(waitingAlarms([held({ state, lockedBy: null, isTest: true })], 'me', now))).toEqual([]);
      expect(ids(waitingAlarms([held({ state, lockedBy: null, priority: 3 })], 'me', now))).toEqual([]);
    },
  );
  it('bağlantı kopukken başkasının kilidi eskimiş görünür: kopma anına göre bakılır, yalancı alarm olmaz', () => {
    const later = now + 5 * 60_000;
    expect(ids(waitingAlarms([held()], 'me', later, now))).toEqual([]);
    expect(ids(waitingAlarms([held()], 'me', later))).toEqual(['acil']);
  });
  it('bırakma anı geliş sesi verir (upsert ve snapshot); devralınınca ve değişmeyince sessiz', () => {
    const left = held({ lockedBy: null, lockUntil: null });
    let s = queueReducer({ items: [] }, { type: 'snapshot', items: [held()] });
    expect(s.arrived).toBeUndefined();
    expect(queueReducer(s, { type: 'snapshot', items: [left] }).arrived?.eventId).toBe('acil');
    s = queueReducer(s, { type: 'upsert', item: left });
    expect(s.arrived?.eventId).toBe('acil');
    expect(queueReducer(s, { type: 'upsert', item: left }).arrived).toBeUndefined();
    expect(queueReducer(s, { type: 'upsert', item: held({ lockedBy: 'me' }) }).arrived).toBeUndefined();
  });
  it.each(['DISPATCH', 'CONFIRMED_OK'] as const)(
    '%s: sunucu düşen kilitte eski operatörü bırakır (lockUntil null): sahipsizdir, çalar, devralınır',
    (state) => {
      const before = held({ state });
      const swept = held({ state, lockUntil: null });
      expect(ids(waitingAlarms([swept], 'me', now))).toEqual(['acil']);
      expect(canTakeOver(swept, 'me', now)).toBe(true);
      expect(render([swept])).toContain(t('O-UI-ROW-ORPHAN'));
      expect(arrivalText(swept, undefined, 'me', now)).toBe(t('O-UI-ORPHAN', { type: t('O-TYPE-SOS') }));
      expect(queueReducer({ items: [before] }, { type: 'upsert', item: swept }).arrived?.eventId).toBe('acil');
      const s = queueReducer({ items: [before] }, { type: 'snapshot', items: [swept] });
      expect(s.arrived?.eventId).toBe('acil');
      expect(queueReducer(s, { type: 'snapshot', items: [swept] }).arrived).toBeUndefined();
    },
  );
  it('satır "Sahipsiz" der; işlenen olay gibi görünmez', () => {
    const left = render([held({ lockedBy: null, lockUntil: null })]);
    expect(left).toContain('orphan');
    expect(left).toContain(t('O-UI-ROW-ORPHAN'));
    expect(render([held()])).toContain(t('O-UI-LOCKED-BY'));
    expect(render([held()])).not.toContain('orphan');
  });
});

describe('gecikmiş alarm (signalAt)', () => {
  it('basılma ile alım arası 60 sn üstündeyse şimdiye göre dakika; değilse ya da alan yoksa yok', () => {
    const late = { createdAt: '2026-12-01T10:04:00Z', signalAt: '2026-12-01T10:00:30Z' };
    expect(delayedMin(late, now)).toBe(4);
    expect(delayedMin({ ...late, signalAt: '2026-12-01T10:03:00Z' }, now)).toBeNull(); // tam 60 sn
    expect(delayedMin({ ...late, signalAt: null }, now)).toBeNull();
    expect(delayedMin({ createdAt: late.createdAt }, now)).toBeNull();
    expect(delayedMin({ ...late, signalAt: '2026-12-01T10:30:00Z' }, now)).toBeNull(); // ileri saat
  });
  it('satırda: yardım düğmesinde "basıldı", düşmede "algılandı"', () => {
    const signalAt = '2026-12-01T10:00:30Z';
    expect(render([item('a', { signalAt })])).toContain(t('O-UI-DELAYED', { min: 4 }));
    expect(render([item('a', { signalAt, type: 'FALL' })])).toContain(t('O-UI-DELAYED-DETECTED', { min: 4 }));
    expect(render([item('a')])).not.toContain('row-delayed');
  });
});

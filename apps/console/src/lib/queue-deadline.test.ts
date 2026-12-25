import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { QueueList } from '../components/Queue';
import type { QueueItem } from './api';
import { t } from './i18n';
import { byUrgency, deadlineLeftSec, order, ringing } from './queue';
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

  it('satır: geri sayım; sınır geçince kırmızı sınıf ve metin; eski API satırı değişmez', () => {
    const html = render([soon]);
    expect(html).toContain(t('O-UI-ROW-112', { time: '1:30' }));
    expect(html).not.toContain('deadline-passed');
    const late = render([passed]);
    expect(late).toContain('deadline-passed');
    expect(late).toContain(t('O-UI-ROW-112-PASSED'));
    expect(render([item('eski')])).not.toContain('row-112');
  });

  it('sınır geçince ses yeniden başlar: bende, kuyrukta ya da kilidi düşmüşse; başkası yürütüyorsa yalnız görsel', () => {
    expect(ringing([passed], 'me', now)).toBeNull();
    expect(ringing([{ ...passed, lockedBy: 'me' }], 'me', now)?.eventId).toBe('passed');
    expect(ringing([{ ...passed, lockUntil: '2026-12-01T10:04:59Z' }], 'me', now)?.eventId).toBe('passed');
    expect(ringing([{ ...passed, lockedBy: 'me', call112DeadlineAt: '2026-12-01T10:05:30Z' }], 'me', now)).toBeNull();
    expect(ringing([{ ...passed, lockedBy: 'me', isTest: true }], 'me', now)).toBeNull();
    // Sınırı geçen, sıradaki yeni olaydan önce duyurulur.
    expect(ringing([soon, { ...passed, lockedBy: 'me' }], 'me', now)?.eventId).toBe('passed');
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

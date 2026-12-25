import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MissedCallsDialog, PersonSearchDialog } from '../components/Inbound';
import { PhoneBar } from '../components/Panels';
import type { CallView, EventWithChain } from './api';
import { activeCallOf, callerText, clearEventParam, deskTalking, eventParam, nextDesk, nextLive } from './calls';
import { action, t } from './i18n';
import type { DeviceState, PhoneSnapshot } from './softphone';

/** T-108 (operasyon-10): gelen aramada eşleşme, kişi arama, cevapsız aramalar; bar canlı aramaya bağlı. */
const call = (id: string, status: CallView['status']): CallView => ({
  id,
  stepN: 1,
  status,
  answered: false,
  suggestedResult: null,
  durationSec: null,
  recorded: true,
  error: null,
  createdAt: '2026-12-01T10:00:00Z',
});
const event = (id: string, calls: CallView[], operatorId = 'me'): EventWithChain => ({
  event: {
    id,
    protectedPersonId: 'p',
    type: 'SOS',
    priority: 1,
    state: 'CONTACT_CHAIN',
    createdAt: '2026-12-01T10:00:00Z',
    operatorId,
    isTest: false,
    transitions: [],
  },
  chain: null,
  calls,
});

describe('canlı arama seçili olaydan bağımsız', () => {
  it('başka olaya geçince korunur, kendi olayında bitince düşer', () => {
    const a = nextLive(null, event('a', [call('c0', 'completed'), call('c1', 'in-progress')]), 'me');
    expect(a).toMatchObject({ eventId: 'a', call: { id: 'c1' } });
    expect(nextLive(a, event('b', []), 'me')).toBe(a);
    expect(nextLive(a, event('a', [call('c1', 'completed')]), 'me')).toBeNull();
    expect(nextLive(a, event('b', [call('c2', 'ringing')]), 'me')).toMatchObject({ eventId: 'b' });
  });
  it('başkasının olayındaki arama benim değildir; eski API (calls yok) sorun çıkarmaz', () => {
    expect(activeCallOf(event('a', [call('c1', 'in-progress')], 'other'), 'me')).toBeNull();
    const old = event('a', []);
    delete old.calls;
    expect(activeCallOf(old, 'me')).toBeNull();
    expect(activeCallOf(null, 'me')).toBeNull();
  });
});

describe('112 masa hattı görüşmesi (alarm kısma)', () => {
  const at = Date.parse('2026-12-01T10:00:00Z');
  const desk = (id: string, x: { calledAt?: string; result?: string } = {}, operatorId = 'me') => {
    const d = event(id, [], operatorId);
    const step = {
      n: 1,
      kind: 'CALL_112',
      target: 'EMERGENCY',
      label: 'O-STEP-112',
      timeoutSec: 0,
      required: true,
      ...x,
    };
    d.chain = { procedureVersion: 1, steps: [step], current: x.result ? null : 1 } as EventWithChain['chain'];
    return d;
  };
  const calledAt = '2026-12-01T10:00:00Z';
  it('işaret konunca başlar, başka olaya geçince sürer, sonuç girilince biter', () => {
    const c = nextDesk(null, desk('a', { calledAt }), 'me');
    expect(c).toEqual({ eventId: 'a', at });
    expect(nextDesk(c, desk('a', { calledAt }), 'me')).toBe(c);
    expect(nextDesk(c, event('b', []), 'me')).toBe(c);
    expect(nextDesk(c, desk('a', { calledAt, result: 'REACHED' }), 'me')).toBeNull();
    expect(nextDesk(null, desk('a'), 'me')).toBeNull();
    expect(nextDesk(null, desk('a', { calledAt }, 'other'), 'me')).toBeNull();
    expect(nextDesk(c, desk('b', { calledAt: '2026-12-01T09:50:00Z' }), 'me')).toBe(c); // en yenisi
  });
  it('sonuç unutulursa 3 dk sonra kısma biter; olay benden çıkınca da', () => {
    const c = { eventId: 'a', at };
    expect(deskTalking(c, ['a'], at + 179_000)).toBe(true);
    expect(deskTalking(c, ['a'], at + 180_000)).toBe(false);
    expect(deskTalking(c, ['b'], at + 1_000)).toBe(false);
    expect(deskTalking(null, ['a'], at)).toBe(false);
  });
});

const phone = (x: Partial<PhoneSnapshot> = {}): PhoneSnapshot => ({
  device: 'ready' as DeviceState,
  connected: false,
  inbound: false,
  incoming: null,
  ...x,
});
const noop = () => undefined;
const bar = (x: Partial<Parameters<typeof PhoneBar>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(PhoneBar, {
      phone: phone(),
      call: null,
      now: 0,
      busy: false,
      onHold: noop,
      onAddFamily: noop,
      onHangup: noop,
      ...x,
    }),
  );

describe('telefon barı', () => {
  it('başka olaydaki süren arama: "Olayı aç" ve etkin Kapat', () => {
    const html = bar({ call: call('c1', 'in-progress'), otherEventId: 'a', onOpenEvent: noop });
    expect(html).toContain(t('O-UI-PHONE-OTHER-EVENT'));
    expect(html).toContain(action('O-UI-PHONE-OTHER-EVENT'));
    expect(html).not.toMatch(new RegExp(`disabled=""[^>]*>${t('O-UI-PHONE-HANGUP')}`));
  });
  it('eşleşme durumu ve rol; yalnız olayı olmayan arayanda "Kişi ara"', () => {
    const c = { inboundId: 'in1', eventId: null, callerRole: null };
    expect(callerText(c)).toBe(t('O-UI-INBOUND-UNKNOWN'));
    expect(callerText({ ...c, callerRole: 'NEIGHBOR' })).toBe('Arayan: komşusu · açık olayı yok');
    expect(callerText({ ...c, callerRole: 'ELDER', eventId: 'e' })).toBe('Arayan: kişinin kendisi');
    expect(callerText({ ...c, eventId: 'e' })).toBe(t('O-UI-INBOUND-EVENT'));
    const talking = phone({ connected: true, inbound: true });
    expect(bar({ phone: talking, inboundCall: c, onSearch: noop })).toContain(t('O-UI-SEARCH'));
    expect(
      bar({ phone: talking, inboundCall: { ...c, eventId: 'e' }, onSearch: noop, onOpenEvent: noop }),
    ).not.toContain(t('O-UI-SEARCH'));
  });
  it('cevapsız arama düğmesi yalnız varsa; eski API’de (null) hiç yok', () => {
    expect(bar({ missed: 2, onMissed: noop })).toContain(t('O-UI-MISSED', { n: 2 }));
    expect(bar({ missed: 0 })).not.toContain('missed-calls');
    expect(bar({ missed: null })).not.toContain('missed-calls');
  });
  it('geri arama (sunucuda olaya bağlı arama yok): sürdüğü görünür ve kapatılabilir', () => {
    const html = bar({ phone: phone({ connected: true }) });
    expect(html).toContain(t('O-UI-PHONE-CONNECTED'));
    expect(html).not.toMatch(new RegExp(`disabled=""[^>]*>${t('O-UI-PHONE-HANGUP')}`));
  });
});

describe('pencereler', () => {
  it('cevapsız arama satırı: saat, bekleme, "Geri ara"; numara yok', () => {
    const html = renderToStaticMarkup(
      createElement(MissedCallsDialog, {
        api: { callbackMissed: async () => undefined },
        items: [{ id: 'm1', at: '2026-12-01T10:00:00Z', waitedSec: 75 }],
        onStarted: noop,
        onSearch: noop,
        onClose: noop,
      }),
    );
    expect(html).toContain('1:15 bekledi');
    expect(html).toContain(t('O-UI-MISSED-CALL'));
  });
  it('kişi araması boşken gönderilemez', () => {
    const html = renderToStaticMarkup(
      createElement(PersonSearchDialog, {
        api: { searchPersons: async () => ({ items: [] }), manualEvent: async () => ({ eventId: 'e' }) },
        inboundId: 'in1',
        onOpened: noop,
        onCancel: noop,
      }),
    );
    expect(html).toContain(t('O-UI-SEARCH-QUERY'));
    expect(html).toMatch(new RegExp(`disabled=""[^>]*>${t('O-UI-SEARCH')}`));
  });
});

describe('?event= adresi', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('olay kimliği okunur, açılınca adresten silinir; diğer parametreler kalır', () => {
    expect(eventParam('?event=e1')).toBe('e1');
    expect(eventParam('')).toBeNull();
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { pathname: '/konsol', search: '?event=e1&training=1' },
      history: { replaceState },
    });
    clearEventParam();
    expect(replaceState).toHaveBeenCalledWith({}, '', '/konsol?training=1');
  });
});

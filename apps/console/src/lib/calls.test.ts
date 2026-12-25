import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MissedCallsDialog, PersonSearchDialog } from '../components/Inbound';
import { PhoneBar } from '../components/Panels';
import { ApiError, type CallView, type EventWithChain } from './api';
import {
  activeCallOf,
  callerText,
  candidatePersons,
  clearEventParam,
  deskTalking,
  eventParam,
  missedParam,
  nextCallback,
  nextDesk,
  nextLive,
  watchGone,
} from './calls';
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
    const talking = (caller: typeof c | (Omit<typeof c, 'eventId'> & { eventId: string })) =>
      phone({ connected: true, inbound: true, caller });
    expect(bar({ phone: talking(c), onSearch: noop })).toContain(t('O-UI-SEARCH'));
    expect(bar({ phone: talking({ ...c, eventId: 'e' }), onSearch: noop, onOpenEvent: noop })).not.toContain(
      t('O-UI-SEARCH'),
    );
  });
  it('numara birden çok kişide kayıtlı: sorulur ve seçtirilir; açık olay da varsa iki yol da durur', () => {
    const c = { inboundId: 'in1', eventId: null, callerRole: null, candidates: 3 };
    expect(callerText(c)).toBe(t('O-UI-CALLER-AMBIGUOUS', { n: 3 }));
    expect(callerText({ ...c, candidates: 1 })).toBe(t('O-UI-INBOUND-UNKNOWN'));
    const talking = (caller: PhoneSnapshot['caller']) =>
      bar({ phone: phone({ connected: true, inbound: true, caller }), onSearch: noop, onOpenEvent: noop });
    expect(talking(c)).toContain(`>${t('O-UI-CALLER-PICK')}<`);
    expect(talking(c)).not.toContain(`>${t('O-UI-SEARCH')}<`);
    const both = talking({ ...c, eventId: 'e' });
    expect(both).toContain(t('O-UI-CALLER-AMBIGUOUS', { n: 3 }));
    expect(both).toContain(`>${t('O-UI-CALLER-PICK')}<`);
    expect(both).toContain(`>${action('O-UI-INBOUND-EVENT')}<`);
  });
  it('geri aramada arayanın kaydı bilinmez: "kayıtlı olmayan numara" denmez', () => {
    const html = bar({ phone: phone({ connected: true }), callbackId: 'in1', onSearch: noop });
    expect(html).toContain(t('O-UI-CALLER-CALLBACK'));
    expect(html).not.toContain(t('O-UI-INBOUND-UNKNOWN'));
  });
  it('adaylar: `q` olmadan sorulur; aday yoksa (400) sessizce aramaya geçilir, başka hata gösterilir', async () => {
    const hit = { personId: 'p1', name: 'Ayşe K.', district: null, phoneMasked: null };
    const searchPersons = vi.fn(async () => ({ items: [hit] }));
    expect(await candidatePersons({ searchPersons }, 'in1')).toEqual([hit]);
    expect(searchPersons).toHaveBeenCalledWith(null, 'in1');
    const fail = (e: Error) => candidatePersons({ searchPersons: async () => Promise.reject(e) }, 'in1');
    expect(await fail(new ApiError(400, 'x', 'O-ERR-SEARCH-QUERY'))).toEqual([]);
    await expect(fail(new ApiError(400, 'x', 'O-ERR-SEARCH-REASON'))).rejects.toThrow(); // süren arama yok
    await expect(fail(new ApiError(429, 'x'))).rejects.toThrow();
  });
  it('giden aramada arayan bilgisi yok: bayat kayıt yanlış olayı açtırmaz', () => {
    const outgoing = { phone: phone({ connected: true }), call: call('c1', 'in-progress'), onOpenEvent: noop };
    expect(bar(outgoing)).not.toContain('phone-caller');
    expect(bar({ ...outgoing, callbackId: 'in1', onSearch: noop })).not.toContain('phone-caller');
    expect(bar({ callbackId: 'in1', onSearch: noop })).not.toContain('phone-caller'); // henüz bağlanmadı
    expect(bar({ phone: phone({ connected: true }), callbackId: 'in1', onSearch: noop })).toContain(t('O-UI-SEARCH'));
  });
  it('"Geri ara" kaydı kendi görüşmesiyle biter; bağlanmazsa 60 sn sonra düşer', () => {
    const c = { inboundId: 'in1', at: 0, connected: false };
    const off = { connected: false, inbound: false };
    const on = { connected: true, inbound: false };
    expect(nextCallback(null, on, 0)).toBeNull();
    expect(nextCallback(c, off, 59_000)).toBe(c);
    expect(nextCallback(c, off, 60_000)).toBeNull();
    const live = nextCallback(c, on, 5_000)!;
    expect(live.connected).toBe(true);
    expect(nextCallback(live, on, 900_000)).toBe(live);
    expect(nextCallback(live, off, 6_000)).toBeNull();
    expect(nextCallback(live, { connected: true, inbound: true }, 6_000)).toBeNull();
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

describe('?missed= adresi', () => {
  it('yalnız istenince', () => {
    expect(missedParam('?missed=1')).toBe(true);
    expect(missedParam('?event=e1')).toBe(false);
  });
});

describe('istenen olay kuyrukta yoksa', () => {
  afterEach(() => void vi.useRealTimers());
  const withState = (state: string) => ({ event: { ...event('a', []).event, state } }) as EventWithChain;
  it('açıksa ve ağ hatasında "açık değil" denmez, yeniden sorulur; kapanınca bir kez denir', async () => {
    vi.useFakeTimers();
    const answers = [withState('OPERATOR_QUEUE'), new TypeError('fetch'), withState('CLOSED')];
    const load = vi.fn(async () => {
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      return a;
    });
    const gone = vi.fn();
    watchGone(load, gone);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(gone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(gone).toHaveBeenCalledTimes(1);
  });
  it('olay yoksa hemen; durdurulduysa hiç', async () => {
    vi.useFakeTimers();
    const missing = async () => Promise.reject(new ApiError(404, 'x', 'O-ERR-EVENT-NOT-FOUND'));
    const gone = vi.fn();
    watchGone(missing, gone);
    await vi.advanceTimersByTimeAsync(0);
    expect(gone).toHaveBeenCalledTimes(1);
    const stopped = vi.fn();
    watchGone(missing, stopped)();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stopped).not.toHaveBeenCalled();
  });
});

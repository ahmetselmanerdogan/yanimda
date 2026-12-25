import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { EventWithChain, QueueItem, StepView } from '../lib/api';
import {
  assessBody,
  busyBefore112,
  canRetryBusy,
  flagTexts,
  isOutOfHours,
  knowsWithPerson,
  locationText,
  mapUrl,
  missingTexts,
  NO_TRIAGE,
  partyText,
  personReached,
  timelineRows,
} from '../lib/card';
import { action, t } from '../lib/i18n';
import { LocationRow } from './CardFacts';
import { EventCard, type EventCardProps } from './EventCard';

/** T-108 olay kartı: adımdaki kişi, konum, kişi bantları, abonelik, zaman çizelgesi; eski API'de kart aynı. */
const now = Date.parse('2026-12-01T10:05:00Z');
const item: QueueItem = {
  eventId: 'e1',
  type: 'SOS',
  priority: 1,
  state: 'CONTACT_CHAIN',
  createdAt: '2026-12-01T10:04:00Z',
  escalatedAt: null,
  lockedBy: 'me',
  lockUntil: null,
  isTest: false,
  person: { displayName: 'Ayşe K.', age: 80 },
};
const step = (n: number, x: Partial<StepView> = {}): StepView => ({
  n,
  kind: 'CALL_CONTACT',
  target: 'CONTACT',
  contactIndex: 1,
  label: 'O-STEP-CONTACT',
  script: 'O-SCRIPT-CONTACT',
  timeoutSec: 25,
  required: true,
  ...x,
});
const detail = (x: Partial<EventWithChain> = {}, steps: StepView[] = [step(1)]): EventWithChain => ({
  event: {
    id: 'e1',
    protectedPersonId: 'p1',
    type: 'SOS',
    priority: 1,
    state: 'CONTACT_CHAIN',
    createdAt: item.createdAt,
    operatorId: 'me',
    isTest: false,
    transitions: [],
  },
  chain: { procedureVersion: 1, steps, current: steps.find((s) => !s.result)?.n ?? null },
  ...x,
});
const noop = () => undefined;
const render = (d: EventWithChain | null, x: Partial<EventCardProps> = {}) =>
  renderToStaticMarkup(
    createElement(EventCard, {
      api: { revealNumber: async () => ({ number: '', expiresInSec: 60 }) },
      item,
      detail: d,
      me: 'me',
      now,
      mode: 'normal',
      busy: false,
      note: '',
      skipReason: '',
      scriptVars: {},
      dispatch: null,
      noteRef: createRef<HTMLTextAreaElement>(),
      skipRef: createRef<HTMLInputElement>(),
      onNote: noop,
      onSkipReason: noop,
      onClaim: noop,
      onCall: noop,
      onResult: noop,
      onAssess: noop,
      onSkip: noop,
      onSkipSubmit: noop,
      onScriptRead: noop,
      onClose: noop,
      onEscalate: noop,
      onHandover: noop,
      withPerson: null,
      triage: NO_TRIAGE,
      onWithPerson: noop,
      onTriage: noop,
      onReopen: noop,
      ...x,
    } as EventCardProps),
  );

describe('eski API yanıtı', () => {
  it('yeni alanlar olmadan kart açılır, yeni bölümler çizilmez', () => {
    const html = render(detail());
    expect(html).toContain(t('O-STEP-CONTACT', { n: 1 }));
    for (const id of ['step-party', 'person-flag', 'hold', 'location', 'subscription', 'timeline', 'event-note'])
      expect(html, id).not.toContain(`data-testid="${id}"`);
    expect(render(null)).toContain(t('O-TYPE-SOS'));
  });
});

describe('T-113 adımlar bitti', () => {
  it.each([
    ['CONTACT_CHAIN', 'O-UI-CHAIN-DONE'],
    ['DISPATCH', 'O-UI-CHAIN-DONE-112'], // 112 süreci sürerken "olayı kapatın" denmez
  ] as const)('%s → %s', (state, code) => {
    const d = detail({}, [step(1, { result: 'REACHED' })]);
    const html = render({ ...d, event: { ...d.event, state } });
    for (const c of ['O-UI-CHAIN-DONE', 'O-UI-CHAIN-DONE-112'])
      expect(html.includes(renderToStaticMarkup(createElement('i', null, t(c))).slice(3, -4)), c).toBe(c === code);
  });
});

describe('adımdaki kişi ve notlar', () => {
  it('yakınlık, ad, anahtar, varış süresi; eksik olan atlanır', () => {
    const p = { name: 'Zeynep', relation: 'Kızı', hasKey: true, arrivalMin: 10 };
    expect(partyText(p)).toBe('Kızı Zeynep · anahtarı var · 10 dk');
    expect(partyText({ ...p, name: null, hasKey: false, arrivalMin: null })).toBe('Kızı');
    expect(partyText({ name: null, relation: null, hasKey: false, arrivalMin: null })).toBeNull();
    expect(partyText(undefined)).toBeNull();
    const html = render(detail({}, [step(1, { party: p, note: 'eşi açtı', result: 'NO_ANSWER' }), step(2)]));
    expect(html).toContain('Kızı Zeynep · anahtarı var · 10 dk');
    expect(html).toContain('eşi açtı');
  });
  it('"Adımı geri aç" yalnız saat dışı diye atlanan adımda ve olay bendeyken', () => {
    const skipped = step(1, { target: 'KEY_HOLDER', result: 'SKIPPED', reason: 'O-SKIP-OUT-OF-HOURS' });
    expect(isOutOfHours(skipped)).toBe(true);
    expect(isOutOfHours({ ...skipped, reason: 'O-SKIP-AWAY' })).toBe(false);
    expect(render(detail({}, [skipped, step(2)]))).toContain(t('O-UI-STEP-REOPEN'));
    expect(render(detail({}, [{ ...skipped, reason: 'O-SKIP-AWAY' }, step(2)]))).not.toContain(t('O-UI-STEP-REOPEN'));
    expect(render(detail({}, [skipped, step(2)]), { me: 'other' })).not.toContain(t('O-UI-STEP-REOPEN'));
  });
  it('"Numarayı göster" sıradaki adımda; telefon sistemi çalışmıyorsa öne çıkar', () => {
    expect(render(detail())).toMatch(new RegExp(`class=""[^>]*>${t('O-UI-REVEAL')}`));
    expect(render(detail(), { cpaasDown: true })).toMatch(new RegExp(`class="primary"[^>]*>${t('O-UI-REVEAL')}`));
    expect(render(detail(), { me: 'other' })).not.toContain(t('O-UI-REVEAL'));
  });
});

describe('konum', () => {
  const l = { state: 'AWAY' as const, distanceM: 1240, accuracyM: 15, ageMin: 4, lat: 41.01234, lon: 29.05678 };
  it('evde / uzakta / son bilinen, doğruluk ve yaş', () => {
    expect(locationText(l)).toBe('Evden 1,2 km uzakta · ±15 m · 4 dk önce');
    expect(locationText({ ...l, distanceM: 350, ageMin: 0 })).toBe('Evden 350 m uzakta · ±15 m · az önce');
    expect(locationText({ ...l, state: 'HOME', accuracyM: null, ageMin: 125 })).toBe('Evde · 2 sa önce');
    expect(locationText({ ...l, state: 'UNKNOWN', ageMin: null })).toBe('Son bilinen konum · ±15 m');
  });
  it('koordinat sayfada yok; yalnız "Haritada aç" tıklanınca adrese konur', () => {
    const html = renderToStaticMarkup(createElement(LocationRow, { location: l }));
    expect(html).toContain(t('O-UI-LOC-MAP'));
    expect(html).not.toMatch(/41\.01234|29\.05678|href/);
    expect(mapUrl(l)).toContain('41.01234%2C29.05678');
  });
});

describe('kişi bantları, abonelik, bekletme, notlar', () => {
  const flags = {
    noAddress: true,
    noContacts: true,
    outOfProvince: true,
    city: 'Bursa',
    directNumber: '0224 000 0112',
  };
  it('İL DIŞI + o ilin numarası bant; kayıttaki eksikler ne yapılacağıyla ayrı kartta', () => {
    expect(flagTexts(flags)).toEqual([`İL DIŞI: Bursa · ${t('O-UI-FLAG-DIRECT', { number: '0224 000 0112' })}`]);
    expect(missingTexts(flags)).toEqual([t('O-UI-MISSING-ADDRESS'), t('O-UI-MISSING-CONTACTS')]);
    const full = { ...flags, noAddress: false, noContacts: false, outOfProvince: false };
    expect(flagTexts(full)).toEqual([]);
    expect(missingTexts(full)).toEqual([]);
    expect(missingTexts({ ...full, neighborOnly: true })).toEqual([t('O-UI-MISSING-KIN')]);
    expect(missingTexts(undefined)).toEqual([]);
  });
  it('kartta: bantlar, "hastanede", koruma kapalı, sunucu notu (bilinmeyen kod atlanır)', () => {
    const d = detail({
      personFlags: flags,
      hold: { reason: 'HOSPITAL', until: '2026-12-05T09:00:00Z' },
      subscription: { status: 'SUSPENDED', protectionActive: false },
    });
    d.event.notes = [
      { code: 'O-UI-TEST', at: item.createdAt },
      { code: 'O-NOTE-YOK', at: item.createdAt },
    ];
    const html = render(d);
    expect(html).toContain(t('O-UI-MISSING-ADDRESS'));
    expect(html).toContain('Kişi hastanede (5 Aralık tarihine kadar)');
    expect(html).toContain(t('O-UI-SUB-UNPROTECTED'));
    expect(html.match(/data-testid="event-note"/g)).toHaveLength(1);
    expect(html).not.toContain('O-NOTE-YOK');
    // Kurum kişisi (abonelik yok, koruma açık): rozet yok.
    expect(render(detail({ subscription: { status: null, protectionActive: true } }))).not.toContain('badge-sub');
  });
});

describe('T-102 / T-106: kuyrukta acil teyidi ve aileye ulaşmayan bildirim', () => {
  const plain = (h: string) => h.replaceAll('&#x27;', "'");
  it('kuyruğa dönen acil teyitli olay: "112 henüz aranmadı"; üstlenilince kalkar', () => {
    const card = (x: Partial<QueueItem>) => render(null, { item: { ...item, emergencyConfirmed: true, ...x } });
    const waits = t('O-UI-EMERGENCY-WAITS');
    expect(card({ state: 'OPERATOR_QUEUE' })).toContain(waits);
    expect(card({ state: 'OPERATOR_ASSIGNED' })).toContain(waits);
    expect(card({ state: 'CONFIRMED_EMERGENCY' })).not.toContain(waits);
    expect(card({ state: 'OPERATOR_QUEUE', emergencyConfirmed: false })).not.toContain(waits);
  });
  it('kişi otomatik aramada yardım istedi: not kartta', () => {
    const d = detail();
    d.event.notes = [{ code: 'O-NOTE-HELP-ASKED', at: item.createdAt }];
    expect(render(d)).toContain(t('O-NOTE-HELP-ASKED'));
  });
  it('familyUnreachableAt doluysa not; null olunca (geç teslim) ya da eski API’de yok', () => {
    const at = '2026-12-01T10:02:00Z';
    const note = t('O-NOTE-FAMILY-UNREACHABLE');
    const d = detail();
    expect(plain(render(d))).not.toContain(note);
    d.event.familyUnreachableAt = at;
    d.event.notes = [{ code: 'O-NOTE-FAMILY-UNREACHABLE', at }];
    expect(plain(render(d)).split(note)).toHaveLength(2); // bir kez
    d.event.notes = null;
    d.event.familyUnreachableAt = null;
    expect(plain(render(d))).not.toContain(note);
  });
});

describe('zaman çizelgesi', () => {
  it('geçişler, aile "yolda" notu; operatör kimliği ve ham kod gösterilmez', () => {
    const at = '2026-12-01T10:00:00Z';
    const rows = timelineRows(
      [
        { at, from: null, to: 'CREATED', actor: 'SYSTEM', note: 'CHARGING' },
        { at, from: 'OPERATOR_QUEUE', to: 'OPERATOR_ASSIGNED', actor: 'me', note: null },
        { at, from: 'OPERATOR_ASSIGNED', to: 'CONTACT_CHAIN', actor: 'op-77', note: 'eşi aradı' },
        { at, from: 'CONTACT_CHAIN', to: 'CONTACT_CHAIN', actor: 'FAMILY', note: 'Zeynep yolda' },
      ],
      'me',
    );
    expect(rows.map((r) => [r.state, r.actor, r.note])).toEqual([
      [t('O-STATE-CREATED'), 'Sistem', null],
      [t('O-STATE-OPERATOR_ASSIGNED'), 'Siz', null],
      [t('O-STATE-CONTACT_CHAIN'), 'Operatör', 'eşi aradı'],
      [null, 'Aile', 'Zeynep yolda'],
    ]);
    const html = render(
      detail({ timeline: [{ at, from: 'CONTACT_CHAIN', to: 'CONTACT_CHAIN', actor: 'FAMILY', note: 'Zeynep yolda' }] }),
    );
    expect(html).toContain('Aile · Zeynep yolda');
  });
});

describe('zaman çizelgesinde tek kelimelik notlar', () => {
  it.each(['hastanede', '112', 'ACIL'])('operatörün ve ailenin "%s" notu kod sanılıp gizlenmez', (note) => {
    const row = (actor: string) =>
      timelineRows([{ at: item.createdAt, from: 'DISPATCH', to: 'DISPATCH', actor, note }], 'me')[0]!.note;
    expect(row('op-77')).toBe(note);
    expect(row('me')).toBe(note);
    expect(row('FAMILY')).toBe(note);
    expect(row('SYSTEM')).toBeNull();
    expect(row('USER')).toBeNull();
  });
});

describe('kişiyle görüşüldü mü', () => {
  it('cihaz adımı ulaşıldı ve değerlendirildi; değerlendirilmemiş adım ve yakını sayılmaz', () => {
    expect(personReached(detail({}, [step(1, { result: 'REACHED' })]))).toBe(false);
    expect(personReached(detail({}, [step(1, { target: 'WATCH', result: 'REACHED' })]))).toBe(false);
    expect(personReached(detail({}, [step(1, { target: 'WATCH', result: 'REACHED', assessment: 'OK' })]))).toBe(true);
    expect(personReached(null)).toBe(false);
  });
});

describe('değerlendirme (Ulaşıldı sonrası)', () => {
  const ok = (html: string) => new RegExp(`class="ok"( disabled="")?[^>]*>${t('O-ASSESS-OK')}`).exec(html)?.[1];
  it('yakın adımında "Kişinin yanında mı?" cevaplanmadan "Kişi iyi" denemez', () => {
    const html = render(detail(), { mode: 'assess' });
    expect(html).toContain(t('O-UI-WITH-PERSON'));
    expect(ok(html)).toBeTruthy();
    expect(ok(render(detail(), { mode: 'assess', withPerson: true }))).toBeUndefined();
    expect(render(detail(), { mode: 'assess', withPerson: false })).toContain('teyit sayılmaz');
  });
  it('cihaz adımında sorulmaz (konuşan kişinin kendisi); dört durum sorusu her görüşmede', () => {
    const html = render(detail({}, [step(1, { target: 'WATCH' })]), { mode: 'assess' });
    expect(html).not.toContain(t('O-UI-WITH-PERSON'));
    expect(ok(html)).toBeUndefined();
    for (const k of ['CONSCIOUS', 'BREATHING', 'BLEEDING', 'FELL']) expect(html).toContain(t(`O-UI-TRIAGE-${k}`));
  });
  it('bilinci ya da nefesi yok denmişse "Kişi iyi" kapalı', () => {
    const w = { mode: 'assess' as const, withPerson: true };
    expect(ok(render(detail(), { ...w, triage: { ...NO_TRIAGE, breathing: 'NO' } }))).toBeTruthy();
    expect(ok(render(detail(), { ...w, triage: { ...NO_TRIAGE, conscious: 'NO' } }))).toBeTruthy();
    expect(ok(render(detail(), { ...w, triage: { ...NO_TRIAGE, fell: 'YES' } }))).toBeUndefined();
  });
});

describe('"yanında değil" + "iyi" (eski API uyumu)', () => {
  const body = (a: 'OK' | 'EMERGENCY' | 'CONTINUE', knows: boolean, withPerson: boolean | null = false, s = step(1)) =>
    assessBody(a, { step: s, withPerson, triage: NO_TRIAGE, knows });
  it('sunucu soruyu bilmiyorsa "iyi" gönderilmez: eski API olayı teyitli iyi yapardı', () => {
    expect(body('OK', false)).toEqual({ result: 'REACHED', withPerson: false });
    expect(body('OK', true)).toEqual({ result: 'REACHED', assessment: 'OK', withPerson: false });
  });
  it('yanındaysa, cihaz adımında ve acilde değerlendirme her zaman gider', () => {
    expect(body('OK', false, true)).toEqual({ result: 'REACHED', assessment: 'OK', withPerson: true });
    expect(body('OK', false, null, step(1, { target: 'WATCH' }))).toEqual({ result: 'REACHED', assessment: 'OK' });
    expect(body('EMERGENCY', false)).toEqual({ result: 'REACHED', assessment: 'EMERGENCY', withPerson: false });
    expect(body('CONTINUE', true)).toEqual({ result: 'REACHED', withPerson: false });
  });
  it('sunucu sürümü olay yanıtından anlaşılır', () => {
    expect(knowsWithPerson(detail())).toBe(false);
    expect(knowsWithPerson(null)).toBe(false);
    expect(knowsWithPerson(detail({ timeline: [] }))).toBe(true);
  });
});

describe('olay düğmeleri', () => {
  it('"Devret" yalnız olay bendeyken; iyi teyitli olayda "Durum kötüleşti: 112"', () => {
    expect(render(detail())).toContain(`>${action('O-UI-HANDOVER')} `);
    expect(render(detail(), { me: 'other' })).not.toContain(`>${action('O-UI-HANDOVER')} `);
    expect(render(detail())).not.toContain(t('O-UI-112-WORSE'));
    const d = detail();
    d.event.state = 'CONFIRMED_OK';
    expect(render(d)).toContain(t('O-UI-112-WORSE'));
  });
});

describe('T-113 meşgul yakın', () => {
  const s112 = step(3, { kind: 'CALL_112', target: 'EMERGENCY', label: 'O-STEP-112', script: 'O-SCRIPT-112' });
  const busy = step(1, {
    result: 'BUSY',
    party: { name: 'Zeynep', relation: 'Kızı', hasKey: false, arrivalMin: null },
  });
  const missed = step(2, { contactIndex: 2, result: 'NO_ANSWER' });
  const plain = (h: string) => h.replaceAll('&#x27;', "'");

  it('yeniden aranabilir: yalnız yakın / komşu / anahtar sahibi, sunucunun kabul ettiği durumda, süren arama yokken', () => {
    const can = (s: StepView, state = 'CONTACT_CHAIN', rest: StepView[] = [missed, s112]) =>
      canRetryBusy(s, [s, ...rest], state);
    for (const target of ['CONTACT', 'NEIGHBOR', 'KEY_HOLDER'] as const) expect(can({ ...busy, target })).toBe(true);
    expect(can({ ...busy, target: 'WATCH' })).toBe(false);
    expect(can({ ...busy, target: 'EMERGENCY', kind: 'CALL_112' })).toBe(false);
    expect(can({ ...busy, result: 'NO_ANSWER' })).toBe(false);
    expect(can(busy, 'DISPATCH')).toBe(true); // 112 arandı: kapıyı açacak kişi
    expect(can(busy, 'CONFIRMED_EMERGENCY')).toBe(false); // önce 112
    expect(can(busy, 'CONFIRMED_OK')).toBe(false);
    expect(can(busy, 'CONTACT_CHAIN', [{ ...missed, result: undefined, calledAt: item.createdAt }])).toBe(false);
    expect(can(busy, 'CONTACT_CHAIN', [{ ...missed, result: 'SKIPPED', reason: 'upgraded' }])).toBe(false); // eski plan
  });

  it('öneri yalnız sıra 112deyken ve bir kez; 112 aranıyorsa ya da sınırı geçtiyse 112 bekletilmez', () => {
    const at = (steps: StepView[], current: number | null, left?: number) =>
      busyBefore112({ steps, current }, 'CONTACT_CHAIN', left)?.n ?? null;
    expect(at([busy, missed, s112], 3)).toBe(1);
    expect(at([busy, missed, s112], 3, 20)).toBe(1);
    expect(at([busy, missed, s112], 3, -1)).toBeNull();
    expect(at([busy, missed, { ...s112, calledAt: item.createdAt }], 3)).toBeNull();
    expect(at([busy, { ...missed, result: undefined }, s112], 2)).toBeNull(); // önce sıradaki yakın
    expect(at([{ ...busy, reopenedAt: item.createdAt }, missed, s112], 3)).toBeNull(); // bir kez denendi
    expect(busyBefore112(null, 'CONTACT_CHAIN', undefined)).toBeNull();
  });

  it('kart: 112 adımının üstünde kim olduğuyla öneri, satırda düğme; başkasının olayında yok', () => {
    const d = detail({}, [busy, missed, s112]);
    const h = plain(render(d));
    expect(h).toContain("Hattı meşgul çıkan adım: 1. yakını ara · Kızı Zeynep. 112'den önce yeniden arayın.");
    expect(h.match(/Yeniden ara</g)).toHaveLength(2);
    expect(h.indexOf('retry-busy')).toBeLessThan(h.indexOf('step-actions'));
    expect(render(d, { me: 'baskasi' })).not.toContain('Yeniden ara<');
    const tried = render(detail({}, [{ ...busy, reopenedAt: item.createdAt }, missed, s112]));
    expect(tried).not.toContain('retry-busy');
    expect(tried).toContain('Yeniden ara<');
  });
});

describe('T-113 yinelenen alarm', () => {
  it('kartta sayı; 0 ve eski API (alan yok) sessiz', () => {
    expect(render(detail(), { item: { ...item, repeatCount: 2 } })).toContain('Yinelenen alarm: 2');
    expect(render(detail(), { item: { ...item, repeatCount: 0 } })).not.toContain('Yinelenen');
    expect(render(detail())).not.toContain('Yinelenen');
  });
});

describe('sıradaki iş tek büyük düğmedir', () => {
  const main = (html: string) => /class="main-action"><button[^>]*>([^<]*?) </.exec(html)?.[1];
  const device = step(1, { target: 'WATCH', label: 'O-STEP-WATCH' });
  it('aramadan önce "Ara", aradıktan sonra "Ulaşıldı"; sonuç düğmeleri her zaman var', () => {
    const before = render(detail({}, [device]));
    expect(main(before)).toBe(t('O-UI-CALL'));
    const after = render(detail({}, [{ ...device, calledAt: item.createdAt }]));
    expect(main(after)).toBe(t('O-RES-REACHED'));
    expect(after).toContain(t('O-UI-CALL-AGAIN'));
    for (const html of [before, after])
      for (const r of ['REACHED', 'NO_ANSWER', 'BUSY', 'WRONG_NUMBER', 'SILENT', 'SKIPPED'])
        expect(html.split(`>${t(`O-RES-${r}`)} <kbd>`), r).toHaveLength(2); // bir kez
  });
  it('kayıtlı kişisi olmayan yakın adımında "Atla"; eski API ve başkasının olayında eksik sayılmaz', () => {
    const personFlags = { noAddress: false, noContacts: true, outOfProvince: false, city: null, directNumber: null };
    const none = render(detail({ personFlags }));
    expect(main(none)).toBe(t('O-RES-SKIPPED'));
    expect(none).toContain(t('O-UI-STEP-MISSING'));
    const party = { name: 'Zeynep', relation: null, hasKey: false, arrivalMin: null };
    expect(main(render(detail({ personFlags }, [step(1, { party })])))).toBe(t('O-UI-CALL'));
    expect(main(render(detail()))).toBe(t('O-UI-CALL'));
    expect(render(detail({ personFlags }), { me: 'other' })).not.toContain(t('O-UI-STEP-MISSING'));
  });
  it('112 adımında "112\'ye aktar" yok, masa hattı uyarısı var', () => {
    const s112 = step(1, { kind: 'CALL_112', target: 'EMERGENCY', label: 'O-STEP-112', script: 'O-SCRIPT-112' });
    const html = render(detail({}, [s112]));
    expect(html).not.toContain('Ctrl+1');
    expect(html).toContain('masadaki sabit hattan');
    expect(main(html)).toBe(t('O-CALL-112-DONE'));
    expect(render(detail())).toContain('Ctrl+1');
    // 112 arandıktan sonra sunucu ikinci aktarımı reddeder (O-ERR-NO-112-SHORTCUT).
    const called = detail();
    called.event.state = 'DISPATCH';
    expect(render(called)).not.toContain('Ctrl+1');
  });
  it('değerlendirmede sonuç düğmeleri kalkar, dokunmatikte de geri dönülür', () => {
    const html = render(detail(), { mode: 'assess' });
    expect(html).not.toContain('main-action');
    expect(html).toContain(`>${t('O-UI-CANCEL')} `);
  });
});

describe('kart masaüstünde yalnız sıradaki işi gösterir', () => {
  it('not, düğmeler, konum ve eksik kayıt kartın dışındadır', () => {
    const d = detail({
      personFlags: { noAddress: true, noContacts: false, outOfProvince: false, city: null, directNumber: null },
      location: { state: 'HOME', distanceM: 10, accuracyM: 12, ageMin: 0, lat: 41, lon: 29 },
    });
    const desktop = render(d, { layout: 'desktop' });
    for (const x of ['id="note"', 'event-actions', 'data-testid="location"', 'data-testid="missing"']) {
      expect(desktop, x).not.toContain(x);
      expect(render(d), x).toContain(x);
    }
  });
});

describe('112 sınırı', () => {
  const at = (iso: string) => render(detail({ ladder: { call112DeadlineAt: iso } as EventWithChain['ladder'] }));
  it('kalan süre ve çizgi; geçince ne yapılacağı yazar', () => {
    const html = at('2026-12-01T10:07:00Z');
    expect(html).toContain('<strong>2:00</strong>');
    expect(html.match(/<i class=/g)).toHaveLength(61);
    expect(html).not.toContain('deadline-passed-note');
    const late = at('2026-12-01T10:04:30Z');
    expect(late).toContain('<strong>−0:30</strong>');
    expect(late).toContain('deadline-passed-note');
    expect(render(detail())).not.toContain('class="ticks"');
  });
});

describe('aileye ulaşmayan bildirim, yakını olmayan kişide', () => {
  it('"yakınları arayın" denmez', () => {
    const d = detail({
      personFlags: { noAddress: false, noContacts: true, outOfProvince: false, city: null, directNumber: null },
    });
    d.event.familyUnreachableAt = item.createdAt;
    expect(render(d)).toContain(t('O-NOTE-FAMILY-UNREACHABLE-ALONE'));
    expect(render(d)).not.toContain(t('O-NOTE-FAMILY-UNREACHABLE'));
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { EventState } from '@yanimda/contracts';
import catalog from '@yanimda/messages/tr.json';
import { describe, expect, it } from 'vitest';

import { ApiError, type EventRecord, type QueueItem } from './api';
import { t } from './i18n';
import { commandFor, type KeyInput } from './keys';
import { deadline112LeftSec, isDeviceStep, resultCode, systemReason } from './ladder';
import {
  canTakeOver,
  heldBy,
  keepSelection,
  newOffer,
  offerFor,
  queueReducer,
  stateLabel,
  waitingAlarms,
} from './queue';
import { clock, slaOf } from './sla';
import { viewportOf } from './viewport';

/** Sunucu, yürütülen olayda her zaman kilit süresi verir; null, kilidin düştüğünü söyler (T-113). */
const LOCK = '2027-01-01T00:00:00Z';
const item = (id: string, priority: number, createdAt: string, state = 'OPERATOR_QUEUE'): QueueItem =>
  ({
    eventId: id,
    type: 'SOS',
    priority,
    state,
    createdAt,
    escalatedAt: createdAt,
    lockedBy: null,
    lockUntil: null,
    isTest: false,
    person: null,
  }) as QueueItem;

describe('canlı kuyruk', () => {
  const a = item('a', 2, '2026-11-09T10:00:00Z');
  const b = item('b', 1, '2026-11-09T10:05:00Z');
  const c = item('c', 1, '2026-11-09T10:01:00Z');
  it('snapshot öncelik → yaş sıralar', () => {
    expect(queueReducer({ items: [] }, { type: 'snapshot', items: [a, b, c] }).items.map((i) => i.eventId)).toEqual([
      'c',
      'b',
      'a',
    ]);
  });
  it('upsert: yeni bekleyen olay "arrived", güncelleme değil; remove', () => {
    let s = queueReducer({ items: [] }, { type: 'snapshot', items: [a] });
    s = queueReducer(s, { type: 'upsert', item: b });
    expect(s.arrived?.eventId).toBe('b');
    s = queueReducer(s, {
      type: 'upsert',
      item: { ...b, lockedBy: 'op', lockUntil: LOCK, state: 'OPERATOR_ASSIGNED' },
    });
    expect(s.arrived).toBeUndefined();
    expect(s.items.find((i) => i.eventId === 'b')?.lockedBy).toBe('op');
    expect(queueReducer(s, { type: 'remove', eventId: 'b' }).items.map((i) => i.eventId)).toEqual(['a']);
  });
  it('mevcut olaya yeni alarm veya öncelik yükselmesi de "arrived" (ses + uyarı); alarm türü taşınır', () => {
    let s = queueReducer({ items: [] }, { type: 'snapshot', items: [a, { ...b, priority: 4, type: 'CALLBACK' }] });
    s = queueReducer(s, { type: 'upsert', item: { ...b, priority: 1, type: 'SOS' } });
    expect(s.arrived?.eventId).toBe('b'); // kuyruktaki P4 olay SOS'a yükseldi
    s = queueReducer(s, { type: 'upsert', item: { ...b, state: 'CONTACT_CHAIN', lockedBy: 'op', lockUntil: LOCK } });
    expect(s.arrived).toBeUndefined();
    s = queueReducer(s, {
      type: 'upsert',
      item: { ...b, state: 'CONTACT_CHAIN', lockedBy: 'op', lockUntil: LOCK },
      alarm: 'FALL',
    });
    expect(s.arrived?.eventId).toBe('b');
    expect(s.alarm).toBe('FALL');
  });
  it('T-113: olaya canlı gelen alarmlar sayılır; başka olayın alarmı ve yenilenen liste sayıyı bozmaz, kapanınca silinir', () => {
    const up = (item: QueueItem, alarm?: string) => ({ type: 'upsert' as const, item, ...(alarm ? { alarm } : {}) });
    let s = queueReducer({ items: [] }, { type: 'snapshot', items: [a, b] });
    expect(s.alarms).toBeUndefined();
    s = queueReducer(s, up(b, 'SOS'));
    s = queueReducer(s, up(a, 'FALL'));
    s = queueReducer(s, up(b, 'HELP_ASKED'));
    s = queueReducer(s, up(b)); // alarmsız güncelleme
    s = queueReducer(s, { type: 'snapshot', items: [a, b] });
    expect(s.alarms).toEqual({ b: { n: 2, type: 'HELP_ASKED' }, a: { n: 1, type: 'FALL' } });
    expect(queueReducer(s, { type: 'remove', eventId: 'b' }).alarms).toEqual({ a: { n: 1, type: 'FALL' } });
    expect(queueReducer(s, { type: 'snapshot', items: [b] }).alarms).toEqual({ b: { n: 2, type: 'HELP_ASKED' } });
  });
  it('T-101: kopukken gelen olay (snapshot) ve kuyruğa geri dönen olay da "arrived"; değişmeyen liste sessiz', () => {
    let s = queueReducer({ items: [] }, { type: 'snapshot', items: [a] });
    expect(s.arrived?.eventId).toBe('a');
    s = queueReducer(s, { type: 'snapshot', items: [a, b, c] });
    expect(s.arrived?.eventId).toBe('c'); // en acil yeni olay
    s = queueReducer(s, { type: 'snapshot', items: [a, b, c] });
    expect(s.arrived).toBeUndefined();
    const taken = { ...b, state: 'OPERATOR_ASSIGNED', lockedBy: 'op', lockUntil: LOCK } as QueueItem;
    s = queueReducer(s, { type: 'upsert', item: taken });
    expect(s.arrived).toBeUndefined();
    s = queueReducer(s, { type: 'upsert', item: b }); // kilit düştü, kuyruğa döndü
    expect(s.arrived?.eventId).toBe('b');
  });
  it('T-101 bekleyen alarm: sahipsiz P1/P2 üstlenilene kadar; P3, test ve başkasının olayı çalmaz; bana teklif çalar', () => {
    const now = Date.parse('2026-11-09T10:06:00Z');
    const held = { ...c, state: 'CONTACT_CHAIN', lockedBy: 'op', lockUntil: LOCK } as QueueItem;
    const ringing = (xs: QueueItem[], me: string, at: number) => waitingAlarms(xs, me, at)[0] ?? null;
    expect(ringing([held, b, a], 'me', now)?.eventId).toBe('b');
    expect(ringing([held], 'me', now)).toBeNull();
    expect(ringing([{ ...a, priority: 3 }], 'me', now)).toBeNull();
    expect(ringing([{ ...b, isTest: true }], 'me', now)).toBeNull();
    const offer = {
      ...b,
      state: 'OPERATOR_ASSIGNED',
      lockedBy: 'me',
      lockUntil: LOCK,
      offerUntil: '2026-11-09T10:06:10Z',
    } as QueueItem;
    expect(ringing([offer], 'me', now)?.eventId).toBe('b');
    expect(ringing([offer], 'diger', now)).toBeNull();
  });
  it('seçim korunur; seçili düşerse aynı sıradaki olaya geçer', () => {
    expect(keepSelection([c, b, a], [c, b, a], 'b')).toBe('b');
    expect(keepSelection([c, b, a], [c, a], 'b')).toBe('a');
    expect(keepSelection([c, b, a], [c], 'a')).toBe('c');
    expect(keepSelection([], [c], null)).toBe('c');
    expect(keepSelection([c], [], 'c')).toBeNull();
  });
});

describe('otomatik atama (0039)', () => {
  const now = Date.parse('2026-11-13T10:00:00Z');
  const offered = (until: string, by = 'me'): QueueItem => ({
    ...item('x', 1, '2026-11-13T09:59:00Z', 'OPERATOR_ASSIGNED'),
    lockedBy: by,
    offerUntil: until,
  });
  it('offerFor: bana atanmış, kabul bekliyor ve süre dolmamış', () => {
    expect(offerFor(offered('2026-11-13T10:00:15Z'), 'me', now)).toBe(true);
    expect(offerFor(offered('2026-11-13T09:59:59Z'), 'me', now)).toBe(false); // süre doldu
    expect(offerFor(offered('2026-11-13T10:00:15Z', 'other'), 'me', now)).toBe(false);
    expect(offerFor({ ...offered('2026-11-13T10:00:15Z'), offerUntil: null }, 'me', now)).toBe(false); // kabul edildi
  });
  it('stateLabel: kabul bekleyen teklif "Teklif edildi", kabul edilen ya da süresi dolan "Üstlenildi"', () => {
    expect(stateLabel(offered('2026-11-13T10:00:15Z'), now)).toBe('O-UI-STATE-OFFERED');
    expect(stateLabel(offered('2026-11-13T10:00:15Z', 'other'), now)).toBe('O-UI-STATE-OFFERED');
    expect(stateLabel({ ...offered('2026-11-13T10:00:15Z'), offerUntil: null }, now)).toBe('O-STATE-OPERATOR_ASSIGNED');
    expect(stateLabel(offered('2026-11-13T09:59:59Z'), now)).toBe('O-STATE-OPERATOR_ASSIGNED');
    expect(stateLabel({ state: 'OPERATOR_QUEUE', offerUntil: '2026-11-13T10:00:15Z' }, now)).toBe(
      'O-STATE-OPERATOR_QUEUE',
    );
    expect(catalog['O-UI-STATE-OFFERED']?.text).toBe('Teklif edildi');
  });
  it('newOffer: yalnız bu güncellemede gelen atama; aynı teklif tekrar seçtirmez, yeni teklif seçtirir', () => {
    const a = item('a', 1, '2026-11-13T09:58:00Z');
    const o = offered('2026-11-13T10:00:15Z');
    expect(newOffer([a], [a, o], 'me')?.eventId).toBe('x');
    expect(newOffer([a, o], [a, o], 'me')).toBeNull();
    expect(newOffer([a, o], [a, { ...o, offerUntil: '2026-11-13T10:05:00Z' }], 'me')?.eventId).toBe('x');
    expect(newOffer([a], [a, offered('2026-11-13T10:00:15Z', 'other')], 'me')).toBeNull();
  });
  it.each(['CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH'] as const)(
    'T-113 teyitli olayın devri (%s): durum değişmez ama tekliftir; çalar, açılır, kabul edilmeden benim sayılmaz',
    (state) => {
      const lockUntil = '2026-11-13T10:01:30Z';
      const before = { ...item('x', 1, '2026-11-13T09:59:00Z', state), lockedBy: 'opA', lockUntil };
      const o = { ...offered('2026-11-13T10:00:15Z'), state, lockUntil } as QueueItem;
      expect(offerFor(o, 'me', now)).toBe(true);
      expect(newOffer([before], [o], 'me')?.eventId).toBe('x');
      expect(waitingAlarms([o], 'me', now)).toHaveLength(1);
      expect(heldBy([o], 'me', now)).toEqual([]); // kalp atışı kabul edilmemiş olayı tutmasın
      expect(offerFor({ ...o, offerUntil: null }, 'me', now)).toBe(false);
      expect(stateLabel(o, now)).toBe(`O-STATE-${state}`); // 112 arandığı rozette kalır; teklifi bant söyler
    },
  );
});

describe('SLA sayaçları', () => {
  const now = Date.parse('2026-11-09T10:00:30Z');
  it('olay yaşı ve üstlenmeye kalan (10 sn)', () => {
    const s = slaOf(item('a', 1, '2026-11-09T10:00:00Z'), null, undefined, now);
    expect(s.ageSec).toBe(30);
    expect(s.claimLeftSec).toBe(-20);
  });
  it('üstlenince ilk aramaya kalan (20 sn); arandıysa yok', () => {
    const ev = {
      state: 'OPERATOR_ASSIGNED',
      transitions: [{ to: 'OPERATOR_ASSIGNED', at: '2026-11-09T10:00:25Z', actorKind: 'OPERATOR' }],
    } as unknown as EventRecord;
    const it2 = item('a', 1, '2026-11-09T10:00:00Z', 'OPERATOR_ASSIGNED');
    expect(slaOf(it2, ev, undefined, now)).toEqual({ ageSec: 30, firstCallLeftSec: 15 });
    expect(slaOf(it2, ev, '2026-11-09T10:00:28Z', now).firstCallLeftSec).toBeUndefined();
  });
  it("M-20: üstlenilmiş TEST olayı SOS'a yükselince ilk arama süresi yükseltme anından sayılır", () => {
    const ev = {
      state: 'OPERATOR_ASSIGNED',
      escalatedAt: '2026-11-09T10:00:20Z', // yükseltme anı (sunucu SLA saatini yeniden başlattı)
      transitions: [{ to: 'OPERATOR_ASSIGNED', at: '2026-11-09T09:30:00Z', actorKind: 'OPERATOR' }],
    } as unknown as EventRecord;
    const it2 = item('a', 1, '2026-11-09T09:29:00Z', 'OPERATOR_ASSIGNED');
    expect(slaOf(it2, ev, undefined, now).firstCallLeftSec).toBe(10);
  });
  it('saat biçimi', () => {
    expect(clock(75)).toBe('1:15');
    expect(clock(-3)).toBe('−0:03');
    expect(clock(-0.4)).toBe('0:00');
    expect(clock(3725)).toBe('1:02:05');
  });
});

describe('klavye (E-10)', () => {
  const k = (key: string, o: Partial<KeyInput> = {}): KeyInput => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    editing: false,
    ...o,
  });
  it('Enter üstlen, A ara, 1–5 sonuç, N not, C kapat, Ctrl+1 112', () => {
    expect(commandFor(k('Enter'), 'normal')).toEqual({ kind: 'claim' });
    expect(commandFor(k('a'), 'normal')).toEqual({ kind: 'call' });
    expect(commandFor(k('1'), 'normal')).toEqual({ kind: 'result', result: 'REACHED' });
    expect(commandFor(k('2'), 'normal')).toEqual({ kind: 'result', result: 'NO_ANSWER' });
    expect(commandFor(k('3'), 'normal')).toEqual({ kind: 'result', result: 'BUSY' });
    expect(commandFor(k('4'), 'normal')).toEqual({ kind: 'result', result: 'WRONG_NUMBER' });
    expect(commandFor(k('5'), 'normal')).toEqual({ kind: 'skip' });
    expect(commandFor(k('6'), 'normal')).toEqual({ kind: 'result', result: 'SILENT' }); // T-087
    expect(commandFor(k('N'), 'normal')).toEqual({ kind: 'note' });
    expect(commandFor(k('c'), 'normal')).toEqual({ kind: 'close' });
    expect(commandFor(k('1', { ctrlKey: true }), 'normal')).toEqual({ kind: 'escalate' });
    expect(commandFor(k('1', { metaKey: true }), 'normal')).toEqual({ kind: 'escalate' });
  });
  it('ulaşıldı sonrası 1 iyi / 2 acil / 3 devam', () => {
    expect(commandFor(k('1'), 'assess')).toEqual({ kind: 'assess', assessment: 'OK' });
    expect(commandFor(k('2'), 'assess')).toEqual({ kind: 'assess', assessment: 'EMERGENCY' });
    expect(commandFor(k('3'), 'assess')).toEqual({ kind: 'assess', assessment: 'CONTINUE' });
    expect(commandFor(k('a'), 'assess')).toBeNull();
  });
  it('metin yazarken kısayol yok (Esc ve Ctrl+1 hariç); diyalogda yok', () => {
    expect(commandFor(k('a', { editing: true }), 'normal')).toBeNull();
    expect(commandFor(k('Escape', { editing: true }), 'normal')).toEqual({ kind: 'escape' });
    expect(commandFor(k('1', { ctrlKey: true, editing: true }), 'normal')).toEqual({ kind: 'escalate' });
    expect(commandFor(k('Enter'), 'close')).toBeNull();
  });
});

describe('katalog', () => {
  it('değişken doldurur; eksik alan "bilinmiyor"', () => {
    expect(t('O-STEP-CONTACT', { n: 2 })).toBe('2. yakını ara');
    expect(t('O-SCRIPT-112', { type: 'Düşme', name: 'A', age: 80 })).toContain('Adres: bilinmiyor');
  });
  it('konsol kaynaklarında kullanılan her O-* kodu katalogda', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory()
          ? files(join(dir, d.name))
          : /\.tsx?$/.test(d.name) && !d.name.endsWith('.test.ts')
            ? [join(dir, d.name)]
            : [],
      );
    const used = new Set<string>();
    for (const f of files(join(__dirname, '..')))
      for (const m of readFileSync(f, 'utf8').matchAll(/'(O-[A-Z0-9-]+)'/g)) used.add(m[1]!);
    const missing = [...used].filter((c) => !(c in catalog));
    expect(missing).toEqual([]);
    expect(used.size).toBeGreaterThan(30);
  });
  it('dinamik kodlar (tip, durum, sonuç) katalogda', () => {
    const types = [
      'SOS',
      'FALL',
      'INACTIVITY',
      'CALLBACK',
      'WATCH_OFF',
      'BATTERY_LOW',
      'BATTERY_DEAD',
      'CONNECTION_LOST',
      'ROUTINE_DEVIATION',
      'HEART_ANOMALY',
      'TEST',
      'FOLLOW_UP',
      'COVERAGE_GAP',
      'WELFARE_CHECK',
    ];
    // Vaka dosyası (Admin) her geçişi gösterir: EventState'in tamamı (CREATED dahil).
    const states: EventState[] = [
      'CREATED',
      'DEVICE_PROMPT',
      'CANCELLED_BY_USER',
      'ESCALATED',
      'OPERATOR_QUEUE',
      'OPERATOR_ASSIGNED',
      'CONTACT_CHAIN',
      'CONFIRMED_OK',
      'CONFIRMED_EMERGENCY',
      'DISPATCH',
      'FOLLOW_UP',
      'CLOSED',
    ];
    // Prosedür paketindeki her adım türü vaka dosyasında ve arama listesinde O-UI-ADM-PARTY-* ile görünür.
    const procedures = readFileSync(join(__dirname, '../../../../packages/rules/procedures.tr.yaml'), 'utf8');
    const parties = [...new Set([...procedures.matchAll(/\b(CALL_[A-Z0-9_]+|NOTIFY_[A-Z_]+)\b/g)].map((m) => m[1]!))];
    expect(parties.length).toBeGreaterThan(5);
    const codes = [
      ...types.map((x) => `O-TYPE-${x}`),
      ...states.map((x) => `O-STATE-${x}`),
      ...parties.map((x) => `O-UI-ADM-PARTY-${x}`),
      ...['OK', 'EMERGENCY'].map((x) => `O-ASSESS-${x}`),
      ...(['REACHED', 'NO_ANSWER', 'BUSY', 'WRONG_NUMBER', 'SKIPPED', 'SILENT', 'OFFLINE_SKIPPED'] as const).map(
        resultCode,
      ),
      ...['O-SKIP-AWAY', 'O-SKIP-IMPAIRED', 'O-SKIP-NO-KEY-HOLDER', 'O-UI-CORROBORATED', 'O-SCRIPT-APPLE-112'],
      ...['OK', 'EMERGENCY', 'FALSE_ALARM', 'TEST', 'UNREACHABLE'].map((x) => `O-OUT-${x}`),
    ];
    expect(codes.filter((c) => !(c in catalog))).toEqual([]);
  });
  it('eğitim modu hataları katalogdan (ApiError içinde düz metin yok)', () => {
    const src = readFileSync(join(__dirname, 'training.ts'), 'utf8');
    const literal = [...src.matchAll(/new ApiError\(\d+, '([^']*)'/g)].map((m) => m[1]);
    expect(literal).toEqual([]);
    expect(src).toMatch(/new ApiError\(\d+, t\('O-TRAIN-/);
  });
});

describe('API hatası (M-2)', () => {
  it('katalog kodu varsa metin konsol kataloğundan; yer tutuculu veya bilinmeyen kodda sunucu detail', () => {
    const e = new ApiError(404, 'Kişi bulunamadı', 'F-ERR-PERSON-NOT-FOUND');
    expect(e.message).toBe(t('F-ERR-PERSON-NOT-FOUND'));
    expect(e.detail).toBe('Kişi bulunamadı');
    expect(e.code).toBe('F-ERR-PERSON-NOT-FOUND');
    expect(new ApiError(400, 'days 1–30 arası tam sayı olmalı', 'A-ERR-FIELD-RANGE').message).toBe(
      'days 1–30 arası tam sayı olmalı',
    );
    expect(new ApiError(500, 'x', 'Z-YOK').message).toBe('x');
    expect(new ApiError(409, 'Başka operatör üstlendi').message).toBe('Başka operatör üstlendi');
  });
});

describe('T-087/T-088 merdiven', () => {
  const at = '2026-11-11T10:03:00.000Z';
  const now = Date.parse('2026-11-11T10:00:00.000Z');
  it('112 son sınırı geri sayımı: kalan / geçti; teyitli iyi, 112 arandı ve sınırsız olayda yok', () => {
    expect(deadline112LeftSec({ call112DeadlineAt: at }, 'OPERATOR_QUEUE', now)).toBe(180);
    expect(deadline112LeftSec({ call112DeadlineAt: at }, 'CONTACT_CHAIN', now + 200_000)).toBe(-20);
    expect(deadline112LeftSec({ call112DeadlineAt: at }, 'CONFIRMED_EMERGENCY', now)).toBe(180);
    expect(deadline112LeftSec({ call112DeadlineAt: at }, 'CONFIRMED_OK', now)).toBeUndefined();
    expect(deadline112LeftSec({ call112DeadlineAt: at }, 'DISPATCH', now)).toBeUndefined();
    expect(deadline112LeftSec({ call112DeadlineAt: null }, 'OPERATOR_QUEUE', now)).toBeUndefined();
    expect(deadline112LeftSec(undefined, 'OPERATOR_QUEUE', now)).toBeUndefined();
    expect(t('O-UI-112-DEADLINE', { time: clock(180) })).toBe('112 son sınırı: 3:00');
  });
  it('sonuç ve sistem gerekçesi etiketleri; sessiz sonuç yalnız cihaz adımında', () => {
    expect(t(resultCode('OFFLINE_SKIPPED'))).toBe('Çevrimdışı, atlandı');
    expect(t(resultCode('SKIPPED'))).toBe('Atlandı'); // düğmede "Atla", biten adımda "Atlandı"
    expect(systemReason('O-SKIP-AWAY')).toBe('O-SKIP-AWAY');
    expect(systemReason('saat çevrimdışı')).toBeNull(); // operatörün serbest metni
    expect(systemReason('O-YOK-BOYLE')).toBeNull();
    expect(isDeviceStep({ target: 'VOICE_DEVICE' })).toBe(true);
    expect(isDeviceStep({ target: 'CONTACT' })).toBe(false);
    expect(t('O-UI-CORROBORATED', { n: 2 })).toBe('2 cihaz doğruladı');
  });
});

describe('devralma (inceleme bulgusu 2)', () => {
  const held = (state: string, lockedBy: string | null, lockUntil: string | null) =>
    ({ ...item('e', 1, '2026-11-10T10:00:00Z', state), lockedBy, lockUntil }) as QueueItem;
  const now = Date.parse('2026-11-10T10:10:00Z');

  it('kilidi dolmuş başka operatördeki (teyitli dahil) olay devralınır', () => {
    expect(canTakeOver(held('CONFIRMED_EMERGENCY', 'op-1', '2026-11-10T10:05:00Z'), 'op-2', now)).toBe(true);
    expect(canTakeOver(held('CONFIRMED_OK', null, null), 'op-2', now)).toBe(true); // amir bıraktı
  });

  it('kilidi taze, benim veya kuyruktaki olay devralınmaz', () => {
    expect(canTakeOver(held('CONTACT_CHAIN', 'op-1', '2026-11-10T10:12:00Z'), 'op-2', now)).toBe(false);
    expect(canTakeOver(held('CONTACT_CHAIN', 'op-2', '2026-11-10T10:05:00Z'), 'op-2', now)).toBe(false);
    expect(canTakeOver(held('OPERATOR_QUEUE', null, null), 'op-2', now)).toBe(false);
  });
});

describe('duyarlı düzen eşikleri', () => {
  it('telefon < 768 ≤ tablet < 1280 ≤ masaüstü', () => {
    expect([320, 390, 767, 768, 820, 1279, 1280, 1920].map(viewportOf)).toEqual([
      'phone',
      'phone',
      'phone',
      'tablet',
      'tablet',
      'tablet',
      'desktop',
      'desktop',
    ]);
  });
});

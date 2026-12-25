import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ApiError, type DispatchScript, type StepView } from '../lib/api';
import { type CloseFacts, closeFacts, closeNeedsReason, suggestedSummary } from '../lib/card';
import { action, t } from '../lib/i18n';
import { commandFor } from '../lib/keys';
import { EscalateDialog, HandoverDialog, LogoutDialog } from './Dialogs';
import { splitStages } from './Dispatch';
import { ClosePanel, ScriptPanel } from './Panels';

/** T-108: 112 metni ve gerekçesi, 112 aşamaları, devir, çıkış, kapanış özeti. */
const noop = () => undefined;
const step = { n: 4, kind: 'CALL_112', target: null, script: 'O-SCRIPT-112' } as unknown as StepView;

describe('112 metni', () => {
  const script = (x: Partial<DispatchScript>) =>
    renderToStaticMarkup(
      createElement(ScriptPanel, {
        step,
        vars: {},
        dispatch: { kind: 'dispatch112', code: 'O-SCRIPT-112', fields: {}, text: 'tek metin', ...x } as DispatchScript,
        onRead: noop,
      }),
    );
  it('satırlar sırayla; eski API’de tek metin; kopyala düğmesi yok', () => {
    const html = script({
      lines: [
        { key: 'address', text: 'Adres: A' },
        { key: 'complaint', text: 'Şikâyet: B' },
      ],
    });
    expect(html.indexOf('Adres: A')).toBeLessThan(html.indexOf('Şikâyet: B'));
    expect(html).not.toContain('tek metin');
    expect(html.match(/<button/g)).toHaveLength(1); // yalnız "Okundu"
    expect(script({})).toContain('tek metin');
    expect(script({ lines: [] })).toContain('tek metin');
  });
  it('gerekçe üç seçenekten biri; seçilmeden gönderilemez', () => {
    const html = renderToStaticMarkup(createElement(EscalateDialog, { busy: false, onSubmit: noop, onCancel: noop }));
    for (const r of ['UNREACHABLE', 'EMERGENCY_CONFIRMED', 'CONTACT_REQUESTED'])
      expect(html).toContain(t(`O-UI-112-REASON-${r}`));
    expect(html).toMatch(/type="submit" class="danger" disabled=""/);
  });
  it('dört zorunlu aşama önde, ötekiler "diğer"de', () => {
    expect(splitStages('NOTIFIED')).toEqual({
      main: ['ON_SCENE', 'AT_HOSPITAL', 'COMPLETED'],
      other: ['ACCEPTED', 'EN_ROUTE', 'TRANSPORTING', 'CANCELLED'],
    });
    expect(splitStages('COMPLETED')).toEqual({ main: [], other: [] });
  });
});

describe('devir ve çıkış', () => {
  it('varsayılan kuyruk; not zorunlu; operatörler yalnız verildiyse', () => {
    const html = (targets: { id: string; name: string }[]) =>
      renderToStaticMarkup(createElement(HandoverDialog, { busy: false, targets, onSubmit: noop, onCancel: noop }));
    expect(html([])).toContain(t('O-UI-HANDOVER-QUEUE'));
    expect(html([]).match(/<option/g)).toHaveLength(1);
    expect(html([{ id: 'o2', name: 'Zehra' }])).toContain('Zehra');
    expect(html([])).toMatch(new RegExp(`disabled=""[^>]*>${action('O-UI-HANDOVER')}`));
  });
  it('çıkış penceresi eldeki olayları gösterir', () => {
    const html = renderToStaticMarkup(
      createElement(LogoutDialog, {
        busy: false,
        events: [{ id: 'e1', label: 'SOS · Ayşe K.' }],
        onRelease: noop,
        onCancel: noop,
      }),
    );
    expect(html).toContain(t('O-UI-LOGOUT-HELD'));
    expect(html).toContain('SOS · Ayşe K.');
  });
  const plain = (h: string) => h.replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
  it('acil teyitli olay kuyruğun başına döner: kuyruk seçilebilir, 112 hatırlatılır, sahipsizlik onayı yok', () => {
    const h = plain(
      renderToStaticMarkup(
        createElement(HandoverDialog, { busy: false, targets: [], returns: 'front', onSubmit: noop, onCancel: noop }),
      ),
    );
    expect(h).toContain(t('O-UI-HANDOVER-QUEUE'));
    expect(h).toContain(t('O-UI-HANDOVER-EMERGENCY'));
    expect(h).not.toContain(t('O-UI-HANDOVER-ORPHAN-WARN'));
    expect(h).not.toContain(`>${t('O-UI-HANDOVER-ORPHAN')}<`);
    const out = plain(
      renderToStaticMarkup(
        createElement(LogoutDialog, {
          busy: false,
          events: [{ id: 'e1', label: 'SOS', returns: 'front' }],
          onRelease: noop,
          onCancel: noop,
        }),
      ),
    );
    expect(out).toContain(t('O-UI-LOGOUT-EMERGENCY'));
    expect(out).toContain(t('O-UI-HANDOVER-EMERGENCY'));
    expect(out).not.toContain('checkbox');
    expect(out).toContain(`>${t('O-UI-LOGOUT-RELEASE')}<`);
  });
  it('hedefte açık olay sayısı görünür; bilinmiyorsa yalnız ad', () => {
    const targets = [
      { id: 'o2', name: 'Zehra', openEvents: 1 },
      { id: 'o3', name: 'Can' },
    ];
    const h = renderToStaticMarkup(
      createElement(HandoverDialog, { busy: false, targets, onSubmit: noop, onCancel: noop }),
    );
    expect(h).toContain(`>${t('O-UI-HANDOVER-TARGET', { name: 'Zehra', n: 1 })}<`);
    expect(h).toContain('>Can<');
  });
  it('112 süreci ve "iyi" teyidi kuyruğa dönmez: müsait operatör varsa hedef zorunlu, yoksa sahipsiz bırakmak açıkça seçilir', () => {
    const html = (targets: { id: string; name: string }[]) =>
      renderToStaticMarkup(
        createElement(HandoverDialog, { busy: false, targets, returns: 'ownerless', onSubmit: noop, onCancel: noop }),
      );
    for (const h of [html([]), html([{ id: 'o2', name: 'Zehra' }])]) {
      expect(h).not.toContain(t('O-UI-HANDOVER-QUEUE'));
      expect(h).toContain(t('O-UI-HANDOVER-PICK'));
      expect(h.replaceAll('&#x27;', "'")).toContain(t('O-UI-HANDOVER-ORPHAN-WARN'));
    }
    expect(html([])).toContain(`>${t('O-UI-HANDOVER-ORPHAN')}<`);
    expect(html([{ id: 'o2', name: 'Zehra' }])).not.toContain(`>${t('O-UI-HANDOVER-ORPHAN')}<`);
  });
  it('çıkışta kuyruğa dönmeyen olay: sahipsiz kalacağı yazar ve ayrıca onay ister', () => {
    const html = (returns: 'queue' | 'ownerless') =>
      renderToStaticMarkup(
        createElement(LogoutDialog, {
          busy: false,
          events: [{ id: 'e1', label: 'SOS', returns }],
          onRelease: noop,
          onCancel: noop,
        }),
      );
    expect(html('ownerless')).toContain(t('O-UI-LOGOUT-ORPHAN-ACK'));
    expect(html('ownerless')).toContain(t('O-UI-LOGOUT-RELEASE-ORPHAN'));
    expect(html('queue')).not.toContain('checkbox');
    expect(html('queue')).toContain(t('O-UI-LOGOUT-RELEASE'));
  });
  it('kısayollar: D devret, değerlendirmede E / H', () => {
    const k = (key: string) => ({ key, ctrlKey: false, metaKey: false, altKey: false, editing: false });
    expect(commandFor(k('d'), 'normal')).toEqual({ kind: 'handover' });
    expect(commandFor(k('e'), 'assess')).toEqual({ kind: 'withPerson', value: true });
    expect(commandFor(k('h'), 'assess')).toEqual({ kind: 'withPerson', value: false });
    expect(commandFor(k('e'), 'normal')).toBeNull();
  });
});

describe('kapanış', () => {
  const real = { reached: false, priority: 1, isTest: false };
  it('gerekçe: gerçek P1/P2, kişiyle görüşülmeden "iyi" ya da "yanlış alarm"', () => {
    expect(closeNeedsReason('OK', real)).toBe(true);
    expect(closeNeedsReason('FALSE_ALARM', real)).toBe(true);
    expect(closeNeedsReason('OK', { ...real, reached: true })).toBe(false);
    expect(closeNeedsReason('OK', { ...real, priority: 3 })).toBe(false);
    expect(closeNeedsReason('OK', { ...real, isTest: true })).toBe(false);
    expect(closeNeedsReason('UNREACHABLE', real)).toBe(false);
    expect(closeNeedsReason(null, real)).toBe(false);
  });
  describe('aileye yanlış özet önerilmez (seçilebilenler: close-rules.test)', () => {
    const facts: CloseFacts = { reached: false, okConfirmed: false, kinReached: false, dispatched: false };
    const none = { ...facts, notified112: false };
    it('kimseye ulaşılmadıysa "yakınlarına haber verdik" seçili gelmez', () => {
      expect(suggestedSummary('UNREACHABLE', none)).toBe('');
      expect(suggestedSummary('UNREACHABLE', { ...none, kinReached: true })).toBe('F-SUM-UNREACHABLE');
      expect(suggestedSummary('UNREACHABLE', { ...none, kinReached: true, notified112: true })).toBe('F-SUM-112');
    });
    it('görüşülmediyse "yanlış alarm olduğunu doğruladık" seçili gelmez', () => {
      expect(suggestedSummary('FALSE_ALARM', { ...none, kinReached: true })).toBe(''); // yanında değil
      expect(suggestedSummary('FALSE_ALARM', { ...none, reached: true })).toBe('F-SUM-FALSE');
      expect(suggestedSummary('FALSE_ALARM', { ...none, okConfirmed: true })).toBe('F-SUM-FALSE');
    });
    it('"görüştük, iyi" yalnız teyitle; acil yalnız 112 arandıysa', () => {
      expect(suggestedSummary('OK', { ...none, reached: true })).toBe('');
      expect(suggestedSummary('OK', { ...none, okConfirmed: true })).toBe('F-SUM-OK');
      expect(suggestedSummary('EMERGENCY', { ...none, okConfirmed: true })).toBe('');
      expect(suggestedSummary('EMERGENCY', { ...none, dispatched: true })).toBe('F-SUM-112');
      expect(suggestedSummary(null, { ...none, okConfirmed: true })).toBe('');
    });
    const facts0 = facts;
    it('gerçekler adımlardan: ulaşılan yakın, yanındayken "iyi", 112 yakın sayılmaz', () => {
      const facts = (x: Partial<StepView>) =>
        closeFacts({ chain: { procedureVersion: 1, current: null, steps: [{ ...step, ...x } as StepView] } });
      const kin = { kind: 'CALL_CONTACT', target: 'CONTACT' } as const;
      expect(facts({ ...kin, result: 'NO_ANSWER' })).toEqual(facts0);
      expect(facts({ ...kin, result: 'REACHED', assessment: 'OK', withPerson: false })).toEqual({
        ...facts0,
        kinReached: true,
      });
      expect(facts({ ...kin, result: 'REACHED', assessment: 'OK', withPerson: true })).toMatchObject({
        reached: true,
        okConfirmed: true,
      });
      expect(facts({ kind: 'CALL_NEIGHBOR', target: 'NEIGHBOR', result: 'REACHED' }).kinReached).toBe(true);
      expect(facts({ kind: 'CALL_112', target: 'EMERGENCY', result: 'REACHED' }).kinReached).toBe(false);
      expect(facts({ kind: 'CALL_WATCH', target: 'WATCH', result: 'REACHED', assessment: 'OK' })).toEqual({
        ...facts0,
        reached: true,
        okConfirmed: true,
      });
      expect(closeFacts(null)).toEqual(facts0);
    });
  });
  const plain = (h: string) => h.replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
  it('pencere: tek sonuç seçili gelir; özet ve zorunlu gerekçe görünür, test olayında özet yok', () => {
    const panel = (x: Partial<Parameters<typeof ClosePanel>[0]>) =>
      renderToStaticMarkup(
        createElement(ClosePanel, {
          allowed: ['EMERGENCY'],
          initialNote: '',
          busy: false,
          facts: { reached: false, okConfirmed: false, kinReached: false, dispatched: false },
          called112: true,
          priority: 1,
          isTest: false,
          onSubmit: noop,
          onCancel: noop,
          ...x,
        }),
      );
    expect(panel({})).toContain(t('O-UI-SUM-112'));
    expect(panel({ isTest: true })).not.toContain('family-summary');
    // Doğru özet yoksa seçili gelen "gönderme"dir; aileye kendiliğinden bir şey gitmez.
    const alone = panel({ allowed: ['UNREACHABLE'], called112: false });
    expect(alone).toMatch(new RegExp(`<option value="" selected="">${t('O-UI-SUM-NONE')}`));
    expect(alone).toContain(t('O-UI-SUM-UNREACHABLE')); // sunucu kabul eder: operatör seçebilir
    const reason = panel({ allowed: ['FALSE_ALARM'] });
    expect(reason).toContain(t('O-UI-CLOSE-REASON'));
    expect(reason).toMatch(new RegExp(`disabled=""[^>]*>${action('O-UI-CLOSE')}`));
    // Neden istendiği yazılı ve alanla bağlı.
    expect(plain(reason)).toContain(t('O-UI-CLOSE-REASON-HINT'));
    expect(reason).toMatch(/<textarea[^>]*aria-describedby="close-note-why"/);
    expect(reason).not.toContain('aria-invalid');
    expect(panel({ allowed: ['UNREACHABLE'] })).not.toContain('close-note-why');
    // Sunucu yine de isterse (ör. öncelik bu arada yükseldi) alan zorunlu ve işaretli, metin pencerede.
    const refused = plain(
      panel({ allowed: ['OK'], priority: 3, error: new ApiError(400, 'x', 'O-ERR-CLOSE-REASON'), initialNote: 'a' }),
    );
    expect(refused).toMatch(/<textarea[^>]*aria-invalid="true"/);
    expect(refused).toMatch(/<textarea[^>]*required=""/);
    expect(refused).toContain(t('O-ERR-CLOSE-REASON'));
    const other = plain(panel({ error: new ApiError(400, 'x', 'O-ERR-SUMMARY-MISMATCH') }));
    expect(other).toContain(t('O-ERR-SUMMARY-MISMATCH'));
    expect(other).not.toContain('aria-invalid');
    // T-113: sunucu "bu arada yeni alarm geldi" derse tek seçenek bile seçili kalmaz; operatör yeniden karar verir.
    const since = plain(panel({ sources: 1, error: new ApiError(409, 'x', 'O-ERR-NEW-ALARM-SINCE') }));
    expect(since.match(/Bu sırada yeni alarm geldi/g)).toHaveLength(1);
    expect(since).not.toContain('checked=""');
    expect(since).toMatch(new RegExp(`disabled=""[^>]*>${action('O-UI-CLOSE')}`));
    expect(panel({ sources: 3, alarm: { n: 2, type: 'SOS' } })).not.toContain('close-new-alarm'); // açılıştan önceki alarm
    expect(panel({ allowed: ['FALSE_ALARM'], initialNote: 'komşu gördü, iyi' })).not.toMatch(
      new RegExp(`disabled=""[^>]*>${action('O-UI-CLOSE')}`),
    );
  });
});

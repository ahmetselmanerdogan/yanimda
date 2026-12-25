import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { DispatchScript, StepView } from '../lib/api';
import { closeFacts, closeNeedsReason, summaryChoices } from '../lib/card';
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
  it('teyitli olay kuyruğa dönmez: müsait operatör varsa hedef zorunlu, yoksa sahipsiz bırakmak açıkça seçilir', () => {
    const html = (targets: { id: string; name: string }[]) =>
      renderToStaticMarkup(
        createElement(HandoverDialog, { busy: false, targets, confirmed: true, onSubmit: noop, onCancel: noop }),
      );
    for (const h of [html([]), html([{ id: 'o2', name: 'Zehra' }])]) {
      expect(h).not.toContain(t('O-UI-HANDOVER-QUEUE'));
      expect(h).toContain(t('O-UI-HANDOVER-PICK'));
      expect(h.replaceAll('&#x27;', "'")).toContain(t('O-UI-HANDOVER-ORPHAN-WARN'));
    }
    expect(html([])).toContain(`>${t('O-UI-HANDOVER-ORPHAN')}<`);
    expect(html([{ id: 'o2', name: 'Zehra' }])).not.toContain(`>${t('O-UI-HANDOVER-ORPHAN')}<`);
  });
  it('çıkışta teyitli olay: sahipsiz kalacağı yazar ve ayrıca onay ister', () => {
    const html = (confirmed: boolean) =>
      renderToStaticMarkup(
        createElement(LogoutDialog, {
          busy: false,
          events: [{ id: 'e1', label: 'SOS', confirmed }],
          onRelease: noop,
          onCancel: noop,
        }),
      );
    expect(html(true)).toContain(t('O-UI-LOGOUT-ORPHAN-ACK'));
    expect(html(true)).toContain(t('O-UI-LOGOUT-RELEASE-ORPHAN'));
    expect(html(false)).not.toContain('checkbox');
    expect(html(false)).toContain(t('O-UI-LOGOUT-RELEASE'));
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
  describe('aileye yanlış özet önerilmez', () => {
    const none = { reached: false, okConfirmed: false, kinReached: false, notified112: false };
    it('kimseye ulaşılmadıysa "yakınlarına haber verdik" yok', () => {
      expect(summaryChoices('UNREACHABLE', none)).toEqual([]);
      expect(summaryChoices('UNREACHABLE', { ...none, kinReached: true })).toEqual(['F-SUM-UNREACHABLE']);
      expect(summaryChoices('UNREACHABLE', { ...none, notified112: true })).toEqual(['F-SUM-112']);
      expect(summaryChoices('UNREACHABLE', { ...none, notified112: true, kinReached: true })[0]).toBe('F-SUM-112');
    });
    it('kişiyle ya da yanındaki yakınıyla görüşülmediyse "yanlış alarm olduğunu doğruladık" yok', () => {
      expect(summaryChoices('FALSE_ALARM', none)).toEqual([]);
      expect(summaryChoices('FALSE_ALARM', { ...none, kinReached: true })).toEqual([]); // yanında değil
      expect(summaryChoices('FALSE_ALARM', { ...none, reached: true })).toEqual(['F-SUM-FALSE']);
      expect(summaryChoices('FALSE_ALARM', { ...none, okConfirmed: true })).toEqual(['F-SUM-FALSE', 'F-SUM-OK']);
    });
    it('"görüştük, iyi" yalnız iyi olduğu teyitliyse; sunucunun reddedeceği eşleşme sunulmaz', () => {
      expect(summaryChoices('OK', none)).toEqual([]);
      expect(summaryChoices('OK', { ...none, reached: true })).toEqual([]);
      expect(summaryChoices('OK', { ...none, okConfirmed: true })).toEqual(['F-SUM-OK']);
    });
    it('acil: yalnız 112 arandıysa; test: hiç', () => {
      const all = { reached: true, okConfirmed: true, kinReached: true, notified112: true };
      expect(summaryChoices('EMERGENCY', { ...all, notified112: false })).toEqual([]);
      expect(summaryChoices('EMERGENCY', all)).toEqual(['F-SUM-112']);
      expect(summaryChoices('TEST', all)).toEqual([]);
      expect(summaryChoices(null, all)).toEqual([]);
    });
    it('gerçekler adımlardan: ulaşılan yakın, yanındayken "iyi", 112 yakın sayılmaz', () => {
      const facts = (x: Partial<StepView>) =>
        closeFacts({ chain: { procedureVersion: 1, current: null, steps: [{ ...step, ...x } as StepView] } });
      const kin = { kind: 'CALL_CONTACT', target: 'CONTACT' } as const;
      expect(facts({ ...kin, result: 'NO_ANSWER' })).toEqual({ reached: false, okConfirmed: false, kinReached: false });
      expect(facts({ ...kin, result: 'REACHED', assessment: 'OK', withPerson: false })).toEqual({
        reached: false,
        okConfirmed: false,
        kinReached: true,
      });
      expect(facts({ ...kin, result: 'REACHED', assessment: 'OK', withPerson: true }).okConfirmed).toBe(true);
      expect(facts({ kind: 'CALL_NEIGHBOR', target: 'NEIGHBOR', result: 'REACHED' }).kinReached).toBe(true);
      expect(facts({ kind: 'CALL_112', target: 'EMERGENCY', result: 'REACHED' }).kinReached).toBe(false);
      expect(facts({ kind: 'CALL_WATCH', target: 'WATCH', result: 'REACHED', assessment: 'OK' })).toEqual({
        reached: true,
        okConfirmed: true,
        kinReached: false,
      });
      expect(closeFacts(null)).toEqual({ reached: false, okConfirmed: false, kinReached: false });
    });
  });
  it('pencere: tek sonuç seçili gelir; özet ve zorunlu gerekçe görünür, test olayında özet yok', () => {
    const panel = (x: Partial<Parameters<typeof ClosePanel>[0]>) =>
      renderToStaticMarkup(
        createElement(ClosePanel, {
          allowed: ['EMERGENCY'],
          initialNote: '',
          busy: false,
          facts: { reached: false, okConfirmed: false, kinReached: false },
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
    expect(alone).not.toContain(t('O-UI-SUM-UNREACHABLE'));
    const reason = panel({ allowed: ['FALSE_ALARM'] });
    expect(reason).toContain(t('O-UI-CLOSE-REASON'));
    expect(reason).toMatch(new RegExp(`disabled=""[^>]*>${action('O-UI-CLOSE')}`));
    expect(panel({ allowed: ['FALSE_ALARM'], initialNote: 'komşu gördü, iyi' })).not.toMatch(
      new RegExp(`disabled=""[^>]*>${action('O-UI-CLOSE')}`),
    );
  });
});

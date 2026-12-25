import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { type CloseOutcome, type EventWithChain, type StepView, SUMMARY_CODES, type SummaryCode } from './api';
import { asks112For, closeFacts, closeNeedsReason, personReached, suggestedSummary, summaryChoices } from './card';
import { isDeviceStep } from './ladder';

/**
 * Kapanış kuralları sunucununkiyle bire bir: özet denetimi sunucu kaynağından çalıştırılır (chain.service `summaryFits`),
 * konsolun sunduğu liste her bileşimde aynı olmalıdır. Sunucu kuralı değişirse bu test kırılır.
 */
const API = join(__dirname, '../../../api/src/modules');
const chainSrc = readFileSync(join(API, 'chain/chain.service.ts'), 'utf8');
const cut = (re: RegExp) => {
  const m = re.exec(chainSrc);
  if (!m) throw new Error(`Sunucu kuralı bulunamadı: ${re}`);
  return m[0];
};
type Step = Pick<StepView, 'target' | 'result' | 'assessment' | 'withPerson'>;
type Fits = (
  code: SummaryCode,
  x: { outcome: string; notified112: boolean; ev: { transitions: { to: string }[] }; steps: Step[] },
) => boolean;
const serverFits = new Function(
  'isDeviceStep',
  `${ts.transpile(
    [
      cut(/const CONTACT_TARGETS = .*;/),
      cut(/const said = [\s\S]*?;\n/),
      cut(/const okConfirmed = [\s\S]*?;\n/),
      cut(/function summaryFits\([\s\S]*?\n}\n/),
    ].join('\n'),
    { target: ts.ScriptTarget.ES2022 },
  )}; return summaryFits;`,
)(isDeviceStep) as Fits;

const OUTCOMES: CloseOutcome[] = ['OK', 'FALSE_ALARM', 'UNREACHABLE', 'EMERGENCY', 'TEST'];
const TARGETS = ['WATCH', 'ELDER_PHONE', 'VOICE_DEVICE', 'CONTACT', 'KEY_HOLDER', 'NEIGHBOR', 'EMERGENCY'] as const;
const STEPS: Step[] = TARGETS.flatMap((target) => [
  { target, result: 'NO_ANSWER' as const },
  ...([undefined, 'OK', 'EMERGENCY'] as const).flatMap((assessment) =>
    [undefined, false, true].map((withPerson) => ({
      target,
      result: 'REACHED' as const,
      ...(assessment ? { assessment } : {}),
      ...(withPerson === undefined ? {} : { withPerson }),
    })),
  ),
]);
const view = (steps: Step[], dispatched = false): EventWithChain =>
  ({
    event: { transitions: [{ to: 'CREATED' }, ...(dispatched ? [{ to: 'DISPATCH' }] : [])] },
    chain: {
      procedureVersion: 1,
      current: null,
      steps: steps.map((s, i) => ({ n: i + 1, kind: s.target === 'EMERGENCY' ? 'CALL_112' : 'CALL_CONTACT', ...s })),
    },
  }) as unknown as EventWithChain;

describe('aileye özet: sunucunun kabul ettiği ve etmediği her bileşim', () => {
  const chains: Step[][] = [[], ...STEPS.map((s) => [s]), [STEPS[0]!, { target: 'WATCH', result: 'REACHED' }]];
  it.each(OUTCOMES)('%s', (outcome) => {
    let accepted = 0;
    for (const steps of chains)
      for (const dispatched of [false, true])
        for (const notified112 of [false, true]) {
          const d = view(steps, dispatched);
          const server = SUMMARY_CODES.filter((c) => serverFits(c, { outcome, notified112, ev: d.event, steps }));
          const x = { ...closeFacts(d), notified112 };
          const label = JSON.stringify({ steps, dispatched, notified112 });
          expect([...summaryChoices(outcome, x)].sort(), label).toEqual([...server].sort());
          const first = suggestedSummary(outcome, x);
          if (first) expect(server, label).toContain(first);
          accepted += server.length;
        }
    expect(accepted).toBeGreaterThan(0);
  });
  it('kurulun saydığı durumlar: OK ile "yanlış alarm" yok; "görüştük, iyi" yalnız teyitle', () => {
    const facts = (s: Step) => ({ ...closeFacts(view([s])), notified112: false });
    const kin = { target: 'CONTACT', result: 'REACHED' } as const;
    expect(summaryChoices('OK', facts({ target: 'WATCH', result: 'REACHED' }))).toEqual([]);
    expect(summaryChoices('OK', facts({ target: 'WATCH', result: 'REACHED', assessment: 'OK' }))).toEqual(['F-SUM-OK']);
    expect(summaryChoices('OK', facts({ ...kin, assessment: 'OK', withPerson: false }))).toEqual([]);
    expect(summaryChoices('OK', facts({ ...kin, assessment: 'OK', withPerson: true }))).toEqual(['F-SUM-OK']);
  });
});

describe('kapanışta "112 arandı mı" (sunucu her türde DISPATCH açar)', () => {
  it('gerçek olayda acil ve ulaşılamadı; test olayında yalnız acil; 112 süreci başladıysa sorulmaz', () => {
    expect(asks112For({ state: 'CONTACT_CHAIN', isTest: false })).toEqual(['EMERGENCY', 'UNREACHABLE']);
    expect(asks112For({ state: 'OPERATOR_ASSIGNED', isTest: true })).toEqual(['EMERGENCY']);
    expect(asks112For({ state: 'DISPATCH', isTest: false })).toEqual([]);
  });
});

describe('kapanış gerekçesi: sunucunun "kişiyle görüşüldü" sorgusu', () => {
  const reached = readFileSync(join(API, 'event/reached.sql.ts'), 'utf8').replace(/\s+/g, ' ');
  const service = readFileSync(join(API, 'event/event.service.ts'), 'utf8').replace(/\s+/g, ' ');
  it('sunucu kuralı bu testin bildiği kural', () => {
    expect(reached).toContain(
      "s.result = 'REACHED' AND ((s.target IN ('WATCH', 'ELDER_PHONE', 'VOICE_DEVICE') AND s.assessment IS NOT NULL) OR (s.with_person IS TRUE AND s.assessment = 'OK'))",
    );
    expect(reached).toContain("d.answer = 'OK'");
    expect(reached).toContain("i.answered_at IS NOT NULL AND i.caller_role = 'ELDER'");
    expect(service).toMatch(/const GOOD_OUTCOMES = new Set\(\['OK', 'FALSE_ALARM'\]\)/);
    expect(service).toContain(
      'GOOD_OUTCOMES.has(outcome) && !u.ev.isTest && u.ev.priority <= 2 && !(await this.repo.reachedPerson',
    );
  });
  it.each(STEPS.map((s) => [JSON.stringify(s), s] as const))('%s', (_, s) => {
    const device = s.target === 'WATCH' || s.target === 'ELDER_PHONE' || s.target === 'VOICE_DEVICE';
    const want =
      s.result === 'REACHED' && ((device && !!s.assessment) || (s.withPerson === true && s.assessment === 'OK'));
    expect(personReached(view([s]))).toBe(want);
  });
  it('cihaz sorusuna "İyiyim" ve kişinin kendi gelen araması da görüşmedir; yakınınki değil', () => {
    const answered = (answer: string) => ({ ...view([]), ladder: { prompts: [{ answer }] } }) as never;
    expect(personReached(answered('OK'))).toBe(true);
    expect(personReached(answered('HELP'))).toBe(false);
    // Sunucunun söylediği esastır: gelen arama gibi görünümde olmayan bilgiyi de sayar. Yoksa adımlardan hesaplanır.
    expect(closeFacts({ ...view([]), personReached: true })).toMatchObject({ reached: true, okConfirmed: false });
    const watch = view([{ target: 'WATCH', result: 'REACHED', assessment: 'OK' }]);
    expect(personReached({ ...watch, personReached: false })).toBe(false);
    expect(personReached(watch)).toBe(true);
  });
  it.each(
    OUTCOMES.flatMap((outcome) =>
      [1, 2, 3, 4].flatMap((priority) =>
        [false, true].flatMap((isTest) =>
          [false, true].map((reached) => [outcome, priority, isTest, reached] as const),
        ),
      ),
    ),
  )('%s P%i test=%s görüşüldü=%s', (outcome, priority, isTest, reached) => {
    expect(closeNeedsReason(outcome, { reached, priority, isTest })).toBe(
      (outcome === 'OK' || outcome === 'FALSE_ALARM') && priority <= 2 && !isTest && !reached,
    );
  });
});

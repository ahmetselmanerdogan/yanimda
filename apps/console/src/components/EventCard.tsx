import { type RefObject, useEffect, useRef } from 'react';

import {
  type Api,
  CALL_ACTIVE,
  type CallView,
  type DispatchScript,
  type EventWithChain,
  type QueueItem,
  type StepTriage,
  type StepView,
  TRIAGE_KEYS,
  type TriageAnswer,
} from '../lib/api';
import { asksWithPerson, busyBefore112, canRetryBusy, canSayOk, isOutOfHours, partyText } from '../lib/card';
import { action, t } from '../lib/i18n';
import { isEditing, type Mode } from '../lib/keys';
import { deadline112LeftSec, isDeviceStep, resultCode, systemReason } from '../lib/ladder';
import { canTakeOver, offerFor, stateLabel } from '../lib/queue';
import { clock, slaOf } from '../lib/sla';
import { LocationRow, PersonBands, ReopenStep, RevealNumber, SubscriptionBadge, Timeline } from './CardFacts';
import { ScriptPanel } from './Panels';
import { delayedText, repeatText } from './Queue';

export interface EventCardProps {
  api: Pick<Api, 'revealNumber'>;
  /** Telefon sistemi çalışmıyor (ops/status): "Numarayı göster" öne çıkar. */
  cpaasDown?: boolean;
  item: QueueItem;
  detail: EventWithChain | null;
  me: string;
  now: number;
  mode: Mode;
  busy: boolean;
  note: string;
  skipReason: string;
  scriptVars: Record<string, string | number | null | undefined>;
  dispatch: DispatchScript | null;
  /** T-052: masa sabit hattı (112 geri arama numarası), ulusal gösterim. */
  deskLine?: string | null;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  skipRef: RefObject<HTMLInputElement | null>;
  onNote(v: string): void;
  onSkipReason(v: string): void;
  onClaim(): void;
  onCall(): void;
  onResult(r: OperatorResult): void;
  onAssess(a: 'OK' | 'EMERGENCY' | 'CONTINUE'): void;
  /** T-108: yakın kişinin yanında mı (null: henüz sorulmadı) ve durum soruları. */
  withPerson: boolean | null;
  triage: StepTriage;
  onWithPerson(v: boolean): void;
  onTriage(t: StepTriage): void;
  onSkip(): void;
  onSkipSubmit(): void;
  onScriptRead(n: number): void;
  onClose(): void;
  onEscalate(): void;
  onHandover(): void;
  /** Saat dışı diye atlanan adımı geri aç. */
  onReopen(n: number, reason: string): void;
  /** T-113: meşgul çıkan yakını yeniden ara. */
  onRetryBusy(n: number): void;
}

/** Operatörün girdiği arama sonuçları (SILENT: otomatik cevap, ses yok — T-087). */
export type OperatorResult = 'REACHED' | 'NO_ANSWER' | 'BUSY' | 'WRONG_NUMBER' | 'SILENT';
const stepLabel = (s: StepView) => t(s.label, { n: s.contactIndex });
const KEY_OF: Record<string, string> = { REACHED: '1', NO_ANSWER: '2', BUSY: '3', WRONG_NUMBER: '4', SILENT: '6' };

/** T-050: adımın son CPaaS araması — durum, süre, kayıt, sonuç önerisi (operatör onaylar). */
function CallStatusLine({ call, onApply }: { call: CallView; onApply(r: CallView['suggestedResult']): void }) {
  const active = CALL_ACTIVE.includes(call.status);
  return (
    <div className={`call-line${active ? ' active' : ''}`} role="status" aria-live="polite">
      <span>{t(`O-CALL-${call.status}`)}</span>
      {call.durationSec !== null && <span className="muted">{t('O-CALL-DURATION', { sec: call.durationSec })}</span>}
      {call.recorded && <span className="muted">{t('O-CALL-RECORDED')}</span>}
      {call.suggestedResult && (
        <button type="button" className="suggest" onClick={() => onApply(call.suggestedResult)}>
          {t('O-CALL-SUGGEST', { result: t(`O-RES-${call.suggestedResult}`) })}{' '}
          <kbd>{KEY_OF[call.suggestedResult]}</kbd>
        </button>
      )}
    </div>
  );
}

const RESULT_KEYS: [string, 'REACHED' | 'NO_ANSWER' | 'BUSY' | 'WRONG_NUMBER'][] = [
  ['1', 'REACHED'],
  ['2', 'NO_ANSWER'],
  ['3', 'BUSY'],
  ['4', 'WRONG_NUMBER'],
];

/** E-03 olay kartı: başlık, SLA sayaçları, adım listesi (E-04), not, konuşma metni. */
export function EventCard(p: EventCardProps) {
  const { item, detail, me, now } = p;
  const ev = detail?.event ?? null;
  const chain = detail?.chain ?? null;
  const mine = (ev?.operatorId ?? item.lockedBy) === me;
  const current = chain?.steps.find((s) => s.n === chain.current) ?? null;
  const call = current ? (detail?.calls ?? []).filter((c) => c.stepN === current.n).at(-1) : undefined;
  const firstCalled = chain?.steps.find((s) => s.calledAt)?.calledAt;
  const sla = slaOf(item, ev, firstCalled, now);
  const state = ev?.state ?? item.state;
  const label = stateLabel({ state, offerUntil: item.offerUntil }, now);
  const open = ['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_OK', 'CONFIRMED_EMERGENCY', 'DISPATCH'].includes(
    state,
  );
  const ladder = detail?.ladder;
  const left112 = deadline112LeftSec(ladder, state, now);
  const offered = offerFor(item, me, now);
  const repeat = repeatText(item);
  const busyKin = mine && open ? busyBefore112(chain, state, left112) : null;
  const delayed = delayedText({ ...item, signalAt: ev?.signalAt ?? item.signalAt }, now);
  // 0039: teklif bandı çizilince odak "Kabul et"e. Enter kısayolu odaklı düğmede çalışmaz (düğmenin kendi Enter'ı);
  // moladan dönerken tıklanan "Müsait"te kalan odak Enter'ı ona verirdi. Operatör bir alana yazıyorsa odak alınmaz
  // (Enter yanlışlıkla kabul etmesin).
  const offerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (offered && !isEditing(document.activeElement)) offerRef.current?.focus();
  }, [offered, item.eventId]);

  return (
    <section className="card" aria-labelledby="event-title">
      <header className="card-head">
        <span className={`prio big p${item.priority}`}>{t('O-UI-PRIORITY', { n: item.priority })}</span>
        <h1 id="event-title">
          {t(`O-TYPE-${item.type}`)}
          {item.isTest && <span className="badge-test">{t('O-UI-TEST')}</span>}
        </h1>
        <span className={`state s-${label === 'O-UI-STATE-OFFERED' ? 'OFFERED' : state}`}>{t(label)}</span>
      </header>

      <PersonBands item={item} detail={detail} />
      {(repeat || delayed || detail?.location || detail?.subscription) && (
        <div className="card-facts">
          {repeat && (
            <strong className="row-repeat" data-testid="repeat">
              {repeat}
            </strong>
          )}
          {delayed && <strong className="row-delayed">{delayed}</strong>}
          {detail?.location && <LocationRow location={detail.location} />}
          <SubscriptionBadge subscription={detail?.subscription ?? null} />
        </div>
      )}

      {ladder && (ladder.corroborated || ladder.possibleEmergency || ladder.hearingSpeechImpaired) && (
        <div className="ladder-flags" role="status">
          {ladder.corroborated && (
            <span className="badge-corroborated" data-testid="corroborated">
              {t('O-UI-CORROBORATED', { n: ladder.sourceDeviceCount })}
            </span>
          )}
          {ladder.possibleEmergency && <span className="badge-alarm">{t('O-UI-POSSIBLE-EMERGENCY')}</span>}
          {ladder.hearingSpeechImpaired && <span className="muted small">{t('O-UI-IMPAIRED')}</span>}
        </div>
      )}
      {ladder?.platformSosFlow && (
        <p className="desk-112" role="note" data-testid="apple-112">
          {t('O-SCRIPT-APPLE-112')}
        </p>
      )}

      <dl className="sla" aria-live="polite">
        <div>
          <dt>{t('O-UI-AGE')}</dt>
          <dd>{clock(sla.ageSec)}</dd>
        </div>
        {sla.claimLeftSec !== undefined && (
          <div className={sla.claimLeftSec < 0 ? 'late' : ''}>
            <dt>{t('O-UI-CLAIM-SLA')}</dt>
            <dd>{sla.claimLeftSec < 0 ? t('O-UI-OVERDUE') : clock(sla.claimLeftSec)}</dd>
          </div>
        )}
        {sla.firstCallLeftSec !== undefined && (
          <div className={sla.firstCallLeftSec < 0 ? 'late' : ''}>
            <dt>{t('O-UI-CALL-SLA')}</dt>
            <dd>{sla.firstCallLeftSec < 0 ? t('O-UI-OVERDUE') : clock(sla.firstCallLeftSec)}</dd>
          </div>
        )}
      </dl>
      {left112 !== undefined && (
        <p className={`deadline-112${left112 < 0 ? ' late' : ''}`} role="timer" data-testid="deadline-112">
          {left112 < 0 ? t('O-UI-112-DEADLINE-PASSED') : t('O-UI-112-DEADLINE', { time: clock(left112) })}
        </p>
      )}

      {offered && (
        <div className="claim offer" role="alert" data-testid="offer">
          <p>
            {t('O-UI-OFFER', {
              time: clock(Math.max(0, Math.ceil((new Date(item.offerUntil!).getTime() - now) / 1000))),
            })}
          </p>
          <button type="button" className="primary" onClick={p.onClaim} disabled={p.busy} ref={offerRef}>
            {action('O-UI-OFFER')} <kbd>Enter</kbd>
          </button>
        </div>
      )}
      {state === 'OPERATOR_QUEUE' && (
        <div className="claim">
          <p>{t('O-UI-CLAIM')}</p>
          <button type="button" className="primary" onClick={p.onClaim} disabled={p.busy}>
            {action('O-UI-CLAIM')} <kbd>Enter</kbd>
          </button>
        </div>
      )}
      {!mine && canTakeOver(item, me, now) ? (
        <div className="claim">
          <p>{t(item.lockedBy ? 'O-UI-TAKEOVER' : 'O-UI-TAKEOVER-ORPHAN')}</p>
          <button type="button" className="primary" onClick={p.onClaim} disabled={p.busy}>
            {action('O-UI-TAKEOVER')} <kbd>Enter</kbd>
          </button>
        </div>
      ) : (
        !mine && item.lockedBy && <p className="muted">{t('O-UI-LOCKED-BY')}</p>
      )}

      {chain && (
        <section aria-labelledby="steps-title">
          <h2 id="steps-title">{t('O-UI-STEPS')}</h2>
          <ol className="steps">
            {chain.steps.map((s) => (
              <StepRow
                key={s.n}
                step={s}
                current={s.n === chain.current}
                busy={p.busy}
                {...(mine && open && isOutOfHours(s) ? { onReopen: (r: string) => p.onReopen(s.n, r) } : {})}
                {...(mine && open && canRetryBusy(s, chain.steps, state) ? { onRetry: () => p.onRetryBusy(s.n) } : {})}
              />
            ))}
          </ol>
          {chain.current === null && open && (
            <p className="muted">{t(state === 'DISPATCH' ? 'O-UI-CHAIN-DONE-112' : 'O-UI-CHAIN-DONE')}</p>
          )}
        </section>
      )}

      {busyKin && (
        <div className="claim retry-busy" role="status" data-testid="retry-busy">
          <p>
            {t('O-UI-RETRY-BUSY', { step: [stepLabel(busyKin), partyText(busyKin.party)].filter(Boolean).join(' · ') })}
          </p>
          <button type="button" className="primary" onClick={() => p.onRetryBusy(busyKin.n)} disabled={p.busy}>
            {action('O-UI-RETRY-BUSY')}
          </button>
        </div>
      )}

      {mine && current && open && (
        <section className="step-actions" aria-label={stepLabel(current)}>
          <div className="row">
            <button type="button" onClick={p.onCall} disabled={p.busy}>
              {current.kind === 'CALL_112'
                ? t('O-CALL-112-DONE')
                : current.calledAt
                  ? t('O-UI-CALLING')
                  : t('O-UI-CALL')}{' '}
              <kbd>A</kbd>
            </button>
            {RESULT_KEYS.map(([k, r]) => (
              <button type="button" key={r} onClick={() => p.onResult(r)} disabled={p.busy}>
                {t(`O-RES-${r}`)} <kbd>{k}</kbd>
              </button>
            ))}
            {isDeviceStep(current) && (
              <button type="button" onClick={() => p.onResult('SILENT')} disabled={p.busy}>
                {t('O-RES-SILENT')} <kbd>6</kbd>
              </button>
            )}
            <button type="button" onClick={p.onSkip} disabled={p.busy}>
              {t('O-RES-SKIPPED')} <kbd>5</kbd>
            </button>
          </div>
          <RevealNumber
            key={`${item.eventId}:${current.n}`}
            api={p.api}
            eventId={item.eventId}
            step={current.n}
            urgent={!!p.cpaasDown}
          />
          {call && <CallStatusLine call={call} onApply={(r) => r && p.onResult(r)} />}
          {current.kind === 'CALL_112' && (
            <div className="desk-112" role="note" data-testid="desk-112">
              <p>
                <strong>{t('O-CALL-112-DESK')}</strong>
                <span className="badge-manual">{t('O-CALL-112-BADGE')}</span>
              </p>
              {p.deskLine && <p>{t('O-CALL-112-CALLBACK', { desk: p.deskLine })}</p>}
              <p className="muted small">
                {t('O-CALL-MANUAL')} {t('O-CALL-112-STEPS')}
              </p>
            </div>
          )}
          {p.mode === 'assess' && (
            <div className="row assess" role="group" aria-label={t('O-UI-ASSESS')}>
              {asksWithPerson(current) && (
                <fieldset className="with-person">
                  <legend>{t('O-UI-WITH-PERSON')}</legend>
                  {([true, false] as const).map((v) => (
                    <label key={String(v)} className="radio">
                      <input
                        type="radio"
                        name="with-person"
                        checked={p.withPerson === v}
                        onChange={() => p.onWithPerson(v)}
                      />
                      {t(v ? 'O-UI-YES' : 'O-UI-NO')} <kbd>{v ? 'E' : 'H'}</kbd>
                    </label>
                  ))}
                  {p.withPerson === false && <p className="muted small">{t('O-UI-WITH-PERSON-NO-HINT')}</p>}
                </fieldset>
              )}
              <Triage value={p.triage} onChange={p.onTriage} />
              <span>{t('O-UI-ASSESS')}</span>
              <button
                type="button"
                className="ok"
                disabled={!canSayOk(current, p.withPerson, p.triage)}
                onClick={() => p.onAssess('OK')}
              >
                {t('O-ASSESS-OK')} <kbd>1</kbd>
              </button>
              <button type="button" className="danger" onClick={() => p.onAssess('EMERGENCY')}>
                {t('O-ASSESS-EMERGENCY')} <kbd>2</kbd>
              </button>
              <button type="button" onClick={() => p.onAssess('CONTINUE')}>
                {t('O-UI-ASSESS-CONTINUE')} <kbd>3</kbd>
              </button>
            </div>
          )}
          {p.mode === 'skip' && (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                p.onSkipSubmit();
              }}
            >
              <label htmlFor="skip-reason">{t('O-UI-SKIP-REASON')}</label>
              <input
                id="skip-reason"
                ref={p.skipRef}
                value={p.skipReason}
                maxLength={500}
                onChange={(e) => p.onSkipReason(e.target.value)}
              />
              <button type="submit" disabled={!p.skipReason.trim() || p.busy}>
                {t('O-RES-SKIPPED')}
              </button>
            </form>
          )}
          <label htmlFor="note" className="note-label">
            {t('O-UI-NOTE')} <kbd>N</kbd>
          </label>
          <textarea
            id="note"
            ref={p.noteRef}
            value={p.note}
            maxLength={2000}
            rows={2}
            onChange={(e) => p.onNote(e.target.value)}
          />
          {current.script && (
            <ScriptPanel
              step={current}
              vars={p.scriptVars}
              dispatch={p.dispatch}
              onRead={() => p.onScriptRead(current.n)}
            />
          )}
        </section>
      )}

      <Timeline items={detail?.timeline} me={me} />

      {mine && open && (
        <div className="row end">
          <button type="button" className="danger" onClick={p.onEscalate} disabled={p.busy}>
            {state === 'CONFIRMED_OK' ? t('O-UI-112-WORSE') : action('O-UI-112')} <kbd>Ctrl+1</kbd>
          </button>
          <button type="button" onClick={p.onHandover} disabled={p.busy}>
            {action('O-UI-HANDOVER')} <kbd>D</kbd>
          </button>
          <button type="button" className="primary" onClick={p.onClose} disabled={p.busy}>
            {action('O-UI-CLOSE')} <kbd>C</kbd>
          </button>
        </div>
      )}
    </section>
  );
}

const ANSWERS: [TriageAnswer, string][] = [
  ['YES', 'O-UI-YES'],
  ['NO', 'O-UI-NO'],
  ['UNKNOWN', 'O-UI-TRIAGE-UNKNOWN'],
];
const TRIAGE_CODE: Record<(typeof TRIAGE_KEYS)[number], string> = {
  conscious: 'O-UI-TRIAGE-CONSCIOUS',
  breathing: 'O-UI-TRIAGE-BREATHING',
  bleedingOrPain: 'O-UI-TRIAGE-BLEEDING',
  fell: 'O-UI-TRIAGE-FELL',
};
/** T-108 (icerik-9) dört durum sorusu; varsayılan "bilinmiyor" (112 metnine yalnız bilinen yazılır). */
function Triage({ value, onChange }: { value: StepTriage; onChange(v: StepTriage): void }) {
  return (
    <fieldset className="triage" data-testid="triage">
      <legend>{t('O-UI-TRIAGE')}</legend>
      {TRIAGE_KEYS.map((k) => (
        <div key={k} className="triage-row" role="radiogroup" aria-label={t(TRIAGE_CODE[k])}>
          <span>{t(TRIAGE_CODE[k])}</span>
          {ANSWERS.map(([a, code]) => (
            <label key={a} className="radio">
              <input
                type="radio"
                name={`triage-${k}`}
                checked={value[k] === a}
                onChange={() => onChange({ ...value, [k]: a })}
              />
              {t(code)}
            </label>
          ))}
        </div>
      ))}
    </fieldset>
  );
}

function StepRow({
  step,
  current,
  busy,
  onReopen,
  onRetry,
}: {
  step: StepView;
  current: boolean;
  busy: boolean;
  onReopen?(reason: string): void;
  onRetry?(): void;
}) {
  const party = partyText(step.party);
  return (
    <li
      className={`step${current ? ' current' : ''}${step.result ? ' done' : ''}`}
      aria-current={current ? 'step' : undefined}
    >
      <span className="step-n">{step.n}</span>
      <span className="step-label">
        {stepLabel(step)}
        {step.kind === 'CALL_112' && <span className="badge-manual">{t('O-CALL-112-BADGE')}</span>}
        {party && (
          <span className="step-party small" data-testid="step-party">
            {party}
          </span>
        )}
        {step.note && <span className="step-note muted small">{step.note}</span>}
        {onReopen && <ReopenStep busy={busy} onSubmit={onReopen} />}
        {onRetry && (
          <button type="button" className="step-retry" disabled={busy} onClick={onRetry}>
            {action('O-UI-RETRY-BUSY')}
          </button>
        )}
      </span>
      <span className="step-result small">
        {step.result ? t(resultCode(step.result)) : current && step.calledAt ? t('O-UI-CALLING') : ''}
        {step.assessment && ` · ${t(`O-ASSESS-${step.assessment}`)}`}
        {step.result !== 'OFFLINE_SKIPPED' && systemReason(step.reason) && ` · ${t(systemReason(step.reason)!)}`}
      </span>
      {step.timeoutSec > 0 && (
        <span className="muted small">
          {t('O-UI-SECONDS', { n: step.timeoutSec })}
          {step.autoAnswerSec ? ` · ${t('O-UI-AUTO-ANSWER', { n: step.autoAnswerSec })}` : ''}
        </span>
      )}
    </li>
  );
}

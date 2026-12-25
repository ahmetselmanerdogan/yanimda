import { type ReactNode, type RefObject, useEffect, useRef } from 'react';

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
import {
  asksWithPerson,
  busyBefore112,
  canRetryBusy,
  canSayOk,
  isMissingParty,
  isOutOfHours,
  partyText,
  placeText,
} from '../lib/card';
import { action, t } from '../lib/i18n';
import { isEditing, type Mode } from '../lib/keys';
import { deadline112LeftSec, isDeviceStep, resultCode, systemReason } from '../lib/ladder';
import { canTakeOver, HELD, offerFor, stateLabel } from '../lib/queue';
import { railTicks } from '../lib/rail';
import { clock, type Sla, slaOf } from '../lib/sla';
import type { Viewport } from '../lib/viewport';
import {
  LocationRow,
  MissingCard,
  PersonBands,
  ReopenStep,
  RevealNumber,
  SubscriptionBadge,
  Timeline,
} from './CardFacts';
import { ScriptPanel } from './Panels';
import { delayedText, repeatText } from './Queue';

export interface EventCardProps {
  /**
   * Telefonda (varsayılan) kart tek sütundur: konum, eksik kayıt, not ve olay düğmeleri de içindedir. Tablette not ve
   * düğmeler, masaüstünde konum ve eksik kayıt da kartın dışındadır (sol sütun, alt bar, kişi paneli).
   */
  layout?: Viewport;
  /** Çalışma sütununda adımın altı: 112 süreci ve olay türünün konuşma metni. */
  children?: ReactNode;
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
  /** Değerlendirmeden ya da atlama gerekçesinden adıma dön (Esc ile aynı). */
  onBack(): void;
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

const RESULT_KEYS: [string, OperatorResult][] = [
  ['1', 'REACHED'],
  ['2', 'NO_ANSWER'],
  ['3', 'BUSY'],
  ['4', 'WRONG_NUMBER'],
  ['6', 'SILENT'],
];
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

/** Kişi, olay ve kalan süre. Saniyelik sayaçlar ekran okuyucuya her saniye okunmaz (canlı bölge değil). */
function Hero({
  item,
  detail,
  now,
  sla,
  left112,
  children,
}: {
  item: QueueItem;
  detail: EventWithChain | null;
  now: number;
  sla: Sla;
  left112: number | undefined;
  /** Durum rozeti ve olay rozetleri. */
  children: ReactNode;
}) {
  const place = detail?.location && placeText(detail.location);
  const facts = [item.person?.age != null && t('O-UI-AGE-YEARS', { age: item.person.age }), place].filter(Boolean);
  const target: [string, number] | null =
    sla.claimLeftSec !== undefined
      ? ['O-UI-CLAIM-SLA', sla.claimLeftSec]
      : sla.firstCallLeftSec !== undefined
        ? ['O-UI-CALL-SLA', sla.firstCallLeftSec]
        : null;
  const deadline = left112 === undefined ? null : Date.parse(detail!.ladder!.call112DeadlineAt!);
  const ticks =
    deadline === null
      ? []
      : railTicks(
          Date.parse(detail?.event.escalatedAt ?? item.escalatedAt ?? item.createdAt),
          deadline,
          now,
          target ? now + target[1] * 1000 : undefined,
        );
  return (
    <header className="hero">
      <div className="hero-who">
        <p className="kicker">
          <span className="type">{t(`O-TYPE-${item.type}`)}</span>
          {item.isTest && <span className="badge-test">{t('O-UI-TEST')}</span>}
          <span>{t('O-UI-ALARM-AT', { time: hhmm(item.createdAt) })}</span>
          {children}
        </p>
        <h1 id="event-title">{item.person?.displayName ?? t('O-UI-PERSON-UNKNOWN')}</h1>
        {facts.length > 0 && <p className="hero-facts">{facts.join(' · ')}</p>}
      </div>
      {left112 !== undefined ? (
        <div
          className={`countdown${left112 < 0 ? ' late' : ''}`}
          role="timer"
          aria-label={t('O-UI-112-DEADLINE', { time: clock(left112) })}
          data-testid="deadline-112"
        >
          <span>{t('O-UI-112-LIMIT')}</span>
          <strong>{clock(left112)}</strong>
        </div>
      ) : (
        <div className="countdown age">
          <span>{t('O-UI-AGE')}</span>
          <strong>{clock(sla.ageSec)}</strong>
        </div>
      )}
      <div className="rail">
        {ticks.length > 0 && (
          <div className="ticks" aria-hidden="true">
            {ticks.map((x, i) => (
              <i key={i} className={i % 10 ? x : `${x} tenth`} />
            ))}
          </div>
        )}
        <dl className="sla">
          {left112 !== undefined && (
            <div>
              <dt>{t('O-UI-AGE')}</dt>
              <dd>{clock(sla.ageSec)}</dd>
            </div>
          )}
          {target && (
            <div className={target[1] < 0 ? 'late' : 'target'}>
              <dt>{t(target[0])}</dt>
              <dd>{target[1] < 0 ? t('O-UI-OVERDUE') : clock(target[1])}</dd>
            </div>
          )}
        </dl>
        {ticks.length > 0 && <span className="rail-end">{t('O-UI-112-RAIL-END')}</span>}
      </div>
    </header>
  );
}

/** Görüşme notu (N): sonuçla birlikte gider, kapanış penceresine taşınır. */
export function NotePanel(p: {
  value: string;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  onChange(v: string): void;
}) {
  return (
    <div className="note">
      <label htmlFor="note">
        {t('O-UI-NOTE')} <kbd>N</kbd>
      </label>
      <textarea
        id="note"
        ref={p.noteRef}
        value={p.value}
        maxLength={2000}
        rows={3}
        onChange={(e) => p.onChange(e.target.value)}
      />
    </div>
  );
}

/**
 * Olay düğmeleri: devret, kapat, doğrudan 112. Sıra zaten 112 adımındayken "112'ye aktar" gösterilmez (aranacak yer
 * adımın kendisidir); Ctrl+1 yine çalışır. 112 arandıktan sonra da yoktur: sunucu ikinci aktarımı kabul etmez.
 */
export function EventActions(p: {
  state: string;
  current: StepView | null;
  busy: boolean;
  onEscalate(): void;
  onHandover(): void;
  onClose(): void;
}) {
  return (
    <div className="row end event-actions">
      <button type="button" onClick={p.onHandover} disabled={p.busy}>
        {action('O-UI-HANDOVER')} <kbd>D</kbd>
      </button>
      <button type="button" onClick={p.onClose} disabled={p.busy}>
        {action('O-UI-CLOSE')} <kbd>C</kbd>
      </button>
      {p.current?.kind !== 'CALL_112' && p.state !== 'DISPATCH' && (
        <button type="button" className="danger" onClick={p.onEscalate} disabled={p.busy}>
          {p.state === 'CONFIRMED_OK' ? t('O-UI-112-WORSE') : action('O-UI-112')} <kbd>Ctrl+1</kbd>
        </button>
      )}
    </div>
  );
}

/** E-03 olay kartı: kişi ve kalan süre, tek sıradaki iş, arama adımları (E-04), zaman çizelgesi. */
export function EventCard(p: EventCardProps) {
  const { item, detail, me, now, layout = 'phone' } = p;
  const ev = detail?.event ?? null;
  const chain = detail?.chain ?? null;
  const mine = (ev?.operatorId ?? item.lockedBy) === me;
  const current = chain?.steps.find((s) => s.n === chain.current) ?? null;
  const firstCalled = chain?.steps.find((s) => s.calledAt)?.calledAt;
  const sla = slaOf(item, ev, firstCalled, now);
  const state = ev?.state ?? item.state;
  const label = stateLabel({ state, offerUntil: item.offerUntil }, now);
  const open = HELD.includes(state);
  const ladder = detail?.ladder;
  const left112 = deadline112LeftSec(ladder, state, now);
  const repeat = repeatText(item);
  const busyKin = mine && open ? busyBefore112(chain, state, left112) : null;
  const delayed = delayedText({ ...item, signalAt: ev?.signalAt ?? item.signalAt }, now);

  return (
    <section className="card" aria-labelledby="event-title">
      <Hero item={item} detail={detail} now={now} sla={sla} left112={left112}>
        <span className={`state s-${label === 'O-UI-STATE-OFFERED' ? 'OFFERED' : state}`}>{t(label)}</span>
        {repeat && (
          <strong className="row-repeat" data-testid="repeat">
            {repeat}
          </strong>
        )}
        {delayed && <strong className="row-delayed">{delayed}</strong>}
        <SubscriptionBadge subscription={detail?.subscription ?? null} />
        {ladder?.corroborated && (
          <span className="badge-corroborated" data-testid="corroborated">
            {t('O-UI-CORROBORATED', { n: ladder.sourceDeviceCount })}
          </span>
        )}
        {ladder?.possibleEmergency && <span className="badge-alarm">{t('O-UI-POSSIBLE-EMERGENCY')}</span>}
      </Hero>

      {left112 !== undefined && left112 < 0 && (
        <p className="deadline-passed-note" role="alert">
          {t('O-UI-112-DEADLINE-PASSED')}
        </p>
      )}
      <PersonBands item={item} detail={detail} />
      {ladder?.hearingSpeechImpaired && <p className="impaired">{t('O-UI-IMPAIRED')}</p>}
      {ladder?.platformSosFlow && (
        <p className="platform-112" role="note" data-testid="apple-112">
          {t('O-SCRIPT-APPLE-112')}
        </p>
      )}
      {layout !== 'desktop' && (
        <>
          <MissingCard flags={detail?.personFlags} />
          {detail?.location && <LocationRow location={detail.location} />}
        </>
      )}

      <div className={`stage${chain ? ' with-steps' : ''}`}>
        <div className="work">
          <ClaimStage {...p} mine={mine} state={state} />
          {busyKin && (
            <div className="claim retry-busy" role="status" data-testid="retry-busy">
              <p>
                {t('O-UI-RETRY-BUSY', {
                  step: [stepLabel(busyKin), partyText(busyKin.party)].filter(Boolean).join(' · '),
                })}
              </p>
              <button type="button" onClick={() => p.onRetryBusy(busyKin.n)} disabled={p.busy}>
                {action('O-UI-RETRY-BUSY')}
              </button>
            </div>
          )}
          {mine && current && open && <StepStage {...p} step={current} />}
          {chain && chain.current === null && open && (
            <p className="chain-done">{t(state === 'DISPATCH' ? 'O-UI-CHAIN-DONE-112' : 'O-UI-CHAIN-DONE')}</p>
          )}
          {p.children}
          {layout === 'phone' && mine && open && <NotePanel value={p.note} noteRef={p.noteRef} onChange={p.onNote} />}
        </div>

        {chain && (
          <section className="steps-panel" aria-labelledby="steps-title">
            <h2 id="steps-title">{t('O-UI-STEPS')}</h2>
            <ol className="steps">
              {chain.steps.map((s) => (
                <StepRow
                  key={s.n}
                  step={s}
                  current={s.n === chain.current}
                  missing={isMissingParty(s, detail, mine && open)}
                  busy={p.busy}
                  {...(mine && open && isOutOfHours(s) ? { onReopen: (r: string) => p.onReopen(s.n, r) } : {})}
                  {...(mine && open && canRetryBusy(s, chain.steps, state)
                    ? { onRetry: () => p.onRetryBusy(s.n) }
                    : {})}
                />
              ))}
            </ol>
          </section>
        )}
      </div>

      <Timeline items={detail?.timeline} me={me} />

      {layout === 'phone' && mine && open && (
        <EventActions
          state={state}
          current={current}
          busy={p.busy}
          onEscalate={p.onEscalate}
          onHandover={p.onHandover}
          onClose={p.onClose}
        />
      )}
    </section>
  );
}

/** Olay henüz bende değilken tek iş: kabul et, üstlen ya da devral. */
function ClaimStage(p: EventCardProps & { mine: boolean; state: string }) {
  const { item, me, now, mine, state } = p;
  const offered = offerFor(item, me, now);
  // 0039: teklif bandı çizilince odak "Kabul et"e. Enter kısayolu odaklı düğmede çalışmaz (düğmenin kendi Enter'ı);
  // moladan dönerken tıklanan "Müsait"te kalan odak Enter'ı ona verirdi. Operatör bir alana yazıyorsa odak alınmaz
  // (Enter yanlışlıkla kabul etmesin).
  const offerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (offered && !isEditing(document.activeElement)) offerRef.current?.focus();
  }, [offered, item.eventId]);
  const stage = (text: string, label: string, offer = false) => (
    <div className={`claim${offer ? ' offer' : ''}`} {...(offer ? { role: 'alert', 'data-testid': 'offer' } : {})}>
      <p>{text}</p>
      <button
        type="button"
        className="primary"
        onClick={p.onClaim}
        disabled={p.busy}
        ref={offer ? offerRef : undefined}
      >
        {label} <kbd>Enter</kbd>
      </button>
    </div>
  );
  if (offered) {
    const left = Math.max(0, Math.ceil((new Date(item.offerUntil!).getTime() - now) / 1000));
    return stage(t('O-UI-OFFER', { time: clock(left) }), action('O-UI-OFFER'), true);
  }
  if (state === 'OPERATOR_QUEUE') return stage(t('O-UI-CLAIM'), action('O-UI-CLAIM'));
  if (!mine && canTakeOver(item, me, now))
    return stage(t(item.lockedBy ? 'O-UI-TAKEOVER' : 'O-UI-TAKEOVER-ORPHAN'), action('O-UI-TAKEOVER'));
  return !mine && item.lockedBy ? <p className="muted">{t('O-UI-LOCKED-BY')}</p> : null;
}

/**
 * Sıradaki adım. Büyük düğme her zaman yapılacak iştir: önce "Ara", aradıktan sonra "Ulaşıldı", aranacak kimse yoksa
 * "Atla". Sonuçlar aranmadan da girilebilir (telefon sistemi çalışmıyorsa operatör masa hattından arar).
 */
function StepStage(p: EventCardProps & { step: StepView }) {
  const { step, item, detail, now, busy } = p;
  const is112 = step.kind === 'CALL_112';
  const call = (detail?.calls ?? []).filter((c) => c.stepN === step.n).at(-1);
  const calling = !!call && CALL_ACTIVE.includes(call.status);
  const missing = isMissingParty(step, detail, true);
  const called = !!step.calledAt;
  const main: 'call' | 'reached' | 'skip' = missing ? 'skip' : called ? 'reached' : 'call';
  const about = missing
    ? t('O-UI-STEP-MISSING')
    : [partyText(step.party), step.autoAnswerSec ? t('O-UI-AUTO-ANSWER', { n: step.autoAnswerSec }) : null]
        .filter(Boolean)
        .join(' · ');
  const callButton = (
    <button
      type="button"
      className={main === 'call' ? 'primary' : ''}
      onClick={p.onCall}
      disabled={busy || (called && calling)}
    >
      {t(is112 ? 'O-CALL-112-DONE' : called ? 'O-UI-CALL-AGAIN' : 'O-UI-CALL')} <kbd>A</kbd>
    </button>
  );
  const resultButton = ([k, r]: [string, OperatorResult]) => (
    <button
      type="button"
      key={r}
      className={r === 'REACHED' && main === 'reached' ? 'primary' : ''}
      onClick={() => p.onResult(r)}
      disabled={busy}
    >
      {t(`O-RES-${r}`)} <kbd>{k}</kbd>
    </button>
  );
  const skipButton = (
    <button type="button" className={main === 'skip' ? 'primary' : ''} onClick={p.onSkip} disabled={busy}>
      {t('O-RES-SKIPPED')} <kbd>5</kbd>
    </button>
  );
  if (p.mode === 'assess')
    return (
      <section className="step-actions" aria-label={stepLabel(step)}>
        <Assess {...p} />
      </section>
    );
  return (
    <section className={`step-actions${is112 ? ' is-112' : ''}`} aria-label={stepLabel(step)}>
      <header className="step-head">
        {!is112 && !called && <p className="eyebrow">{t('O-UI-NEXT-STEP')}</p>}
        <h2>{stepLabel(step)}</h2>
        {called && step.timeoutSec > 0 && (!call || calling) && (
          <span className="step-clock">
            {clock(Math.max(0, (now - Date.parse(step.calledAt!)) / 1000))} / {clock(step.timeoutSec)}
          </span>
        )}
        {about && <p className="step-about">{about}</p>}
      </header>
      {is112 && (
        <div className="desk-112" role="note" data-testid="desk-112">
          <p>
            <strong>{t('O-CALL-112-DESK')}</strong>
          </p>
          {p.deskLine && <p>{t('O-CALL-112-CALLBACK', { desk: p.deskLine })}</p>}
          <p className="muted">
            {t('O-CALL-MANUAL')} {t('O-CALL-112-STEPS')}
          </p>
        </div>
      )}
      {call && <CallStatusLine call={call} onApply={(r) => r && p.onResult(r)} />}
      {p.mode === 'skip' ? (
        <form
          className="skip-form"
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
          <div className="row">
            <button type="submit" className="primary" disabled={!p.skipReason.trim() || busy}>
              {t('O-RES-SKIPPED')}
            </button>
            <button type="button" onClick={p.onBack}>
              {t('O-UI-CANCEL')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="main-action">
            {main === 'call' ? callButton : main === 'reached' ? resultButton(RESULT_KEYS[0]!) : skipButton}
          </div>
          <div className={`results${called ? ' called' : ''}`}>
            {RESULT_KEYS.filter(
              ([, r]) => !missing && (r !== 'REACHED' || main !== 'reached') && (r !== 'SILENT' || isDeviceStep(step)),
            ).map(resultButton)}
            {main !== 'skip' && skipButton}
            {main !== 'call' && callButton}
          </div>
          {!missing && (
            <RevealNumber
              key={`${item.eventId}:${step.n}`}
              api={p.api}
              eventId={item.eventId}
              step={step.n}
              urgent={!!p.cpaasDown}
            />
          )}
        </>
      )}
      {step.script && !missing && (
        <ScriptPanel step={step} vars={p.scriptVars} dispatch={p.dispatch} onRead={() => p.onScriptRead(step.n)} />
      )}
    </section>
  );
}

/** Ulaşıldı sonrası: yakın kişinin yanında mı, durum soruları, karar. */
function Assess(p: EventCardProps & { step: StepView }) {
  return (
    <div className="assess" role="group" aria-label={t('O-UI-ASSESS')}>
      <h2>{t('O-UI-ASSESS')}</h2>
      {asksWithPerson(p.step) && (
        <fieldset className="with-person">
          <legend>{t('O-UI-WITH-PERSON')}</legend>
          <div className="segments">
            {([true, false] as const).map((v) => (
              <label key={String(v)} className="segment">
                <input
                  type="radio"
                  name="with-person"
                  checked={p.withPerson === v}
                  onChange={() => p.onWithPerson(v)}
                />
                <span>
                  {t(v ? 'O-UI-YES' : 'O-UI-NO')} <kbd>{v ? 'E' : 'H'}</kbd>
                </span>
              </label>
            ))}
          </div>
          {p.withPerson === false && <p className="muted">{t('O-UI-WITH-PERSON-NO-HINT')}</p>}
        </fieldset>
      )}
      <Triage value={p.triage} onChange={p.onTriage} />
      <div className="decide">
        <button
          type="button"
          className="ok"
          disabled={!canSayOk(p.step, p.withPerson, p.triage)}
          onClick={() => p.onAssess('OK')}
        >
          {t('O-ASSESS-OK')} <kbd>1</kbd>
        </button>
        <button type="button" className="danger" onClick={() => p.onAssess('EMERGENCY')}>
          {t('O-ASSESS-EMERGENCY')} <kbd>2</kbd>
        </button>
      </div>
      <div className="row">
        <button type="button" onClick={() => p.onAssess('CONTINUE')}>
          {t('O-UI-ASSESS-CONTINUE')} <kbd>3</kbd>
        </button>
        <button type="button" onClick={p.onBack}>
          {t('O-UI-CANCEL')} <kbd>Esc</kbd>
        </button>
      </div>
    </div>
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
          <div className="segments">
            {ANSWERS.map(([a, code]) => (
              <label key={a} className="segment">
                <input
                  type="radio"
                  name={`triage-${k}`}
                  checked={value[k] === a}
                  onChange={() => onChange({ ...value, [k]: a })}
                />
                <span>{t(code)}</span>
              </label>
            ))}
          </div>
        </div>
      ))}
    </fieldset>
  );
}

function StepRow({
  step,
  current,
  missing,
  busy,
  onReopen,
  onRetry,
}: {
  step: StepView;
  current: boolean;
  /** Aranacak kişi kayıtlı değil. */
  missing: boolean;
  busy: boolean;
  onReopen?(reason: string): void;
  onRetry?(): void;
}) {
  const party = partyText(step.party);
  const reason = step.result !== 'OFFLINE_SKIPPED' && systemReason(step.reason);
  const result = [
    step.result ? t(resultCode(step.result)) : current && step.calledAt ? t('O-UI-CALLING') : '',
    step.assessment ? t(`O-ASSESS-${step.assessment}`) : '',
    reason ? t(reason) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const reached = step.result === 'REACHED';
  return (
    <li
      className={`step${current ? ' current' : ''}${step.result ? ' done' : ''}${reached ? ' reached' : ''}${missing ? ' missing-party' : ''}`}
      aria-current={current ? 'step' : undefined}
    >
      <span className="step-n">{step.n}</span>
      <div className="step-body">
        <span className="step-label">
          {stepLabel(step)}
          {step.kind === 'CALL_112' && <span className="badge-manual">{t('O-CALL-112-BADGE')}</span>}
        </span>
        {party && (
          <span className="step-party" data-testid="step-party">
            {party}
          </span>
        )}
        {missing && <span className="step-party">{t('O-UI-STEP-MISSING')}</span>}
        <span className="step-result">{result}</span>
        {step.note && <span className="step-note">{step.note}</span>}
        {onReopen && <ReopenStep busy={busy} onSubmit={onReopen} />}
        {onRetry && (
          <button type="button" className="step-retry" disabled={busy} onClick={onRetry}>
            {action('O-UI-RETRY-BUSY')}
          </button>
        )}
      </div>
    </li>
  );
}

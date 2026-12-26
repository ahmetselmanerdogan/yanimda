import { type ReactNode, useEffect, useRef, useState } from 'react';

import {
  ApiError,
  CALL_ACTIVE,
  type CallView,
  type CloseOutcome,
  type DispatchScript,
  errorText,
  type EventLocation,
  type FamilySummary,
  type OperatorStatus,
  type PersonCard,
  type PersonFlags,
  type QueueItem,
  SELF_STATUSES,
  type SelfStatus,
  type StepView,
  type SummaryCode,
} from '../lib/api';
import { type Caller, callerText, isAmbiguous } from '../lib/calls';
import { type CloseFacts, closeNeedsReason, suggestedSummary, summaryChoices } from '../lib/card';
import { action, t } from '../lib/i18n';
import { type LiveAlarm, liveAlarmLabel } from '../lib/queue';
import { clock } from '../lib/sla';
import type { DeviceState, PhoneSnapshot } from '../lib/softphone';
import { LocationRow, MissingCard } from './CardFacts';
import { Modal } from './Modal';

/**
 * Üst bar: canlı bağlantı, yeni olayda yanıp sönme (E-08), operatörün kendi durumu (Müsait / Molada; gelen SOS
 * aramaları yalnız müsait operatöre çalar).
 */
export function TopBar(p: {
  training?: boolean;
  operator: string;
  online: boolean;
  flash: string | null;
  /** İnceleme bulgusu 8: kuyrukta bekleyen gelen SOS aramaları. */
  inbound?: { queued: number; oldestQueuedSec: number | null };
  onLogout(): void;
  onSupervisor?(): void;
  onAdmin?(): void;
  myStatus?: OperatorStatus | null;
  onMyStatus?(s: SelfStatus): void;
  /** Hoparlör testi yapılmadı: Müsait yeşil görünmez (alarm duyulmayabilir). */
  soundPending?: boolean;
}) {
  return (
    <header className={`topbar${p.flash ? ' flash' : ''}`}>
      <span className="brand">{t('O-UI-BRAND')}</span>
      {p.training && <span className="badge-training">{t('O-UI-TRAINING')}</span>}
      <span className={`conn ${p.online ? 'on' : 'off'}`} role="status">
        {p.online ? t('O-UI-ONLINE') : t('O-UI-OFFLINE')}
      </span>
      <span className="flash-text" role="alert">
        {p.flash ?? ''}
      </span>
      {!!p.inbound?.queued && (
        <span className="inbound-waiting" data-testid="inbound-waiting">
          {t('O-UI-INBOUND-WAITING', { n: p.inbound.queued, wait: clock(p.inbound.oldestQueuedSec ?? 0) })}
        </span>
      )}
      {/* Duyuru yalnız sayı değişince: işleyen süre ekran okuyucuyu her yenilemede konuşturmasın. */}
      <span className="sr-only" role="status">
        {p.inbound?.queued ? `${t('O-UI-SUP-INBOUND')}: ${p.inbound.queued}` : ''}
      </span>
      <span className="spacer" />
      {p.onMyStatus && (
        <span className="my-status" role="group" aria-label={t('O-UI-MY-STATUS')} data-testid="my-status">
          {SELF_STATUSES.map((s) => (
            <button
              key={s}
              type="button"
              className={p.myStatus === s ? `on ${s.toLowerCase()}${p.soundPending ? ' untested' : ''}` : ''}
              aria-pressed={p.myStatus === s}
              onClick={() => p.onMyStatus!(s)}
            >
              {t(`O-UI-SUP-STATUS-${s}`)}
            </button>
          ))}
          {p.myStatus === 'OFFLINE' && <span className="warn small">{t('O-UI-SUP-STATUS-OFFLINE')}</span>}
        </span>
      )}
      {p.onAdmin && (
        <button type="button" onClick={p.onAdmin}>
          {t('O-UI-ADM-TITLE')}
        </button>
      )}
      {p.onSupervisor && (
        <button type="button" onClick={p.onSupervisor}>
          {t('O-UI-SUP-TITLE')}
        </button>
      )}
      {!p.training && <span className="operator">{p.operator}</span>}
      <button type="button" onClick={p.onLogout}>
        {t('O-UI-LOGOUT')}
      </button>
    </header>
  );
}

/**
 * Kişi paneli. Tıbbi özet, adres ve kapı notu yalnız olay operatörde iken sunucudan gelir (T-040; her açılış audit'e
 * yazılır). Kopyalama engelli (E-03: user-select none + kopyalama denemesinde uyarı). T-089 (S7.7): aynı adreste ikinci
 * korunan kişi (yalnız ad; açık olayı varsa bağlantı) — eş ilk ulaşılacak kişi olabilir. Masaüstünde konum, eksik
 * kayıt ve cihazlar da buradadır; dar ekranda olay kartındadır.
 */
export function PersonPanel({
  item,
  card,
  mine,
  cardFailed,
  onRetryCard,
  onOpenEvent,
  location,
  flags,
  children,
}: {
  item: QueueItem | null;
  card?: PersonCard | null;
  mine: boolean;
  /** Kişi kartı alınamadı (ağ / sunucu): "yükleniyor"da kalmaz, yeniden denenebilir. */
  cardFailed?: boolean;
  onRetryCard?(): void;
  /** Aynı adresteki kişinin açık olayını seç. */
  onOpenEvent?(eventId: string): void;
  location?: EventLocation | null;
  flags?: PersonFlags;
  /** Cihaz şeridi. */
  children?: ReactNode;
}) {
  const [warn, setWarn] = useState(false);
  const med = card?.medical;
  const fact = (code: string, value: string | null | undefined, className?: string) =>
    value ? (
      <div className={className}>
        <dt>{t(code)}</dt>
        <dd>{value}</dd>
      </div>
    ) : null;
  return (
    <aside
      id="person-panel"
      className="person no-copy"
      aria-labelledby="person-title"
      onCopy={(e) => {
        e.preventDefault();
        setWarn(true);
      }}
    >
      <h2 id="person-title">{t('O-UI-PERSON')}</h2>
      {item?.person ? (
        <p className="person-name">
          <strong>{item.person.displayName}</strong>
          {item.person.age !== null && <span> · {t('O-UI-AGE-YEARS', { age: item.person.age })}</span>}
        </p>
      ) : (
        <p className="person-name muted">{t('O-UI-PERSON-UNKNOWN')}</p>
      )}
      <MissingCard flags={flags} />
      {card && (card.address || card.doorAccessNote) && (
        <dl className="person-facts">
          {fact('O-UI-ADDRESS', card.address, 'address')}
          {fact('O-UI-DOOR-NOTE', card.doorAccessNote)}
        </dl>
      )}
      {location && <LocationRow location={location} />}
      {card?.sameAddress && card.sameAddress.length > 0 && (
        <div className="same-address" data-testid="same-address">
          {card.sameAddress.map((x) => (
            <p key={x.protectedPersonId}>
              {t('O-UI-SAME-ADDRESS', { name: x.displayName })}
              {x.openEventId && onOpenEvent && (
                <>
                  {' '}
                  <button type="button" onClick={() => onOpenEvent(x.openEventId!)}>
                    {t('O-UI-SAME-ADDRESS-EVENT')}
                  </button>
                </>
              )}
            </p>
          ))}
        </div>
      )}
      <section className="medical-box">
        <h3>{t('O-UI-MEDICAL')}</h3>
        {!mine ? (
          <p className="muted">{t('O-UI-MEDICAL-LOCKED')}</p>
        ) : card === undefined && cardFailed ? (
          <p className="error" role="alert">
            {t('O-UI-MEDICAL-FAILED')}{' '}
            <button type="button" onClick={() => onRetryCard?.()}>
              {action('O-UI-MEDICAL-FAILED')}
            </button>
          </p>
        ) : card === undefined ? (
          <p className="muted" role="status">
            {t('O-UI-MEDICAL-LOADING')}
          </p>
        ) : med ? (
          <dl className="medical" data-testid="medical">
            {fact('O-UI-ALLERGIES', med.allergies?.join(', '), 'allergies')}
            {fact('O-UI-BLOOD-TYPE', med.bloodType, 'blood')}
            {fact('O-UI-CONDITIONS', med.conditions?.join(', '))}
            {fact('O-UI-MEDICATIONS', med.medications?.join(', '))}
            {fact('O-UI-MEDICAL-NOTES', med.notes)}
          </dl>
        ) : (
          <p className="muted">{t('O-UI-MEDICAL-NONE')}</p>
        )}
      </section>
      {warn && (
        <p className="warn" role="alert">
          {t('O-UI-COPY-BLOCKED')}
        </p>
      )}
      {children}
    </aside>
  );
}

/**
 * 05 konuşma metni (katalog O-SCRIPT-*); eksik alan "bilinmiyor". 112 adımında metin sunucudan doldurulur (T-024:
 * kişi, yaş, konum, tıbbi alanlar) ve okuma sırasıyla satır satır gelir (T-108; eski API'de tek metin). Metin kişi
 * bilgisi taşır: kopyala düğmesi yoktur. "Okundu" zaman damgası adıma yazılır.
 */
export function ScriptPanel(p: {
  step: StepView;
  vars: Record<string, string | number | null | undefined>;
  dispatch?: DispatchScript | null;
  onRead(): void;
}) {
  const is112 = p.step.kind === 'CALL_112';
  const lines = is112 ? p.dispatch?.lines : undefined;
  return (
    <section className="script no-copy" aria-labelledby="script-title">
      <h3 id="script-title">{t(is112 ? 'O-UI-SCRIPT' : 'O-UI-SCRIPT-ON-ANSWER')}</h3>
      {lines?.length ? (
        <ol className="script-lines" data-testid="script-lines">
          {lines.map((l) => (
            <li key={l.key}>{l.text}</li>
          ))}
        </ol>
      ) : (
        <p>{is112 && p.dispatch ? p.dispatch.text : t(p.step.script!, p.vars)}</p>
      )}
      {is112 && (
        <div className="row">
          <button type="button" onClick={p.onRead} disabled={!!p.step.scriptReadAt}>
            {t('O-UI-SCRIPT-READ')}
          </button>
        </div>
      )}
    </section>
  );
}

const OUTCOMES: CloseOutcome[] = ['OK', 'FALSE_ALARM', 'UNREACHABLE', 'TEST', 'EMERGENCY'];

const SUMMARY_LABEL: Record<SummaryCode, string> = {
  'F-SUM-OK': 'O-UI-SUM-OK',
  'F-SUM-112': 'O-UI-SUM-112',
  'F-SUM-FALSE': 'O-UI-SUM-FALSE',
  'F-SUM-UNREACHABLE': 'O-UI-SUM-UNREACHABLE',
};

export const DEFAULT_FOLLOW_UP_HOURS = 24;

/**
 * E-07 kapatma: sonuç zorunlu, not ≤ 2000, takip araması (varsayılan 24 saat; EMERGENCY'de zorunlu). Acil teyitli
 * olay yalnız EMERGENCY ile. T-108: kişiyle görüşülmeden "iyi" kapanışta not zorunlu gerekçedir; aileye özet bırakılır.
 */
export function ClosePanel(p: {
  allowed: CloseOutcome[];
  initialNote: string;
  /** Yazılan not olayın notunda da durur: vazgeçince kaybolmaz. */
  onNote?(v: string): void;
  busy: boolean;
  /**
   * Bu sonuçlarda "112 zincir dışında arandı" sorulur (aranmadıysa DISPATCH yok, amire uyarı): 112 adımı ulaşılmamış
   * acil kapanış ve ulaşılamayan SOS / düşme (denetim bulgu 4–5).
   */
  ask112For?: CloseOutcome[];
  /** T-108: kiminle görüşüldü; gerekçe zorunluluğu ve özet seçenekleri buna bağlı. */
  facts: CloseFacts;
  /** 112 zincirde arandı (kapanış penceresinde sorulmadan bilinen). */
  called112: boolean;
  priority: number;
  isTest: boolean;
  /**
   * Son denemede sunucunun verdiği hata; O-ERR-CLOSE-REASON not alanını işaretler, O-ERR-NEW-ALARM-SINCE seçilen
   * sonucu siler.
   */
  error?: unknown;
  /** T-113: olayın ekrandaki kaynak sayısı (`sourceSignalIds`); kapanışla gönderilir. Bilinmiyorsa gönderilmez. */
  sources?: number;
  /** T-113: bu olaya canlı gelen alarmlar. Pencere açıkken artarsa sonuç silinir, operatör yeniden karar verir. */
  alarm?: LiveAlarm;
  onSubmit(
    outcome: CloseOutcome,
    note: string,
    followUpAfterHours?: number,
    notified112?: boolean,
    familySummary?: FamilySummary,
    seenSources?: number,
  ): void;
  onCancel(): void;
}) {
  const choices = OUTCOMES.filter((o) => p.allowed.includes(o));
  const [notified112, setNotified112] = useState(false);
  const [outcome, setOutcome] = useState<CloseOutcome | null>(choices.length === 1 ? choices[0]! : null);
  const [note, setNote] = useState(p.initialNote);
  const [followUp, setFollowUp] = useState(false);
  const [hours, setHours] = useState(DEFAULT_FOLLOW_UP_HOURS);
  const forced = outcome === 'EMERGENCY';
  const plan = forced || followUp;
  const hoursOk = Number.isInteger(hours) && hours >= 1 && hours <= 168;
  // Sunucu istediyse (konsolun bilmediği bir değişiklik) sonuç değişene dek alan zorunlu kalır.
  const refused = p.error instanceof ApiError && p.error.code === 'O-ERR-CLOSE-REASON';
  const needsReason =
    closeNeedsReason(outcome, { ...p, reached: p.facts.reached }) ||
    (refused && (outcome === 'OK' || outcome === 'FALSE_ALARM'));
  const asks112 = !!outcome && !!p.ask112For?.includes(outcome);
  const summaryFacts = { ...p.facts, notified112: p.called112 || (asks112 && notified112) };
  const summaries = p.isTest ? [] : summaryChoices(outcome, summaryFacts);
  const [picked, setPicked] = useState<SummaryCode | '' | null>(null); // null: önerilen, '': gönderme
  const [familyNote, setFamilyNote] = useState('');
  const summary =
    picked === '' ? '' : picked && summaries.includes(picked) ? picked : suggestedSummary(outcome, summaryFacts);
  // T-113: karar, verildiği andaki alarmlara aittir. Yeni alarm (canlı, yenilenen ayrıntıda ya da sunucunun reddiyle
  // öğrenilen) seçili sonucu siler; gönderilen kaynak sayısı da ancak operatör yeniden seçerken güncel olur.
  const newAlarm = p.error instanceof ApiError && p.error.code === 'O-ERR-NEW-ALARM-SINCE' ? p.error : null;
  const [seen, setSeen] = useState({ sources: p.sources, alarms: p.alarm?.n ?? 0, refusal: null as unknown });
  const [renewed, setRenewed] = useState<'alarm' | 'source' | null>(null);
  const liveAlarm = (p.alarm?.n ?? 0) > seen.alarms;
  const newSource = (p.sources ?? 0) > (seen.sources ?? 0);
  if (liveAlarm || newSource || (newAlarm && newAlarm !== seen.refusal)) {
    setSeen({
      sources: newSource ? p.sources : seen.sources,
      alarms: p.alarm?.n ?? 0,
      refusal: newAlarm ?? seen.refusal,
    });
    setRenewed((was) => (liveAlarm ? 'alarm' : (was ?? 'source')));
    setOutcome(null);
    setPicked(null);
  }
  // Odak yalnız "Kapat" düğmesindeyse uyarıya geçer. Seçeneğe taşınmaz: not yazan operatörün boşluk tuşu sonuç seçmesin.
  const submit = useRef<HTMLButtonElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (renewed && document.activeElement === submit.current) alert.current?.focus();
  }, [seen, renewed]);
  const alarmLabel = renewed === 'alarm' ? liveAlarmLabel(p.alarm?.type) : null;
  const ready = !!outcome && (!plan || hoursOk) && (!needsReason || !!note.trim()) && !p.busy;
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (refused) noteRef.current?.focus();
  }, [refused, p.error]);
  return (
    <Modal>
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="close-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          setRenewed(null); // karar yeniden verildi
          p.onSubmit(
            outcome,
            note.trim(),
            plan ? hours : undefined,
            asks112 ? notified112 : undefined,
            summary ? { code: summary, ...(familyNote.trim() ? { note: familyNote.trim() } : {}) } : undefined,
            seen.sources,
          );
        }}
      >
        <h2 id="close-title">{t('O-UI-CLOSE')}</h2>
        {renewed && (
          <p ref={alert} tabIndex={-1} className="error" role="alert" data-testid="close-new-alarm">
            {newAlarm
              ? errorText(newAlarm)
              : alarmLabel
                ? t('O-UI-CLOSE-NEW-ALARM', { type: alarmLabel })
                : t('O-UI-CLOSE-NEW-SOURCE')}
          </p>
        )}
        <fieldset>
          <legend>{t('O-UI-OUTCOME')}</legend>
          {choices.map((o, i) => (
            <label key={o} className="radio">
              <input
                ref={i === 0 ? first : undefined}
                type="radio"
                name="outcome"
                value={o}
                checked={outcome === o}
                onChange={() => setOutcome(o)}
              />
              {t(`O-OUT-${o}`)}
            </label>
          ))}
        </fieldset>
        <label htmlFor="close-note">{t(needsReason ? 'O-UI-CLOSE-REASON' : 'O-UI-NOTE')}</label>
        <textarea
          ref={noteRef}
          id="close-note"
          aria-invalid={refused && needsReason ? true : undefined}
          aria-describedby={needsReason ? 'close-note-why' : undefined}
          value={note}
          required={needsReason}
          maxLength={2000}
          rows={3}
          onChange={(e) => {
            setNote(e.target.value);
            p.onNote?.(e.target.value);
          }}
        />
        {needsReason && (
          <p id="close-note-why" className="muted small">
            {t('O-UI-CLOSE-REASON-HINT')}
          </p>
        )}
        {!!p.error && !newAlarm && (
          <p className="error" role="alert">
            {errorText(p.error)}
          </p>
        )}
        <div className="row">
          <label className="radio">
            <input type="checkbox" checked={plan} disabled={forced} onChange={(e) => setFollowUp(e.target.checked)} />
            {t('O-UI-FOLLOWUP-PLAN')}
          </label>
          {plan && (
            <label className="hours">
              {t('O-UI-FOLLOWUP-HOURS')}
              <input type="number" min={1} max={168} value={hours} onChange={(e) => setHours(Number(e.target.value))} />
            </label>
          )}
        </div>
        {forced && <p className="muted small">{t('O-UI-FOLLOWUP-REQUIRED')}</p>}
        {asks112 && (
          <label className="radio">
            <input type="checkbox" checked={notified112} onChange={(e) => setNotified112(e.target.checked)} />
            {t('O-UI-CLOSE-NOTIFIED-112')}
          </label>
        )}
        {!!outcome && !p.isTest && (
          <div className="family-summary" data-testid="family-summary">
            <label htmlFor="close-summary">{t('O-UI-SUM')}</label>
            <select id="close-summary" value={summary} onChange={(e) => setPicked(e.target.value as SummaryCode | '')}>
              {summaries.map((c) => (
                <option key={c} value={c}>
                  {t(SUMMARY_LABEL[c])}
                </option>
              ))}
              <option value="">{t('O-UI-SUM-NONE')}</option>
            </select>
            {summary && (
              <>
                <label htmlFor="close-summary-note">{t('O-UI-SUM-NOTE')}</label>
                <input
                  id="close-summary-note"
                  value={familyNote}
                  maxLength={200}
                  onChange={(e) => setFamilyNote(e.target.value)}
                />
              </>
            )}
          </div>
        )}
        {plan && hoursOk && <p className="muted small">{t('O-UI-FOLLOWUP', { hours })}</p>}
        <div className="row end">
          <button type="button" onClick={p.onCancel}>
            {t('O-UI-CANCEL')}
          </button>
          <button ref={submit} type="submit" className="primary" disabled={!ready}>
            {action('O-UI-CLOSE')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

const DEVICE_TEXT: Record<DeviceState, string> = {
  starting: 'O-UI-PHONE-STARTING',
  'mic-denied': 'O-UI-PHONE-MIC-DENIED',
  'mic-none': 'O-UI-PHONE-MIC-NONE',
  ready: 'O-UI-PHONE-READY',
  fake: 'O-UI-PHONE-FAKE',
  unavailable: 'O-UI-PHONE-NONE',
  error: 'O-UI-PHONE-ERROR',
};
const DEVICE_TONE: Record<DeviceState, string> = {
  starting: 'muted',
  'mic-denied': 'warn',
  'mic-none': 'warn',
  ready: 'ok',
  fake: 'muted',
  unavailable: 'muted',
  error: 'warn',
};

const mmss = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

/**
 * T-051 telefon barı: cihaz durumu (mikrofon izni girişte), süren görüşmenin durumu ve süresi, beklet / devam,
 * konferansa aile ekle, aramayı bitir. Görüşme bilgisi sunucudaki arama kaydından (numara yok). Gelen SOS araması
 * çalarken Cevapla / Reddet (reddedilen ya da cevapsız arama sıradaki müsait operatöre geçer); arayanın açık olayı
 * varsa "Olayı aç", yoksa "Kişi ara". T-108: arama operatörün canlı aramasıdır, seçili olaya bağlı değildir.
 */
export function PhoneBar(p: {
  phone: PhoneSnapshot;
  call: CallView | null;
  now: number;
  busy: boolean;
  /** Süren arama ekranda seçili olmayan bir olayımdaysa o olay (T-108: bar canlı aramaya bağlı). */
  otherEventId?: string | null;
  /** Süren "Geri ara" görüşmesinin gelen arama kaydı. */
  callbackId?: string | null;
  /** Cevapsız gelen arama sayısı; uç yoksa null. */
  missed?: number | null;
  onSearch?(inboundId: string): void;
  onMissed?(): void;
  onHold(on: boolean): void;
  onAddFamily(): void;
  onHangup(): void;
  onAccept?(): void;
  onReject?(): void;
  onOpenEvent?(eventId: string): void;
  /** Olay düğmeleri (tablet ve masaüstü). */
  children?: ReactNode;
}) {
  const { call } = p;
  // Süre: görüşmenin "sürüyor"a geçtiği an (istemcide ilk görüldüğü an) başlar.
  const [since, setSince] = useState<{ id: string; at: number } | null>(null);
  const talking = call?.status === 'in-progress';
  useEffect(() => {
    if (talking && call && since?.id !== call.id) setSince({ id: call.id, at: Date.now() });
  }, [talking, call, since?.id]);
  const active = !!call && CALL_ACTIVE.includes(call.status);
  const elapsed = talking && since?.id === call!.id ? Math.max(0, Math.floor((p.now - since.at) / 1000)) : null;
  const ringing = p.phone.incoming ?? null;
  const inboundTalking = !!p.phone.inbound && p.phone.connected;
  // Sunucuda olaya bağlı kaydı olmayan görüşme (geri arama): yalnız yazılım telefonu bilir.
  const softOnly = p.phone.connected && !active && !inboundTalking;
  // Arayan yalnız kendi aramasında gösterilir: giden aramada bayat kayıt yanlış olayı açtırırdı.
  const caller: Caller | null =
    ringing ??
    (inboundTalking
      ? (p.phone.caller ?? null)
      : softOnly && p.callbackId
        ? { inboundId: p.callbackId, eventId: null, callerRole: null, callback: true }
        : null);
  const inboundEvent = caller?.eventId ?? null;
  return (
    <footer className="phonebar" aria-label={t('O-UI-PHONE')}>
      <strong>{t('O-UI-PHONE')}</strong>
      <span className={`phone-device ${DEVICE_TONE[p.phone.device]}`} data-testid="phone-device">
        {t(DEVICE_TEXT[p.phone.device])}
      </span>
      {ringing && (
        <span className="phone-inbound" role="alert" data-testid="phone-inbound">
          <strong>{t('O-UI-INBOUND')}</strong>
          <button type="button" className="ok" onClick={p.onAccept}>
            {t('O-UI-INBOUND-ACCEPT')}
          </button>
          <button type="button" onClick={p.onReject}>
            {t('O-UI-INBOUND-REJECT')}
          </button>
        </span>
      )}
      {caller && (
        <span className="phone-caller" data-testid="phone-caller">
          {callerText(caller)}
        </span>
      )}
      {caller && (!caller.eventId || isAmbiguous(caller)) && p.onSearch && (
        <button type="button" onClick={() => p.onSearch!(caller.inboundId)}>
          {t(isAmbiguous(caller) ? 'O-UI-CALLER-PICK' : 'O-UI-SEARCH')}
        </button>
      )}
      {inboundEvent && p.onOpenEvent && (
        <button type="button" onClick={() => p.onOpenEvent!(inboundEvent)}>
          {action('O-UI-INBOUND-EVENT')}
        </button>
      )}
      <span className="phone-call" data-testid="phone-call">
        <span role="status">
          {inboundTalking && !active ? (
            t('O-UI-INBOUND-TALKING')
          ) : softOnly ? (
            t('O-UI-PHONE-CONNECTED')
          ) : call && active ? (
            t(`O-CALL-${call.status}`)
          ) : (
            <span className="muted">{t('O-UI-PHONE-IDLE')}</span>
          )}
        </span>
        {call && active && (
          <>
            {elapsed !== null && <span className="phone-time">{mmss(elapsed)}</span>}
            {call.held && <span className="badge-held">{t('O-UI-PHONE-HELD')}</span>}
            {!!call.parties && <span className="muted">{t('O-UI-PHONE-PARTIES', { n: call.parties })}</span>}
          </>
        )}
      </span>
      {active && p.otherEventId && p.onOpenEvent && (
        <span className="phone-other" data-testid="phone-other">
          {t('O-UI-PHONE-OTHER-EVENT')}{' '}
          <button type="button" onClick={() => p.onOpenEvent!(p.otherEventId!)}>
            {action('O-UI-PHONE-OTHER-EVENT')}
          </button>
        </span>
      )}
      {!!p.missed && (
        <button type="button" className="missed" onClick={p.onMissed} data-testid="missed-calls">
          {t('O-UI-MISSED', { n: p.missed })}
        </button>
      )}
      {(active || inboundTalking || softOnly) && (
        <span className="phone-controls">
          {talking && (
            <>
              <button type="button" disabled={p.busy} onClick={() => p.onHold(!call.held)}>
                {t(call.held ? 'O-UI-PHONE-RESUME' : 'O-UI-PHONE-HOLD')}
              </button>
              <button type="button" disabled={p.busy} onClick={p.onAddFamily}>
                {t('O-UI-PHONE-ADD-FAMILY')}
              </button>
            </>
          )}
          <button type="button" className="hangup" disabled={p.busy} onClick={p.onHangup}>
            {t('O-UI-PHONE-HANGUP')}
          </button>
        </span>
      )}
      <span className="phone-actions">{p.children}</span>
    </footer>
  );
}

import type { AdminCoverageMetrics, StepResult } from '@yanimda/contracts';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';

import { alertText } from './components/Alerts';
import { CoverageMetricsView } from './components/CoverageBoard';
import { Dialog } from './components/Dialogs';
import { DispatchPanel } from './components/Dispatch';
import { Columns, Loading, Tile } from './components/Figures';
import { useLogoutGuard } from './components/LogoutGuard';
import {
  type AdminAnalytics,
  type AdminCall,
  type AdminHealth,
  type AuditRow,
  type DispatchView,
  errorText,
  type WellnessCheck,
} from './lib/api';
import type { Backend } from './lib/backend';
import { has, t } from './lib/i18n';
import { resultCode } from './lib/ladder';

/**
 * Yönetim ve çağrı merkezi paneli (/yonetim; amir ve yönetici). Sekmeler: genel bakış (analiz + sağlık), çağrılar
 * (kim kimi aradı, cevap, süre, ses kaydı — dinleme gerekçeli ve denetimli), 112 süreçleri, düzenli aramalar,
 * denetim kaydı. Masaüstünde tablo, telefonda kart.
 */
type Tab = 'overview' | 'coverage' | 'events' | 'calls' | 'dispatch' | 'wellness' | 'audit';
const TABS: Tab[] = ['overview', 'coverage', 'events', 'calls', 'dispatch', 'wellness', 'audit'];
const PERIODS = [1, 7, 30, 90];

/** Zaman damgası (25 Ara 16:17); sunucu boş verdiyse "–" (vaka dosyası alanları `string | null`). */
export const dt = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '–';
const pct = (v: number) => `%${Math.round(v * 100)}`;
/** Süre birimleri katalogdan (O-UI-SECONDS / O-UI-MINUTES); değer yoksa "–". */
export const sec = (v: number | null | undefined) =>
  v === null || v === undefined ? '–' : t('O-UI-SECONDS', { n: v });
export const mins = (v: number | null | undefined) =>
  v === null || v === undefined ? '–' : t('O-UI-MINUTES', { n: v });

export function AdminBoard({
  backend,
  operatorName,
  me,
  onBack,
  onLogout,
}: {
  backend: Backend;
  operatorName: string;
  me: string;
  onBack(): void;
  onLogout(): void;
}) {
  const api = backend.api;
  const guard = useLogoutGuard({ api, me, onLogout });
  const [tab, setTab] = useState<Tab>('overview');
  const [days, setDays] = useState(7);
  const [error, setError] = useState<string | null>(null);
  // Vaka dosyası: herhangi bir sekmeden olay kimliğiyle açılır.
  const [caseId, setCaseId] = useState<string | null>(null);
  // Analiz genel bakışın verisidir; operatör adları ötekilerde de buradan okunur.
  const analytics = useLoad<AdminAnalytics>(() => api.adminAnalytics(days), setError, [api, days]);
  // Dondurulmuş modülün sekmesi yok (sunucu bayrağı WELLNESS_ENABLED); analiz gelene dek de gösterilmez.
  const tabs = TABS.filter((x) => x !== 'wellness' || analytics.v?.wellness.enabled);
  const names = new Map(
    (analytics.v?.operators ?? []).flatMap((o) => (o.operatorName ? [[o.operatorId, o.operatorName]] : [])),
  );

  return (
    <div className="admin">
      <header className="topbar">
        <h1 className="brand">{t('O-UI-ADM-TITLE')}</h1>
        {tab !== 'dispatch' && (
          <label className="period">
            <span className="muted">{t('O-UI-ADM-PERIOD')}</span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {PERIODS.map((d) => (
                <option key={d} value={d}>
                  {t('O-UI-ADM-DAYS', { n: d })}
                </option>
              ))}
            </select>
          </label>
        )}
        <span className="spacer" />
        <button type="button" onClick={onBack}>
          {t('O-UI-SUP-BACK')}
        </button>
        <span className="operator">{operatorName}</span>
        <button type="button" onClick={guard.logout}>
          {t('O-UI-LOGOUT')}
        </button>
      </header>
      {guard.dialog}
      <nav className="admin-tabs" aria-label={t('O-UI-ADM-TITLE')}>
        {tabs.map((x) => (
          <button
            key={x}
            type="button"
            className={tab === x ? 'on' : ''}
            aria-current={tab === x ? 'page' : undefined}
            onClick={() => setTab(x)}
          >
            {t(`O-UI-ADM-TAB-${x.toUpperCase()}`)}
          </button>
        ))}
      </nav>
      {error && (
        <p className="error pad" role="alert">
          {error}
        </p>
      )}
      <main className="admin-main">
        {caseId && (
          <CaseFile api={api} eventId={caseId} names={names} onClose={() => setCaseId(null)} onError={setError} />
        )}
        {tab === 'overview' && <Overview api={api} analytics={analytics} onError={setError} />}
        {tab === 'coverage' && <CoverageTab api={api} days={days} onError={setError} />}
        {tab === 'events' && <Events api={api} days={days} onError={setError} onOpen={setCaseId} />}
        {tab === 'calls' && <Calls api={api} days={days} onError={setError} onOpen={setCaseId} />}
        {tab === 'dispatch' && <Dispatches api={api} onError={setError} />}
        {tab === 'wellness' && <Wellness api={api} days={days} onError={setError} names={names} />}
        {tab === 'audit' && <Audit api={api} days={days} onError={setError} names={names} />}
      </main>
    </div>
  );
}

type Api = Backend['api'];
type Part = { api: Api; days: number; onError(e: string | null): void };

interface Load<T> {
  v: T | null;
  failed: boolean;
  reload(): Promise<void>;
}
function useLoad<T>(fn: () => Promise<T>, onError: (e: string | null) => void, deps: unknown[]): Load<T> {
  const [v, setV] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  // Yalnız son istek ekrana yazılır: yavaş gelen eski arama yenisini ezmesin.
  const last = useRef(0);
  const reload = useCallback(async () => {
    const n = ++last.current;
    setFailed(false);
    try {
      const r = await fn();
      if (n !== last.current) return;
      setV(r);
      onError(null);
    } catch (e) {
      if (n !== last.current) return;
      setFailed(true);
      onError(t('O-UI-ERROR', { detail: errorText(e) }));
    }
  }, deps);
  useEffect(() => void reload(), [reload]);
  return { v, failed, reload };
}
const Pending = <T,>({ of }: { of: Load<T> }) => <Loading failed={of.failed} onRetry={() => void of.reload()} />;

/** Kod katalogda yoksa (sürüm farkı) ham kod gösterilir, satır kaybolmaz. */
const label = (key: string, code: string) => (has(key) ? t(key) : code);
/** Operatör kimliği → ad (analizdeki operatörlerden); bilinmeyen kimlik olduğu gibi. */
type Names = ReadonlyMap<string, string>;
const nameOf = (names: Names, id: string | null | undefined) => (id ? (names.get(id) ?? id) : null);
const actorLabel = (names: Names, kind: string, id: string | null) =>
  nameOf(names, id) ?? label(`O-UI-ADM-ACTOR-${kind}`, kind);

/** Kayıt tablosu: başlıklar sütun tanımından; telefonda her satır karta döner, ilk sütun kartın başlığı olur. */
interface Col<T> {
  head: string;
  cell(row: T): ReactNode;
  /** Sayı sütunu sağa yaslanır. */
  num?: boolean;
  /** Telefonda kart başlığı. */
  lead?: boolean;
  /** Satır düğmesi: başlıksız sütun. */
  act?: boolean;
  className?(row: T): string;
}
function Table<T>({ cols, rows, rowKey }: { cols: Col<T>[]; rows: T[]; rowKey(row: T): string }) {
  if (!rows.length) return <p className="muted">{t('O-UI-ADM-EMPTY')}</p>;
  const cls = (c: Col<T>, row?: T) =>
    [c.num && 'num', c.lead && 'lead', c.act && 'act', row !== undefined && c.className?.(row)]
      .filter(Boolean)
      .join(' ') || undefined;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            {cols.map((c) =>
              c.act ? (
                <td key={c.head} />
              ) : (
                <th key={c.head} scope="col" className={cls(c)}>
                  {c.head}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {cols.map((c) => (
                <td key={c.head} data-label={c.act ? undefined : c.head} className={cls(c, row)}>
                  {c.act ? c.cell(row) : <span>{c.cell(row)}</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** T-085 (S7.3) kapsama ve cihaz ölçüleri (yalnız toplamlar; en çok 90 gün). */
function CoverageTab({ api, days, onError }: Part) {
  const load = useLoad<AdminCoverageMetrics>(() => api.adminCoverageMetrics(days), onError, [api, days]);
  const m = load.v;
  if (!m) return <Pending of={load} />;
  return (
    <section className="sup-panel wide" aria-labelledby="adm-cov">
      <h2 id="adm-cov">{t('O-UI-ADM-TAB-COVERAGE')}</h2>
      <CoverageMetricsView m={m} />
    </section>
  );
}

function Overview({ api, onError, analytics }: Omit<Part, 'days'> & { analytics: Load<AdminAnalytics> }) {
  const health = useLoad<AdminHealth>(() => api.adminHealth(), onError, [api]);
  const a = analytics.v;
  const h = health.v;
  if (!a) return <Pending of={analytics} />;
  const kept = a.wellness.done + a.wellness.help + a.wellness.notified;
  const within = (code: string, v: string) => t(code, { v });
  return (
    <>
      <section className="sup-tiles kpis" aria-label={t('O-UI-ADM-TAB-OVERVIEW')}>
        <Tile
          label={t('O-UI-ADM-EVENTS')}
          value={a.events.real}
          notes={[t('O-UI-ADM-EMERGENCIES', { n: a.events.byOutcome.EMERGENCY ?? 0 })]}
        />
        <Tile
          label={t('O-UI-ADM-CLAIM-SLA')}
          value={sec(a.sla.claimP50Sec)}
          notes={[a.sla.claimP95Sec !== null && within('O-UI-ADM-P95', sec(a.sla.claimP95Sec))]}
        />
        <Tile
          label={t('O-UI-ADM-FIRST-CALL')}
          value={sec(a.sla.firstCallP50Sec)}
          notes={[a.sla.firstCallP95Sec !== null && within('O-UI-ADM-P95', sec(a.sla.firstCallP95Sec))]}
        />
        <Tile
          label={t('O-UI-ADM-112-ARRIVAL')}
          value={mins(a.dispatch.arrivalP50Min)}
          tone={a.dispatch.late > 0 ? 'danger' : null}
          notes={[
            t('O-UI-ADM-112-COUNT', { n: a.dispatch.total, late: a.dispatch.late }),
            a.dispatch.arrivalP90Min !== null && within('O-UI-ADM-P90', mins(a.dispatch.arrivalP90Min)),
          ]}
        />
        <Tile
          label={t('O-UI-ADM-ANSWER-RATE')}
          value={pct(a.calls.answerRate)}
          notes={[t('O-UI-ADM-CALLS', { n: a.calls.total })]}
        />
        <Tile
          label={t('O-UI-ADM-INBOUND')}
          value={a.inbound.total}
          tone={a.inbound.abandoned > 0 ? 'warn' : null}
          notes={[t('O-UI-ADM-INBOUND-NOTE', { answered: a.inbound.answered, abandoned: a.inbound.abandoned })]}
        />
        {a.wellness.enabled && (
          <Tile
            label={t('O-UI-ADM-WELLNESS')}
            value={a.wellness.planned ? pct(kept / a.wellness.planned) : '–'}
            tone={a.wellness.missed > 0 ? 'warn' : null}
            notes={[t('O-UI-ADM-WELLNESS-MISSED', { n: a.wellness.missed })]}
          />
        )}
        <Tile label={t('O-UI-ADM-FALSE-ALARM')} value={pct(a.falseAlarmRatio)} />
      </section>

      <section className="sup-panel daily" aria-labelledby="adm-daily">
        <h2 id="adm-daily">{t('O-UI-ADM-DAILY')}</h2>
        <Columns
          label={t('O-UI-ADM-DAILY')}
          maxLabel={(n) => t('O-UI-SUP-DEPTH-MAX', { n })}
          items={a.daily.slice(-14).map((d, i, all) => ({
            key: d.day,
            tick: (all.length - 1 - i) % 3 === 0 ? dayLabel(d.day) : '',
            value: d.events,
            part: Math.min(d.emergencies, d.events),
            text: t('O-UI-ADM-DAILY-POINT', { day: dayLabel(d.day), events: d.events, emergencies: d.emergencies }),
          }))}
        />
        <p className="legend">
          <span className="key part">{t('O-UI-ADM-DAILY-EMERGENCY')}</span>
          <span className="key main">{t('O-UI-ADM-DAILY-OTHER')}</span>
        </p>
      </section>

      <section className="sup-panel" aria-labelledby="adm-health">
        <h2 id="adm-health">{t('O-UI-ADM-HEALTH')}</h2>
        {!h ? (
          <Pending of={health} />
        ) : (
          <dl className="kv">
            <dt>{t('O-UI-ADM-HEALTH-QUEUE')}</dt>
            <dd>
              {h.queue.oldestSec === null
                ? h.queue.waiting
                : t('O-UI-ADM-HEALTH-QUEUE-VALUE', { n: h.queue.waiting, age: sec(h.queue.oldestSec) })}
            </dd>
            <dt>{t('O-UI-ADM-HEALTH-STAFF')}</dt>
            <dd>{h.staffOnline}</dd>
            <dt>{t('O-UI-ADM-HEALTH-112')}</dt>
            <dd className={h.dispatch.late > 0 ? 'late' : ''}>
              {h.dispatch.open} · {t('O-UI-DISPATCH-LATE')}: {h.dispatch.late}
            </dd>
            {h.wellness.enabled && (
              <>
                <dt>{t('O-UI-ADM-WELLNESS-MISSED-24H')}</dt>
                <dd className={h.wellness.missed24h > 0 ? 'late' : ''}>{h.wellness.missed24h}</dd>
              </>
            )}
            <dt>{t('O-UI-ADM-HEALTH-OUTBOX')}</dt>
            <dd>{t('O-UI-ADM-HEALTH-OUTBOX-VALUE', { core: h.outbox.core, side: h.outbox.side })}</dd>
            <dt>{t('O-UI-ADM-HEALTH-STUCK')}</dt>
            <dd className={h.outbox.dlq + h.outbox.sideDead > 0 ? 'late' : ''}>
              {t('O-UI-ADM-HEALTH-OUTBOX-VALUE', { core: h.outbox.dlq, side: h.outbox.sideDead })}
            </dd>
          </dl>
        )}
      </section>

      <section className="sup-panel wide" aria-labelledby="adm-ops">
        <h2 id="adm-ops">{t('O-UI-ADM-OPERATORS')}</h2>
        <Table
          rows={a.operators}
          rowKey={(o) => o.operatorId}
          cols={[
            { head: t('O-UI-ADM-COL-OPERATOR'), lead: true, cell: (o) => o.operatorName ?? o.operatorId },
            { head: t('O-UI-ADM-COL-CLAIMS'), num: true, cell: (o) => o.claims },
            { head: t('O-UI-ADM-COL-CLOSED'), num: true, cell: (o) => o.closed },
            { head: t('O-UI-ADM-COL-CALLS'), num: true, cell: (o) => `${o.calls} (${o.answered})` },
            { head: t('O-UI-ADM-COL-CLAIM-AVG'), num: true, cell: (o) => sec(rounded(o.avgClaimSec)) },
            { head: t('O-UI-ADM-COL-HANDLE'), num: true, cell: (o) => mins(rounded(o.avgHandleMin)) },
          ]}
        />
      </section>
    </>
  );
}
const rounded = (v: number | null) => (v === null ? null : Math.round(v));
/** "2026-12-25" → "25 Ara" (gün sunucunun gününe göre; saat dilimi kaydırmaz). */
const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });

function Calls({ api, days, onError, onOpen }: Part & { onOpen(id: string): void }) {
  const [only, setOnly] = useState<'all' | 'answered' | 'missed'>('all');
  const load = useLoad<AdminCall[]>(
    () => api.adminCalls(days, only === 'all' ? undefined : only === 'answered'),
    onError,
    [api, days, only],
  );
  const [asking, setAsking] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ id: string; url: string } | null>(null);
  useEffect(() => () => void (playing && URL.revokeObjectURL(playing.url)), [playing]);
  const play = async (id: string, reason: string) => {
    setAsking(null);
    try {
      setPlaying({ id, url: await api.recordingUrl(id, reason) });
    } catch (e) {
      onError(t('O-UI-ERROR', { detail: errorText(e) }));
    }
  };
  return (
    <section className="sup-panel wide" aria-labelledby="adm-calls">
      <div className="panel-head">
        <h2 id="adm-calls">{t('O-UI-ADM-TAB-CALLS')}</h2>
        <div className="seg" role="group" aria-label={t('O-UI-ADM-FILTER')}>
          {(['all', 'answered', 'missed'] as const).map((f) => (
            <button key={f} type="button" aria-pressed={only === f} onClick={() => setOnly(f)}>
              {t(`O-UI-ADM-CALLS-${f.toUpperCase()}`)}
            </button>
          ))}
        </div>
      </div>
      {asking && <PlayDialog onCancel={() => setAsking(null)} onPlay={(reason) => void play(asking, reason)} />}
      {!load.v ? (
        <Pending of={load} />
      ) : (
        <Table
          rows={load.v}
          rowKey={(c) => c.id}
          cols={[
            { head: t('O-UI-ADM-COL-TIME'), cell: (c) => dt(c.at) },
            { head: t('O-UI-ADM-COL-PERSON'), lead: true, cell: (c) => c.person ?? '–' },
            {
              head: t('O-UI-ADM-COL-DIRECTION'),
              cell: (c) =>
                `${t(`O-UI-ADM-DIR-${c.direction}`)}${c.eventType ? ` · ${t(`O-TYPE-${c.eventType}`)}` : ''}`,
            },
            { head: t('O-UI-ADM-COL-PARTY'), cell: (c) => partyLabel(c.party) },
            { head: t('O-UI-ADM-COL-OPERATOR'), cell: (c) => c.operatorName ?? c.operatorId ?? '–' },
            {
              head: t('O-UI-ADM-COL-ANSWER'),
              className: (c) => (c.answered ? '' : 'late'),
              cell: (c) =>
                c.answered || !c.result || c.result === 'REACHED'
                  ? t(c.answered ? 'O-UI-ADM-ANSWERED' : 'O-UI-ADM-NOT-ANSWERED')
                  : t(resultCode(c.result as StepResult)),
            },
            { head: t('O-UI-ADM-COL-DURATION'), num: true, cell: (c) => sec(c.durationSec) },
            {
              head: t('O-UI-ADM-RECORDING'),
              act: true,
              cell: (c) => (
                <>
                  {playing?.id === c.id ? (
                    <audio controls autoPlay src={playing.url} aria-label={t('O-UI-ADM-RECORDING')} />
                  ) : (
                    c.recording && (
                      <button type="button" onClick={() => setAsking(c.id)}>
                        {t('O-UI-ADM-PLAY')}
                      </button>
                    )
                  )}
                  {c.eventId && (
                    <button type="button" onClick={() => onOpen(c.eventId!)}>
                      {t('O-UI-ADM-OPEN-CASE')}
                    </button>
                  )}
                </>
              ),
            },
          ]}
        />
      )}
    </section>
  );
}

/** Kayıt dinleme gerekçesi: boş gerekçeyle dinlenmez, denetim kaydına yazılır. */
function PlayDialog({ onPlay, onCancel }: { onPlay(reason: string): void; onCancel(): void }) {
  const [reason, setReason] = useState('');
  const id = useId();
  useEscape(onCancel);
  return (
    <Dialog title={t('O-UI-ADM-RECORDING')} onSubmit={() => reason.trim() && onPlay(reason.trim())}>
      <label htmlFor={id}>{t('O-UI-ADM-PLAY-REASON')}</label>
      <input id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
      <div className="row end">
        <button type="button" onClick={onCancel}>
          {t('O-UI-CANCEL')}
        </button>
        <button type="submit" className="primary" disabled={!reason.trim()}>
          {t('O-UI-ADM-PLAY')}
        </button>
      </div>
    </Dialog>
  );
}
function useEscape(fn: () => void) {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && latest.current();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
}

const partyLabel = (p: string) => {
  const [kind, idx] = p.split(':');
  return idx ? `${t(`O-UI-ADM-PARTY-${kind}`)} ${idx}` : t(`O-UI-ADM-PARTY-${kind}`);
};

function Dispatches({ api, onError }: Omit<Part, 'days'>) {
  const load = useLoad<DispatchView[]>(() => api.dispatches(false), onError, [api]);
  if (!load.v) return <Pending of={load} />;
  const open = load.v.filter((d) => d.open);
  const closed = load.v.filter((d) => !d.open);
  return (
    <section className="sup-panel wide" aria-labelledby="adm-112">
      <h2 id="adm-112">{t('O-UI-ADM-TAB-DISPATCH')}</h2>
      {open.length > 0 && (
        <div className="open-dispatches">
          {open.map((d) => (
            <DispatchPanel key={d.eventId} api={api} eventId={d.eventId} initial={d} />
          ))}
        </div>
      )}
      {(closed.length > 0 || open.length === 0) && (
        <Table
          rows={closed}
          rowKey={(d) => d.eventId}
          cols={[
            { head: t('O-UI-ADM-COL-TIME'), lead: true, cell: (d) => dt(d.notifiedAt) },
            { head: t('O-UI-ADM-COL-STATUS'), cell: (d) => t(`O-DISPATCH-STAGE-${d.status}`) },
            {
              head: t('O-UI-ADM-COL-DURATION'),
              cell: (d) => (d.arrivalMin === null ? '–' : t('O-UI-DISPATCH-ARRIVAL', { min: d.arrivalMin })),
            },
            { head: t('O-UI-DISPATCH-HOSPITAL'), cell: (d) => d.hospital ?? '–' },
            { head: t('O-UI-DISPATCH-CASE'), cell: (d) => d.caseRef ?? '–' },
          ]}
        />
      )}
    </section>
  );
}

function Wellness({ api, days, onError, names }: Part & { names: Names }) {
  const load = useLoad<WellnessCheck[]>(() => api.wellnessChecks(days), onError, [api, days]);
  const why = (c: WellnessCheck) =>
    c.outcome && c.status === 'SKIPPED'
      ? ` · ${label(`O-UI-ADM-SKIP-${c.outcome}`, c.outcome)}`
      : c.outcome && c.status === 'MISSED'
        ? ` · ${label(`O-UI-ADM-MISS-${c.outcome}`, c.outcome)}`
        : '';
  return (
    <section className="sup-panel wide" aria-labelledby="adm-well">
      <h2 id="adm-well">{t('O-UI-ADM-TAB-WELLNESS')}</h2>
      {!load.v ? (
        <Pending of={load} />
      ) : (
        <Table
          rows={load.v}
          rowKey={(c) => c.id}
          cols={[
            { head: t('O-UI-ADM-COL-TIME'), cell: (c) => dt(c.dueAt) },
            { head: t('O-UI-ADM-COL-PERSON'), lead: true, cell: (c) => c.person ?? '–' },
            { head: t('O-UI-ADM-COL-CHANNEL'), cell: (c) => t(`O-UI-ADM-CHANNEL-${c.channel}`) },
            {
              head: t('O-UI-ADM-COL-STATUS'),
              className: (c) => (c.status === 'MISSED' ? 'late' : ''),
              cell: (c) => `${t(`O-UI-ADM-CHECK-${c.status}`)}${why(c)}`,
            },
            { head: t('O-UI-ADM-COL-OPERATOR'), cell: (c) => nameOf(names, c.operatorId) ?? '–' },
          ]}
        />
      )}
    </section>
  );
}

function Audit({ api, days, onError, names }: Part & { names: Names }) {
  const [action, setAction] = useState('');
  const find = action.trim();
  const load = useLoad<AuditRow[]>(() => api.adminAudit(days, find || undefined), onError, [api, days, find]);
  return (
    <section className="sup-panel wide" aria-labelledby="adm-audit">
      <div className="panel-head">
        <h2 id="adm-audit">{t('O-UI-ADM-TAB-AUDIT')}</h2>
        <label className="find">
          <span>{t('O-UI-ADM-AUDIT-ACTION')}</span>
          <input
            type="search"
            value={action}
            placeholder={t('O-UI-ADM-AUDIT-ACTION-HINT')}
            onChange={(e) => setAction(e.target.value)}
          />
        </label>
      </div>
      {!load.v ? (
        <Pending of={load} />
      ) : (
        <Table
          rows={load.v}
          rowKey={(r) => r.id}
          cols={[
            { head: t('O-UI-ADM-COL-TIME'), cell: (r) => dt(r.at) },
            { head: t('O-UI-ADM-COL-ACTOR'), lead: true, cell: (r) => actorLabel(names, r.actorKind, r.actorId) },
            { head: t('O-UI-ADM-COL-ACTION'), cell: (r) => <code>{r.action}</code> },
            {
              head: t('O-UI-ADM-COL-ENTITY'),
              cell: (r) => <code>{[r.entityType, r.entityId?.slice(0, 8)].filter(Boolean).join(' ') || '–'}</code>,
            },
          ]}
        />
      )}
    </section>
  );
}

type CaseFileView = Awaited<ReturnType<Api['adminCase']>>;
type EventRow = Awaited<ReturnType<Api['adminEvents']>>[number];

function Events({ api, days, onError, onOpen }: Part & { onOpen(id: string): void }) {
  const [q, setQ] = useState('');
  const find = q.trim();
  const load = useLoad<EventRow[]>(() => api.adminEvents(days, find || undefined), onError, [api, days, find]);
  return (
    <section className="sup-panel wide" aria-labelledby="adm-events">
      <div className="panel-head">
        <h2 id="adm-events">{t('O-UI-ADM-TAB-EVENTS')}</h2>
        <label className="find">
          <span>{t('O-UI-ADM-SEARCH')}</span>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      {!load.v ? (
        <Pending of={load} />
      ) : (
        <Table
          rows={load.v}
          rowKey={(e) => e.id}
          cols={[
            { head: t('O-UI-ADM-COL-TIME'), cell: (e) => dt(e.createdAt) },
            { head: t('O-UI-ADM-COL-PERSON'), lead: true, cell: (e) => e.person ?? '–' },
            {
              head: t('O-UI-ADM-COL-TYPE'),
              cell: (e) => (
                <>
                  <span className={`pri p${e.priority}`}>{t('O-UI-PRIORITY', { n: e.priority })}</span>{' '}
                  {t(`O-TYPE-${e.type}`)}
                  {e.isTest && <span className="flag-test">{t('O-UI-TEST')}</span>}
                </>
              ),
            },
            {
              head: t('O-UI-ADM-COL-STATUS'),
              cell: (e) =>
                `${t(`O-STATE-${e.state}`)}${e.outcome ? ` · ${label(`O-OUT-${e.outcome}`, e.outcome)}` : ''}`,
            },
            { head: t('O-UI-ADM-COL-112'), cell: (e) => (e.dispatch ? t(`O-DISPATCH-STAGE-${e.dispatch}`) : '–') },
            {
              head: t('O-UI-ADM-OPEN-CASE'),
              act: true,
              cell: (e) => (
                <button type="button" onClick={() => onOpen(e.id)}>
                  {t('O-UI-ADM-OPEN-CASE')}
                </button>
              ),
            },
          ]}
        />
      )}
    </section>
  );
}

/** Vaka dosyasındaki bir olay izi: saat, ne oldu, kim / ayrıntı. */
interface Trace {
  at?: string | null | undefined;
  what: string;
  more?: (string | null | undefined | false)[];
  late?: boolean;
}
function Traces({ title, items }: { title: string; items: Trace[] }) {
  if (!items.length) return null;
  return (
    <section>
      <h3>{title}</h3>
      <ol className="trace">
        {items.map((x, i) => (
          <li key={i} className={x.late ? 'late' : undefined}>
            <time>{x.at === undefined ? `${i + 1}.` : dt(x.at)}</time>
            <span>
              <strong>{x.what}</strong>
              {x.more?.some(Boolean) && <span className="trace-more">{x.more.filter(Boolean).join(' · ')}</span>}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * Vaka dosyası: olayın tüm izi (kim, ne zaman, kime, sonuç, 112, bildirim teslimi, uyarılar). Listenin üstünde yandan
 * açılır; Esc ya da dışına dokunmak kapatır, odak açan düğmeye döner.
 */
function CaseFile({
  api,
  eventId,
  onClose,
  onError,
  names,
}: {
  api: Api;
  eventId: string;
  onClose(): void;
  onError(e: string | null): void;
  names: Names;
}) {
  const load = useLoad<CaseFileView>(() => api.adminCase(eventId), onError, [api, eventId]);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => opener?.focus();
  }, []);
  const c = load.v;
  const ev = c?.event;
  return (
    <dialog
      ref={ref}
      className="drawer"
      aria-labelledby="case-title"
      data-testid="case-file"
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="drawer-sheet">
        <header>
          <div>
            <h2 id="case-title">{ev ? (ev.person ?? '–') : t('O-UI-ADM-CASE')}</h2>
            {ev && (
              <>
                <p>
                  <span className={`pri p${ev.priority}`}>{t('O-UI-PRIORITY', { n: ev.priority })}</span>{' '}
                  {t(`O-TYPE-${ev.type}`)} · {t(`O-STATE-${ev.state}`)}
                  {ev.outcome ? ` · ${label(`O-OUT-${ev.outcome}`, ev.outcome)}` : ''}
                </p>
                <p className="muted small">
                  {dt(ev.createdAt)} · {t('O-UI-ADM-SIGNALS', { n: ev.signals })}
                </p>
              </>
            )}
          </div>
          <button type="button" onClick={onClose}>
            {t('O-UI-WINDOW-CLOSE')}
          </button>
        </header>
        {!c || !ev ? (
          <Pending of={load} />
        ) : (
          <div className="drawer-body" tabIndex={0}>
            <Traces
              title={t('O-UI-ADM-CASE-TIMELINE')}
              items={c.transitions.map((x) => ({
                at: x.at,
                what: t(`O-STATE-${x.to}`),
                more: [actorLabel(names, x.actorKind, x.actorId), x.note],
              }))}
            />
            <Traces
              title={t('O-UI-STEPS')}
              items={c.steps.map((s) => ({
                what: `${t(`O-UI-ADM-PARTY-${s.kind}`)}${s.contactIndex ? ` ${s.contactIndex}` : ''}`,
                more: [
                  s.result ? t(resultCode(s.result)) : '–',
                  s.assessment && t(`O-ASSESS-${s.assessment}`),
                  s.reason,
                  s.note,
                ],
              }))}
            />
            <Traces
              title={t('O-UI-ADM-TAB-CALLS')}
              items={c.calls.map((x) => ({
                at: x.at,
                what: partyLabel(x.party),
                late: !x.answered,
                more: [
                  t(x.answered ? 'O-UI-ADM-ANSWERED' : 'O-UI-ADM-NOT-ANSWERED'),
                  x.durationSec !== null && sec(x.durationSec),
                  x.operatorName ?? nameOf(names, x.operatorId),
                  x.recording && t('O-UI-ADM-RECORDING'),
                ],
              }))}
            />
            {c.dispatch && (
              <Traces
                title={t('O-UI-DISPATCH')}
                items={c.dispatch.timeline.map((u) => ({
                  at: u.at,
                  what: t(`O-DISPATCH-STAGE-${u.status}`),
                  more: [t(`O-UI-DISPATCH-SOURCE-${u.source}`), u.note],
                }))}
              />
            )}
            <Traces
              title={`${t('O-UI-ADM-NOTIFICATIONS')} ${c.notifications.delivered}/${c.notifications.total}`}
              items={c.notifications.items.map((n) => ({
                at: n.createdAt,
                what: `${label(`O-UI-ADM-NOTICE-TO-${n.recipientKind.toUpperCase()}`, n.recipientKind.toUpperCase())} · ${label(`O-UI-ADM-NOTICE-${n.status.toUpperCase()}`, n.status.toUpperCase())}`,
                late: n.status === 'failed',
                more: [
                  label(`O-UI-ADM-NOTICE-VIA-${n.channel.toUpperCase()}`, n.channel.toUpperCase()),
                  n.fallback && t('O-UI-ADM-FALLBACK'),
                  n.deliveredAt && dt(n.deliveredAt),
                  n.code,
                ],
              }))}
            />
            <Traces
              title={t('O-UI-ALERTS')}
              items={c.alerts.map((a) => ({
                at: a.at,
                what: alertText({ code: a.code, eventType: ev.type }),
                more: [
                  a.ackedBy && t('O-UI-ALERTS-ACKED', { by: nameOf(names, a.ackedBy) ?? '', time: dt(a.ackedAt) }),
                ],
              }))}
            />
          </div>
        )}
      </div>
    </dialog>
  );
}

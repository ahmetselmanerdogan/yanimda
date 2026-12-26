import type { CoverageLevel, SupervisorCoverage, SupervisorCoverageBoard } from '@yanimda/contracts';
import { useCallback, useEffect, useState } from 'react';

import { AlertList, OncallTile } from './components/Alerts';
import { Banners } from './components/Banners';
import { CoverageBoardView } from './components/CoverageBoard';
import { useConfirm } from './components/Dialogs';
import { DispatchPanel } from './components/Dispatch';
import { Bars, Columns, Loading, Tile } from './components/Figures';
import { useLogoutGuard } from './components/LogoutGuard';
import { PartnerOpsPanel } from './components/PartnerOps';
import { VitalReviewsPanel } from './components/VitalReviews';
import type { DispatchView, SupervisorAlertView } from './lib/api';
import {
  ApiError,
  errorText,
  isUnsupported,
  OPERATOR_STATUSES,
  type OperatorCard,
  type OperatorStatus,
  type SlaBreach,
  type SupervisorDashboard,
} from './lib/api';
import type { Backend } from './lib/backend';
import { action, t } from './lib/i18n';
import { bannersOf, useOpsStatus } from './lib/ops';
import { disablePush, enablePush, type PushState, pushState } from './lib/push';
import { releasesTo, stateLabel } from './lib/queue';
import { clock } from './lib/sla';

const COVERAGE_LEVELS: CoverageLevel[] = ['FULL', 'BASIC', 'PHONE_ONLY', 'NIGHT', 'NONE'];
/** Yedek merkeze taşma: sunucuda bayrak var, yönlendirme yok. Çalışmayan düğme gösterilmez (T-108). */
const OVERFLOW_ROUTING: boolean = false;
const pct = (x: number) => `%${Math.round(x * 100)}`;
const sec = (n: number | null | undefined) => (n === null || n === undefined ? null : t('O-UI-SUP-SECONDS', { n }));
const hhmm = (iso: string) =>
  new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const hour = (iso: string) => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

/**
 * T-074 amir panosu (E-11): kuyruk derinliği (24 saat), operatör kartları, SLA ihlalleri, olay dağılımı, yanlış
 * alarm oranı; eylemler: uyarılar (aç, üstlen, ata), olayı kuyruğa döndür, operatör durumu, nöbetçi numarası. Veri WS'den 5 sn'de
 * bir (`dashboard`); ilk yükleme ve eylem sonrası REST.
 */
export function SupervisorBoard({
  backend,
  operatorName,
  onBack,
  onLogout,
  onAdmin,
  onOpenEvent,
  onMissed,
  me,
}: {
  backend: Backend;
  operatorName: string;
  onBack(): void;
  onLogout(): void;
  /** Yönetim paneline geçiş. */
  onAdmin?(): void;
  /** Olayı operatör konsolunda aç (`/konsol?event=<id>`). */
  onOpenEvent(eventId: string): void;
  /** Konsolda cevapsız aramalar listesi (`/konsol?missed=1`). */
  onMissed(): void;
  me: string;
}) {
  const api = backend.api;
  const [d, setD] = useState<SupervisorDashboard | null>(null);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(
    () =>
      api
        .dashboard()
        .then(setD)
        .catch((e: unknown) => setError(t('O-UI-ERROR', { detail: errorText(e) }))),
    [api],
  );
  // Kalıcı amir uyarıları (gördüm): 15 sn'de bir ve WS uyarısı gelince.
  const [alerts, setAlerts] = useState<SupervisorAlertView[] | null>(null);
  const [alertsFailed, setAlertsFailed] = useState(false);
  const loadAlerts = useCallback(
    () =>
      void api.alerts(true).then(
        (xs) => {
          setAlerts(xs);
          setAlertsFailed(false);
        },
        (e: unknown) => (isUnsupported(e) ? setAlerts([]) : setAlertsFailed(true)),
      ),
    [api],
  );
  useEffect(() => {
    loadAlerts();
    const id = setInterval(loadAlerts, 15_000);
    return () => clearInterval(id);
  }, [loadAlerts]);
  const ackAlert = (id: string) =>
    void api.ackAlert(id).then(
      () => setAlerts((xs) => xs?.filter((x) => x.id !== id) ?? null),
      (e: unknown) => setError(errorText(e)),
    );
  // PWA web push: amir uyarıları bu cihaza.
  const [push, setPush] = useState<PushState>('unsupported');
  useEffect(() => void pushState(api).then(setPush, () => undefined), [api]);
  const togglePush = () =>
    void (push === 'on' ? disablePush(api) : enablePush(api)).then(setPush, (e: unknown) => setError(errorText(e)));
  // 112 süreçleri (olay kapansa da sürer): 15 sn'de bir.
  const [dispatches, setDispatches] = useState<DispatchView[] | null>(null);
  const [dispatchesFailed, setDispatchesFailed] = useState(false);
  const loadDispatches = useCallback(
    () =>
      void api.dispatches(true).then(
        (xs) => {
          setDispatches(xs);
          setDispatchesFailed(false);
        },
        (e: unknown) => (isUnsupported(e) ? setDispatches([]) : setDispatchesFailed(true)),
      ),
    [api],
  );
  useEffect(() => {
    loadDispatches();
    const id = setInterval(loadDispatches, 15_000);
    return () => clearInterval(id);
  }, [loadDispatches]);
  // T-089 (S7.2, S4.11) filo kapsaması: seviye başına kişi, akşam planlı şarj (sunucu taraması 30 sn).
  const [coverage, setCoverage] = useState<SupervisorCoverage | null>(null);
  // T-089 (S7.2): uyanıkken YOK, kronik boşluk, çevrimdışı köprüler, ulaşılamama, üstlenilmeyen P1, 112 (60 sn).
  const [board, setBoard] = useState<SupervisorCoverageBoard | null>(null);
  useEffect(() => {
    const load = () => void api.coverageBoard().then(setBoard, () => undefined);
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [api]);
  useEffect(() => {
    const load = () => void api.supervisorCoverage().then(setCoverage, () => undefined);
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [api]);
  useEffect(() => void reload(), [reload]);
  useEffect(
    () =>
      backend.connect({
        onStatus: setOnline,
        onMessage: (m) => {
          if (m.type === 'dashboard') setD(m.dashboard);
          else if (m.type === 'alert') loadAlerts();
        },
      }),
    [backend, loadAlerts],
  );

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
      return true;
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 409
          ? e.code
            ? errorText(e)
            : t('O-UI-CONFLICT')
          : t('O-UI-ERROR', { detail: errorText(e) }),
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const { ask, dialog } = useConfirm();
  /** Olay o anda çalışılan biri olabilir: kimin elinden alındığı ve nereye gideceği yazılıp sorulur. */
  const unclaim = async (o: OperatorCard, e: OperatorCard['open'][number]) => {
    const q = releasesTo(e.state) === 'ownerless' ? 'O-UI-SUP-UNCLAIM-ORPHAN' : 'O-UI-SUP-UNCLAIM-CONFIRM';
    const text = t(q, { type: t(`O-TYPE-${e.type}`), operator: o.name ?? o.subject });
    if (await ask({ title: t('O-UI-SUP-UNCLAIM'), text, confirm: action('O-UI-SUP-UNCLAIM') }))
      await act(() => api.unclaim(e.eventId));
  };
  const guard = useLogoutGuard({ api, me, onLogout }); // amir de olay üstlenebilir
  const banners = bannersOf({ status: useOpsStatus(api), authGrace: backend.authGrace?.() ?? false });
  const waiting = d?.queue.reduce((a, q) => a + q.waiting, 0) ?? 0;
  const oldestWait = Math.max(0, ...(d?.queue.map((q) => q.oldestWaitSec ?? 0) ?? []));
  const lateDispatches = (dispatches ?? []).filter((x) => x.arrivalLate && x.arrivalMin === null).length;
  return (
    <div className="supervisor">
      <header className="topbar">
        <h1 className="brand">{t('O-UI-SUP-TITLE')}</h1>
        <span className={`conn ${online ? 'on' : 'off'}`} role="status">
          {online ? t('O-UI-ONLINE') : t('O-UI-OFFLINE')}
        </span>
        {d && <span className="muted small">{t('O-UI-SUP-UPDATED', { time: hhmm(d.at) })}</span>}
        <span className="spacer" />
        {(push === 'on' || push === 'off') && (
          <button type="button" aria-pressed={push === 'on'} onClick={togglePush}>
            {t(push === 'on' ? 'O-UI-PUSH-ON' : 'O-UI-PUSH-OFF')}
          </button>
        )}
        {push === 'denied' && <span className="muted small">{t('O-UI-PUSH-DENIED')}</span>}
        {onAdmin && (
          <button type="button" onClick={onAdmin}>
            {t('O-UI-ADM-TITLE')}
          </button>
        )}
        <button type="button" onClick={onBack}>
          {t('O-UI-SUP-BACK')}
        </button>
        <span className="operator">{operatorName}</span>
        <button type="button" onClick={guard.logout}>
          {t('O-UI-LOGOUT')}
        </button>
      </header>
      <Banners items={banners} />
      {guard.dialog}
      {dialog}
      {error && (
        <p className="error pad" role="alert">
          {error}
        </p>
      )}
      {!d && <Loading failed={!!error} onRetry={() => void reload()} />}
      {d && (
        <main className="sup-grid">
          <AlertList
            alerts={alerts}
            failed={alertsFailed}
            onRetry={loadAlerts}
            operators={d.operators}
            busy={busy}
            onAck={ackAlert}
            onOpen={onOpenEvent}
            onClaim={(id) =>
              void act(async () => {
                await api.claim(id);
                onOpenEvent(id);
              })
            }
            onAssign={(id, operatorId) =>
              void act(async () => {
                await api.assignEvent(id, operatorId);
                loadAlerts();
              })
            }
            onManual={(a, personId, type) =>
              void act(async () => {
                const { eventId } = await api.manualEvent(personId, type, t('O-UI-ALERT-MANUAL-REASON'));
                void api.ackAlert(a.id).catch(() => undefined); // kişiyle artık bu amir ilgileniyor
                onOpenEvent(eventId);
              })
            }
            onMissed={onMissed}
          />
          <section className="sup-tiles now" aria-label={t('O-UI-SUP-TITLE')}>
            <Tile
              label={t('O-UI-SUP-WAITING')}
              value={waiting}
              testId="tile-waiting"
              tone={oldestWait > d.sla.claimSec ? 'danger' : null}
              notes={[waiting > 0 && t('O-UI-SUP-WAITING-NOTE', { wait: clock(oldestWait) })]}
            />
            <Tile
              label={t('O-UI-SUP-INBOUND')}
              value={d.inbound.queued}
              testId="tile-inbound"
              tone={d.inbound.queued > 0 ? 'danger' : null}
              notes={[
                (d.inbound.queued > 0 || d.inbound.ringing > 0) &&
                  t('O-UI-SUP-INBOUND-NOTE', {
                    ringing: d.inbound.ringing,
                    wait: d.inbound.oldestQueuedSec === null ? '–' : clock(d.inbound.oldestQueuedSec),
                  }),
              ]}
            />
            <Tile label={t('O-UI-SUP-IN-PROGRESS')} value={d.inProgress} />
            <Tile
              label={t('O-UI-SUP-112')}
              value={dispatches ? dispatches.filter((x) => x.open).length : '–'}
              tone={lateDispatches ? 'danger' : null}
              notes={[lateDispatches > 0 && t('O-UI-SUP-112-LATE', { n: lateDispatches })]}
            />
            <Tile
              label={t('O-UI-SUP-FREE-OPS')}
              value={freeOperators(d.operators)}
              testId="tile-free"
              tone={freeOperators(d.operators) === 0 ? 'warn' : null}
              notes={[t('O-UI-SUP-BUSY-OPS', { n: d.activeOperators })]}
            />
          </section>

          <div className="sup-main">
            <section className="sup-panel">
              <h2>{t('O-UI-SUP-OPERATORS')}</h2>
              {d.operators.length === 0 ? (
                <p className="muted">{t('O-UI-SUP-OPERATORS-NONE')}</p>
              ) : (
                <div className="op-rows">
                  {d.operators.map((o) => (
                    <OperatorRow
                      key={o.subject}
                      o={o}
                      now={Date.parse(d.at)}
                      busy={busy}
                      onStatus={(s) => void act(() => api.setOperatorStatus(o.subject, s))}
                      onUnclaim={(e) => void unclaim(o, e)}
                    />
                  ))}
                </div>
              )}
            </section>

            <section className="sup-panel">
              <h2>{t('O-UI-SUP-BREACHES')}</h2>
              <Breaches rows={d.slaBreaches} sla={d.sla} operators={d.operators} />
            </section>
          </div>

          <div className="sup-side">
            <section className="sup-panel" data-testid="dispatches">
              <h2>{t('O-UI-DISPATCH-OPEN-LIST')}</h2>
              {dispatches && dispatchesFailed && <p className="warn">{t('O-UI-STALE')}</p>}
              {!dispatches ? (
                <Loading failed={dispatchesFailed} onRetry={loadDispatches} />
              ) : dispatches.length === 0 ? (
                <p className="muted">{t('O-UI-DISPATCH-NONE')}</p>
              ) : (
                dispatches.map((x) => <DispatchPanel key={x.eventId} api={api} eventId={x.eventId} initial={x} />)
              )}
            </section>

            <section className="sup-panel shift" aria-labelledby="sup-shift-title">
              <h2 id="sup-shift-title">{t('O-UI-SUP-SHIFT')}</h2>
              <div className="setting" data-testid="auto-assign">
                <h3>{t('O-UI-SUP-AUTO-ASSIGN')}</h3>
                <div className="setting-row">
                  <p>{t(d.autoAssign.enabled ? 'O-UI-SUP-AUTO-ASSIGN-ON' : 'O-UI-SUP-AUTO-ASSIGN-OFF')}</p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void act(() => api.setAutoAssign(!d.autoAssign.enabled))}
                  >
                    {action(d.autoAssign.enabled ? 'O-UI-SUP-AUTO-ASSIGN-ON' : 'O-UI-SUP-AUTO-ASSIGN-OFF')}
                  </button>
                </div>
                <p className="muted small">
                  {t('O-UI-SUP-AUTO-ASSIGN-STATS', {
                    offered: d.autoAssign.last24h.offered,
                    accepted: d.autoAssign.last24h.accepted,
                    missed: d.autoAssign.last24h.missed,
                    p50:
                      d.autoAssign.last24h.acceptP50Sec === null
                        ? '—'
                        : clock(Math.round(d.autoAssign.last24h.acceptP50Sec)),
                  })}
                </p>
              </div>
              <OncallTile oncall={d.oncall} busy={busy} onSave={(p) => act(() => api.setOncall(p))} />
              {OVERFLOW_ROUTING && (
                <div className="setting" data-testid="overflow">
                  <h3>{t('O-UI-SUP-OVERFLOW')}</h3>
                  <div className="setting-row">
                    <p>{t(d.overflow.enabled ? 'O-UI-SUP-OVERFLOW-ON' : 'O-UI-SUP-OVERFLOW-OFF')}</p>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act(() => api.setOverflow(!d.overflow.enabled))}
                    >
                      {action(d.overflow.enabled ? 'O-UI-SUP-OVERFLOW-ON' : 'O-UI-SUP-OVERFLOW-OFF')}
                    </button>
                  </div>
                </div>
              )}
            </section>
          </div>

          <section className="sup-panel wide" aria-labelledby="sup-day-title">
            <h2 id="sup-day-title">{t('O-UI-SUP-DAY')}</h2>
            <div className="day">
              <div className="day-figures">
                <Tile label={t('O-UI-SUP-CLOSED-24H')} value={d.last24h.closed} />
                <Tile
                  label={t('O-UI-SUP-CLAIM')}
                  value={sec(d.last24h.claim.p50Sec) ?? '–'}
                  tone={d.last24h.claim.overSlaCount > 0 ? 'warn' : null}
                  notes={[
                    d.last24h.claim.overSlaCount > 0 &&
                      t('O-UI-SUP-OVER-SLA', { sec: d.sla.claimSec, n: d.last24h.claim.overSlaCount }),
                    d.last24h.claim.p95Sec !== null &&
                      t('O-UI-ADM-P95', { v: t('O-UI-SUP-SECONDS', { n: d.last24h.claim.p95Sec }) }),
                  ]}
                />
                <Tile
                  label={t('O-UI-SUP-FALSE-ALARM', { days: d.falseAlarms.windowDays })}
                  value={pct(d.falseAlarms.ratio)}
                  notes={[
                    ...Object.entries(d.falseAlarms.byCause)
                      .filter(([, n]) => n > 0)
                      .map(([c, n]) => `${t(`O-UI-SUP-CAUSE-${c}`)}: ${n}`),
                    t('O-UI-SUP-REPEAT', { n: d.falseAlarms.repeatPersons }),
                  ]}
                />
              </div>
              <div>
                <h3>{t('O-UI-SUP-QUEUE-DEPTH')}</h3>
                <Columns
                  label={t('O-UI-SUP-QUEUE-DEPTH')}
                  maxLabel={(n) => t('O-UI-SUP-DEPTH-MAX', { n })}
                  items={d.queueDepth24h.map((p, i, all) => ({
                    key: p.at,
                    tick: (all.length - 1 - i) % 6 === 0 ? hour(p.at) : '',
                    value: p.depth,
                    text: t('O-UI-SUP-DEPTH-POINT', { hour: hour(p.at), depth: p.depth, entered: p.entered }),
                  }))}
                />
              </div>
              <div>
                <h3>{t('O-UI-SUP-BY-TYPE')}</h3>
                <Bars
                  rows={Object.entries(d.byType24h)
                    .sort(([, a], [, b]) => b - a)
                    .map(([k, n]) => ({ key: k, label: t(`O-TYPE-${k}`), n }))}
                  empty={t('O-UI-SUP-BY-TYPE-NONE')}
                />
              </div>
            </div>
          </section>

          {(coverage || board) && (
            <section className="sup-panel wide" data-testid="sup-coverage" aria-labelledby="sup-coverage-title">
              <h2 id="sup-coverage-title">
                {t('O-UI-SUP-COVERAGE')}
                {coverage && (
                  <span className="muted h-note">{t('O-UI-SUP-COVERAGE-TOTAL', { n: coverage.total })}</span>
                )}
              </h2>
              {coverage && (
                <Bars
                  empty=""
                  rows={[
                    ...COVERAGE_LEVELS.map((l) => ({
                      key: l,
                      label: t(`O-UI-COVERAGE-${l}`),
                      n: coverage.counts[l],
                      share: coverage.total ? pct(coverage.counts[l] / coverage.total) : '–',
                      danger: l === 'NONE',
                      testId: `coverage-${l}`,
                    })),
                    {
                      key: 'planned',
                      label: t('O-UI-COVERAGE-PLANNED'),
                      n: coverage.plannedCharging,
                      share: coverage.total ? pct(coverage.plannedCharging / coverage.total) : '–',
                      testId: 'coverage-planned',
                    },
                  ]}
                />
              )}
              {board && <CoverageBoardView board={board} now={Date.parse(board.at)} />}
            </section>
          )}

          <PartnerOpsPanel api={api} onError={setError} />
          <VitalReviewsPanel api={api} onError={setError} />
        </main>
      )}
    </div>
  );
}

/** Teklif alabilecek operatör: bağlı, müsait, yanıt veriyor ve elinde olay yok. */
export const freeOperators = (xs: OperatorCard[]): number =>
  xs.filter((o) => o.online && o.status === 'AVAILABLE' && !o.notResponding && o.open.length === 0).length;

function Breaches({
  rows,
  sla,
  operators,
}: {
  rows: SlaBreach[];
  sla: SupervisorDashboard['sla'];
  operators: OperatorCard[];
}) {
  if (!rows.length) return <p className="muted">{t('O-UI-SUP-BREACHES-NONE')}</p>;
  const name = (sub: string | null) => (sub ? (operators.find((o) => o.subject === sub)?.name ?? sub) : '');
  return (
    <table className="breaches">
      <thead className="sr-only">
        <tr>
          <th scope="col">{t('O-UI-ADM-COL-TIME')}</th>
          <th scope="col">{t('O-UI-ADM-COL-TYPE')}</th>
          <th scope="col">{t('O-UI-SUP-COL-BREACH')}</th>
          <th scope="col">{t('O-UI-SUP-COL-WAIT')}</th>
          <th scope="col">{t('O-UI-ADM-COL-OPERATOR')}</th>
          <th scope="col">{t('O-UI-ADM-COL-STATUS')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((b) => (
          <tr
            key={`${b.eventId}:${b.kind}`}
            data-testid="sla-breach"
            data-event-id={b.eventId}
            className={b.live ? 'live' : undefined}
          >
            <td>
              <time>{hhmm(b.at)}</time>
            </td>
            <td>
              {t('O-UI-PRIORITY', { n: b.priority })} {t(`O-TYPE-${b.type}`)}
            </td>
            <td>{t(`O-UI-SUP-BREACH-${b.kind}`, { sec: b.kind === 'CLAIM' ? sla.claimSec : sla.firstCallSec })}</td>
            <td className="num">{sec(b.waitedSec)}</td>
            <td>{name(b.operatorId)}</td>
            <td>{b.live && <span className="badge-live">{t('O-UI-SUP-LIVE')}</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function OperatorRow({
  o,
  now,
  busy,
  onStatus,
  onUnclaim,
}: {
  o: OperatorCard;
  now: number;
  busy: boolean;
  onStatus(s: OperatorStatus): void;
  onUnclaim(e: OperatorCard['open'][number]): void;
}) {
  return (
    <article className={`op-row s-${o.status}`} data-testid="operator-card" data-subject={o.subject}>
      <div className="op-who">
        <strong>{o.name ?? o.subject}</strong>
        <span className={`op-link${o.online ? ' on' : ''}`}>
          {t(o.online ? 'O-UI-SUP-CONNECTED' : 'O-UI-SUP-DISCONNECTED')}
        </span>
        {o.notResponding && (
          <span className="op-flag" data-testid="not-responding">
            {t('O-UI-SUP-NOT-RESPONDING')}
          </span>
        )}
      </div>
      <select
        aria-label={`${o.name ?? o.subject}: ${t('O-UI-SUP-STATUS')}`}
        value={o.status}
        disabled={busy}
        onChange={(e) => onStatus(e.target.value as OperatorStatus)}
      >
        {OPERATOR_STATUSES.map((s) => (
          <option key={s} value={s}>
            {t(`O-UI-SUP-STATUS-${s}`)}
          </option>
        ))}
      </select>
      <div className="op-work">
        {o.open.length === 0 && <span className="muted">{t('O-UI-SUP-OP-IDLE')}</span>}
        {o.open.map((e) => (
          <div key={e.eventId} className="op-event">
            <span>
              {t('O-UI-PRIORITY', { n: e.priority })} {t(`O-TYPE-${e.type}`)} · {t(stateLabel(e, now))}
            </span>
            <button type="button" disabled={busy} title={t('O-UI-SUP-UNCLAIM')} onClick={() => onUnclaim(e)}>
              {action('O-UI-SUP-UNCLAIM')}
            </button>
          </div>
        ))}
      </div>
      <p className="op-stats">
        {t('O-UI-SUP-OP-STATS', { claims: o.claims24h, avg: o.avgClaimSec ?? '–', closed: o.closed24h })}
      </p>
    </article>
  );
}

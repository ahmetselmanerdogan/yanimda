import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { alertText } from './components/Alerts';
import { Banners } from './components/Banners';
import { DevicePanel } from './components/Devices';
import {
  BreakDialog,
  EscalateDialog,
  HandoverDialog,
  type HandoverTarget,
  LogoutDialog,
  SoundCheckDialog,
} from './components/Dialogs';
import { DispatchPanel } from './components/Dispatch';
import { EventCard, type OperatorResult } from './components/EventCard';
import { MissedCallsDialog, PersonSearchDialog } from './components/Inbound';
import { ClosePanel, PersonPanel, PhoneBar, TopBar } from './components/Panels';
import { QueueList } from './components/Queue';
import { VitalsPanel } from './components/Vitals';
import {
  ApiError,
  type BreakReason,
  CALL_ACTIVE,
  type CloseOutcome,
  type DispatchScript,
  errorText,
  type EscalateReason,
  type EventWithChain,
  type FamilySummary,
  isUnsupported,
  type OperatorStatus,
  type PersonCard,
  type SelfStatus,
  type StepResultBody,
  type TelephonyConfig,
} from './lib/api';
import type { Backend } from './lib/backend';
import { clearEventParam, type DeskCall, deskTalking, eventParam, nextDesk, useLiveCall } from './lib/calls';
import { asksWithPerson, canSayOk, NO_TRIAGE, personReached, triageAnswered } from './lib/card';
import { promptPending, welfareReasonCode } from './lib/devices';
import { t } from './lib/i18n';
import { commandFor, isEditing, type Mode } from './lib/keys';
import { isDeviceStep } from './lib/ladder';
import { bannersOf, useMissedCalls, useOpsStatus } from './lib/ops';
import {
  byUrgency,
  canTakeOver,
  HELD,
  heldBy,
  isOrphan,
  keepSelection,
  newOffer,
  offerFor,
  overdueMine,
  queueReducer,
  waitingAlarms,
} from './lib/queue';
import { RingScheduler, TALKING_VOLUME } from './lib/ring';
import { type IncomingSos, type PhoneSnapshot, startSoftphone } from './lib/softphone';
import {
  alertSound,
  confirmSound,
  deadlineSound,
  soundConfirmed,
  type SoundState,
  unlockSound,
  watchSound,
} from './lib/sound';
import { type Pane, useViewport } from './lib/viewport';

/** Kilit P1/P2'de 90 sn; arka plandaki sekme zamanlayıcıyı dakikada bire indirse de yetişir. */
const HEARTBEAT_MS = 15_000;
/** Hoparlör testi yapılmadan Müsait görünen operatör bu süre sonunda molaya alınır (T-108). */
const SOUND_CHECK_MS = 30_000;

/** T-023 operatör konsolu: düzen 04 "Operatör konsolu" (üst bar, kuyruk, olay kartı, kişi paneli, telefon barı). */
export interface Operator {
  sub: string;
  name: string;
}

export function Console({
  operator,
  backend,
  training = false,
  onLogout,
  onSupervisor,
  onAdmin,
}: {
  operator: Operator;
  backend: Backend;
  training?: boolean;
  onLogout(): void;
  /** T-074: amir ise panoya geçiş. */
  onSupervisor?(): void;
  /** Amir / yönetici: yönetim paneline geçiş. */
  onAdmin?(): void;
}) {
  const me = operator.sub;
  const operatorName = operator.name;
  const api = backend.api;

  const [queue, dispatch] = useReducer(queueReducer, { items: [] });
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<EventWithChain | null>(null);
  const [mode, setMode] = useState<Mode>('normal');
  const [withPerson, setWithPerson] = useState<boolean | null>(null);
  const [triage, setTriage] = useState(NO_TRIAGE);
  const [soundOk, setSoundOk] = useState(() => training || soundConfirmed(me));
  const [dialog, setDialog] = useState<'sound' | 'break' | 'search' | 'missed' | 'handover' | 'logout' | null>(() =>
    soundOk ? null : 'sound',
  );
  const [note, setNote] = useState('');
  const [skipReason, setSkipReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [online, setOnline] = useState(false);
  const [offlineAt, setOfflineAt] = useState<number | null>(null);
  const [inbound, setInbound] = useState<{ queued: number; oldestQueuedSec: number | null }>({
    queued: 0,
    oldestQueuedSec: null,
  });
  // Duyarlı düzen: telefonda tek bölme (kuyruk / olay / kişi), tablette kişi paneli çekmece.
  const viewport = useViewport();
  const [pane, setPane] = useState<Pane>('queue');
  const [personOpen, setPersonOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const skipRef = useRef<HTMLInputElement>(null);
  const prevItems = useRef(queue.items);

  /** Ekrandaki sıra: 112 sınırı geçen olaylar en üstte (T-108). Ok tuşları da bu sırayı izler. */
  const rows = byUrgency(queue.items, now);
  const item = queue.items.find((i) => i.eventId === selected) ?? null;
  const ev = detail && detail.event.id === selected ? detail.event : null;
  const chain = detail && detail.event.id === selected ? detail.chain : null;
  const mine = !!ev && ev.operatorId === me && HELD.includes(ev.state);
  const current = chain?.steps.find((s) => s.n === chain.current) ?? null;
  const [dispatchScript, setDispatchScript] = useState<DispatchScript | null>(null);
  const need112 = mine && current?.kind === 'CALL_112' ? selected : null;
  useEffect(() => {
    setDispatchScript(null);
    if (!need112) return;
    api
      .dispatchScript(need112)
      .then((d) => selectedRef.current === need112 && setDispatchScript(d))
      .catch(() => undefined); // metin katalogdan "bilinmiyor" alanlarıyla gösterilir
  }, [need112, api]);

  // T-040 kişi kartı (tıbbi özet): yalnız olay bendeyken, olay başına bir kez.
  const [card, setCard] = useState<{ id: string; card: PersonCard | null } | null>(null);
  const [cardFailed, setCardFailed] = useState<string | null>(null);
  const [cardTry, setCardTry] = useState(0);
  const needCard = mine ? selected : null;
  useEffect(() => {
    if (!needCard || card?.id === needCard) return;
    setCardFailed(null);
    api
      .personCard(needCard)
      .then((c) => selectedRef.current === needCard && setCard({ id: needCard, card: c }))
      .catch(() => selectedRef.current === needCard && setCardFailed(needCard));
  }, [needCard, card?.id, api, cardTry]);

  // Açılması istenen olay: `?event=` (bildirim, amir panosu) ya da elle açılan. Kuyrukta görününce seçilir.
  const [wanted, setWanted] = useState<{ id: string; link: boolean } | null>(null);
  const [synced, setSynced] = useState(false);
  useEffect(() => {
    const read = () => {
      const id = eventParam();
      if (id) setWanted({ id, link: true });
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);

  // ---- canlı kuyruk ----
  useEffect(
    () =>
      backend.connect({
        onStatus: (on) => {
          setOnline(on);
          if (on) return; // kilitler ilk anlık görüntüyle tazelenir
          setOfflineAt((at) => at ?? Date.now());
        },
        onMessage: (m) => {
          if (m.type === 'snapshot') {
            dispatch({ type: 'snapshot', items: m.items });
            setSynced(true);
            setOfflineAt(null);
          } else if (m.type === 'upsert') dispatch({ type: 'upsert', item: m.item, alarm: m.alarm });
          else if (m.type === 'remove') dispatch({ type: 'remove', eventId: m.eventId });
          else if (m.type === 'alert') setFlash(alertText(m.alert));
          else if (m.type === 'inbound') setInbound({ queued: m.queued, oldestQueuedSec: m.oldestQueuedSec });
        },
      }),
    [backend],
  );

  const [ringer] = useState(() => new RingScheduler());
  useEffect(() => {
    if (!queue.arrived) return;
    const type = (queue.alarm ?? queue.arrived.type) as typeof queue.arrived.type;
    alertSound(type, queue.arrived.priority);
    ringer.heard(queue.arrived.eventId, Date.now());
    const code = queue.alarm
      ? 'O-UI-NEW-ALARM'
      : isOrphan(queue.arrived, me, Date.now())
        ? 'O-UI-ORPHAN'
        : 'O-UI-NEW-EVENT';
    setFlash(t(code, { type: t(`O-TYPE-${type}`) }));
  }, [queue.arrived, queue.alarm, ringer, me]);

  const [phoneState, setPhoneState] = useState<PhoneSnapshot>({
    device: 'starting',
    connected: false,
    incoming: null,
    inbound: false,
  });
  const [desk, setDesk] = useState<DeskCall | null>(null);
  useEffect(() => {
    if (detail) setDesk((c) => nextDesk(c, detail, me));
  }, [detail, me]);
  const held = heldBy(queue.items, me, now);
  const talking =
    phoneState.connected ||
    deskTalking(
      desk,
      held.map((i) => i.eventId),
      now,
    );

  useEffect(() => {
    if (!flash) return;
    const id = setTimeout(() => setFlash(null), 4000);
    return () => clearTimeout(id);
  }, [flash]);

  useEffect(() => {
    // 0039 otomatik atama: bana yeni atanan olay hemen açılır (sesli uyarı); kabul düğmesi kartta.
    const offered = newOffer(prevItems.current, queue.items, me);
    if (offered) {
      setWanted(null);
      setSelected(offered.eventId);
      setDialog(null); // teklif beklemez: Enter "Kabul et" olsun
      setPane('event');
      alertSound(offered.type, offered.priority);
      ringer.heard(offered.eventId, Date.now());
      setFlash(t('O-UI-ASSIGNED', { type: t(`O-TYPE-${offered.type}`) }));
      // Odak "Kabul et"e: teklif bandı çizilince kendisi alır (EventCard).
    } else setSelected((s) => keepSelection(prevItems.current, queue.items, s));
    prevItems.current = queue.items;
  }, [queue.items, me, ringer]);

  // T-101 / T-108 tekrar çalan alarm (lib/ring.ts). Geliş sesi efektlerinden sonra: aynı olay iki kez çalmasın.
  const waiting = waitingAlarms(queue.items, me, now, offlineAt ?? now);
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  const waitingIds = waiting.map((i) => i.eventId).join(',');
  const overdueIds = overdueMine(queue.items, me, now)
    .map((i) => i.eventId)
    .join(',');
  useEffect(() => {
    const ids = (s: string) => (s ? s.split(',') : []);
    const due = ringer.next({ waiting: ids(waitingIds), overdue: ids(overdueIds) }, Date.now(), talking);
    const first = waitingRef.current[0];
    if (due?.kind === 'overdue') deadlineSound(due.volume);
    else if (due && first) alertSound(first.type, first.priority, due.volume);
  }, [now, waitingIds, overdueIds, talking, ringer]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // ---- seçili olay ayrıntısı: seçim veya olayın durumu/sahibi değişince ----
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const load = useCallback(
    async (id: string) => {
      try {
        const d = await api.event(id);
        if (id === selectedRef.current) setDetail(d); // geç gelen eski yanıtı yok say
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) setError(t('O-UI-ERROR', { detail: errorText(e) }));
      }
    },
    [api],
  );
  const itemKey = item ? `${item.eventId}:${item.state}:${item.lockedBy ?? ''}` : '';
  useEffect(() => {
    setMode('normal');
    setError(null);
    if (selected) void load(selected);
    else setDetail(null);
  }, [selected, load]);
  useEffect(() => {
    if (selected && itemKey) void load(selected);
  }, [itemKey, selected, load]);

  // T-050: süren arama varken durum webhook'larla değişir; kısa aralıkla yenile.
  const callActive = !!detail?.calls?.some(
    (c) => CALL_ACTIVE.includes(c.status) || (c.status === 'completed' && c.answered && !c.recorded),
  );
  useEffect(() => {
    if (!callActive || !selected) return;
    const id = setInterval(() => void load(selected), 1500);
    return () => clearInterval(id);
  }, [callActive, selected, load]);

  // T-089: operatörün sorusu cevap bekliyorken (cihaz cevabı / süre dolması) ayrıntıyı yenile.
  const awaitingAnswer = promptPending(detail?.ladder?.prompts, now);
  useEffect(() => {
    if (!awaitingAnswer || !selected) return;
    const id = setInterval(() => void load(selected), 3000);
    return () => clearInterval(id);
  }, [awaitingAnswer, selected, load]);

  // Kilit yalnız ekranda seçili olaya bağlı olmasın: operatör başka olaya bakarken yürüttüğü SOS kuyruğa düşmesin.
  const heldKey = held
    .map((i) => i.eventId)
    .sort()
    .join(',');
  useEffect(() => {
    if (!heldKey) return;
    const beat = () => heldKey.split(',').forEach((id) => void api.heartbeat(id).catch(() => undefined));
    const id = setInterval(beat, HEARTBEAT_MS);
    return () => clearInterval(id);
  }, [heldKey, api]);

  // ---- T-051 yazılım telefonu: girişte başlar (mikrofon izni), oturum boyunca yaşar ----
  const phoneRef = useRef<ReturnType<typeof startSoftphone> | null>(null);
  useEffect(() => {
    const phone = startSoftphone({ token: () => api.telephonyToken(), training });
    phoneRef.current = phone;
    const off = phone.subscribe(setPhoneState);
    return () => {
      off();
      phone.destroy();
      phoneRef.current = null;
    };
  }, [api, training]);
  useEffect(() => {
    if (!wanted) return;
    if (queue.items.some((i) => i.eventId === wanted.id)) {
      setSelected(wanted.id);
      setPane('event');
    } else if (wanted.link && synced) setFlash(t('O-UI-EVENT-GONE'));
    else return;
    setWanted(null);
    if (wanted.link) clearEventParam();
  }, [wanted, synced, queue.items]);

  // Gelen SOS araması: çalarken gelir, görüşme boyunca "Olayı aç" / "Kişi ara" için tutulur. Geri aramada cihaz arayanı
  // bilmez; kaydı "Geri ara" düğmesi verir ve görüşme bitince düşer.
  const [inboundCall, setInboundCall] = useState<IncomingSos | null>(null);
  const wasConnected = useRef(false);
  useEffect(() => {
    if (phoneState.incoming) setInboundCall(phoneState.incoming);
    else if (wasConnected.current && !phoneState.connected) setInboundCall(null);
    wasConnected.current = phoneState.connected;
  }, [phoneState.incoming, phoneState.connected]);
  const [searchFor, setSearchFor] = useState<string | null>(null);
  const openSearch = (inboundId: string) => {
    setSearchFor(inboundId);
    setDialog('search');
  };
  const missed = useMissedCalls(api);

  // ---- operatörün kendi durumu (gelen SOS yönlendirmesi) ve telefoni yapılandırması (T-052 masa hattı) ----
  const [myStatus, setMyStatus] = useState<OperatorStatus | null>(null);
  const [telConfig, setTelConfig] = useState<TelephonyConfig | null>(null);
  // Kendi durumum: sistem cevapsız atamada molaya alabilir (0039); 30 sn'de bir yenilenir.
  useEffect(() => {
    const refresh = () =>
      void api
        .myStatus()
        .then((s) =>
          setMyStatus((prev) => {
            if (prev === 'AVAILABLE' && s.status === 'BREAK') setFlash(t('O-UI-STATUS-AUTO-BREAK'));
            return s.status;
          }),
        )
        .catch(() => undefined);
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [api]);
  useEffect(() => {
    void api
      .myStatus()
      .then((s) => setMyStatus(s.status))
      .catch(() => undefined);
    void api
      .telephonyConfig()
      .then(setTelConfig)
      .catch(() => undefined);
  }, [api]);
  const putMyStatus = (s: SelfStatus, reason?: BreakReason) =>
    api
      .setMyStatus(s, reason)
      .then((r) => setMyStatus(r.status))
      .catch((e: unknown) =>
        // 409 (son müsait operatör, elde açık acil olay): sunucunun metni ne yapılacağını söyler.
        setError(e instanceof ApiError && e.status === 409 ? errorText(e) : t('O-UI-ERROR', { detail: errorText(e) })),
      );
  /** Hoparlör testi "Müsait" isteğiyle (ya da test yapılmadığı için molayla) başladıysa onayla birlikte Müsait. */
  const wantAvailable = useRef(false);
  /** Müsait: vardiya başında önce hoparlör testi. Molada: önce neden. */
  const changeMyStatus = (s: SelfStatus) => {
    setError(null);
    if (s === 'BREAK') setDialog('break');
    else if (!soundOk) {
      wantAvailable.current = true;
      setDialog('sound');
    } else void putMyStatus(s);
  };

  // ---- T-108 alarm sesi ve servis durumu ----
  const [sound, setSound] = useState<SoundState>('running');
  useEffect(() => {
    const off = watchSound(setSound);
    // Sayfadaki ilk dokunuş ya da tuş askıdaki sesi açar; bant o zamana kadar görünür.
    const open = () => void unlockSound();
    window.addEventListener('pointerdown', open);
    window.addEventListener('keydown', open);
    return () => {
      off();
      window.removeEventListener('pointerdown', open);
      window.removeEventListener('keydown', open);
    };
  }, []);
  // Önceki vardiyadan Müsait kalmış operatör testi yapmazsa alarmı duymadan olay alır: molaya alınır. Hemen değil:
  // testi birkaç saniyede bitiren tek operatör servisi bir an bile operatörsüz bırakmasın. Son müsait operatörse
  // sunucu 409 ile Müsait tutar.
  const unheard = !soundOk && !heldKey && myStatus === 'AVAILABLE';
  useEffect(() => {
    if (!unheard) return;
    const id = setTimeout(
      () =>
        void api
          .setMyStatus('BREAK', 'TECH')
          .then((r) => {
            wantAvailable.current = true;
            setMyStatus(r.status);
            setFlash(t('O-UI-SOUND-BREAK'));
          })
          .catch(() => undefined),
      SOUND_CHECK_MS,
    );
    return () => clearTimeout(id);
  }, [unheard, api]);
  const ops = useOpsStatus(api);
  const banners = bannersOf({
    status: ops,
    authGrace: backend.authGrace?.() ?? false,
    holding: !!heldKey,
    sound,
    soundPending: !soundOk && dialog !== 'sound',
  });
  // Elinde olay varken bekleyen acil olay: kuyruk alarmı zaten çalıyorsa ikinci ses yok (112 sınırı sesi saymaz).
  const waitingP1 = heldKey ? (ops?.waitingP1 ?? 0) : 0;
  const prevWaiting = useRef(0);
  useEffect(() => {
    if (waitingP1 > prevWaiting.current && !waitingRef.current.length)
      alertSound('SOS', 1, talking ? TALKING_VOLUME : 1);
    prevWaiting.current = waitingP1;
  }, [waitingP1, talking]);

  const { live, observe } = useLiveCall({
    api,
    me,
    detail: detail && detail.event.id === selected ? detail : null,
    held: heldKey,
  });

  // ---- işlemler ----
  const run = useCallback(
    async (fn: () => Promise<EventWithChain | void>) => {
      setBusy(true);
      setError(null);
      try {
        const r = await fn();
        if (r) setDetail(r);
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          setError(e.code ? errorText(e) : t('O-UI-CONFLICT')); // ör. O-ERR-CALL-IN-PROGRESS, O-ERR-LAST-OPERATOR
          if (selectedRef.current) void load(selectedRef.current);
        } else setError(t('O-UI-ERROR', { detail: errorText(e) }));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const claim = () =>
    selected &&
    item &&
    (item.state === 'OPERATOR_QUEUE' || canTakeOver(item, me, now) || offerFor(item, me, now)) &&
    void run(() => api.claim(selected));
  const call = () => mine && current && void run(() => api.call(selected!, current.n));
  const send = async (body: Omit<StepResultBody, 'note'>) => {
    if (!mine || !current) return;
    const ok = await run(() =>
      api.result(selected!, current.n, { ...body, ...(note.trim() ? { note: note.trim() } : {}) }),
    );
    if (ok) {
      setNote('');
      setSkipReason('');
      setMode('normal');
    }
  };
  const result = (r: OperatorResult | 'OFFLINE_SKIPPED') => {
    if (!mine || !current || r === 'OFFLINE_SKIPPED') return; // çevrimdışı atlama yalnız sistemin
    if (r === 'SILENT' && !isDeviceStep(current)) return; // T-087: yalnız sesli cihaz aramasında
    if (r === 'REACHED' && current.kind !== 'CALL_112') setMode('assess');
    else void send({ result: r });
    setWithPerson(null);
    setTriage(NO_TRIAGE);
  };
  const assess = (a: 'OK' | 'EMERGENCY' | 'CONTINUE') => {
    if (!current || (a === 'OK' && !canSayOk(current, withPerson, triage))) return;
    void send({
      result: 'REACHED',
      ...(a === 'CONTINUE' ? {} : { assessment: a }),
      ...(asksWithPerson(current) && withPerson !== null ? { withPerson } : {}),
      ...(triageAnswered(triage) ? { triage } : {}),
    });
  };
  const skip = () => {
    if (!mine || !current) return;
    setMode('skip');
    setTimeout(() => skipRef.current?.focus(), 0);
  };
  const skipSubmit = () => skipReason.trim() && void send({ result: 'SKIPPED', reason: skipReason.trim() });
  /** Gerçek SOS / düşme: ulaşılamadıysa da 112 sorulur (sunucu aranmadıysa amire uyarır). */
  const alarm = !!ev && !ev.isTest && (ev.type === 'SOS' || ev.type === 'FALL');
  // Gerçek olay "test" diye kapatılamaz (sunucu da reddeder).
  const isTest = !!ev && (ev.isTest || ev.type === 'TEST');
  const testOutcome: CloseOutcome[] = isTest ? ['TEST'] : [];
  const allowedOutcomes = (): CloseOutcome[] =>
    ev?.state === 'CONFIRMED_EMERGENCY' || ev?.state === 'DISPATCH'
      ? ['EMERGENCY']
      : ev?.state === 'CONFIRMED_OK'
        ? ['OK', 'FALSE_ALARM', ...testOutcome]
        : ['OK', 'FALSE_ALARM', 'UNREACHABLE', ...testOutcome, 'EMERGENCY'];
  const close = async (
    outcome: CloseOutcome,
    closeNote: string,
    followUp?: number,
    notified112?: boolean,
    summary?: FamilySummary,
  ) => {
    const ok = await run(() => api.close(selected!, outcome, closeNote || undefined, followUp, notified112, summary));
    if (ok) {
      setMode('normal');
      setNote('');
    }
  };
  const chain112 = detail?.chain?.steps.some((s) => s.kind === 'CALL_112' && s.result === 'REACHED');
  const phoneAction = (fn: (callId: string) => Promise<unknown>) => {
    if (!live) return;
    void run(async () => {
      await fn(live.call.id);
      const d = await api.event(live.eventId);
      observe(d);
      if (selectedRef.current === live.eventId) return d;
    });
  };
  const escalate = async (reason: EscalateReason) => {
    if (await run(() => api.escalate(selected!, reason))) setMode('normal');
  };

  // ---- T-108 devir ve çıkış ----
  const [targets, setTargets] = useState<HandoverTarget[]>([]);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const openHandover = () => {
    if (!mine) return;
    setDialogError(null);
    setTargets([]);
    setDialog('handover');
    // Operatör listesi amir panosundadır; operatör yalnız kuyruğa bırakır.
    if (onSupervisor)
      void api.dashboard().then(
        (d) =>
          setTargets(
            d.operators
              .filter((o) => o.subject !== me && o.online && o.status === 'AVAILABLE')
              .map((o) => ({ id: o.subject, name: o.name ?? o.subject })),
          ),
        () => undefined,
      );
  };
  const handover = async (to: string | null, handoverNote: string) => {
    if (!selected) return;
    setBusy(true);
    setDialogError(null);
    try {
      await api.handover(selected, to, handoverNote);
      setDialog(null);
      void load(selected);
    } catch (e) {
      setDialogError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  /** Elinde açık olay varken çıkılmaz: olay kilit düşene kadar sahipsiz kalırdı. */
  const logout = () => {
    if (!held.length) return onLogout();
    setDialogError(null);
    setDialog('logout');
  };
  const releaseAndLogout = async (handoverNote: string) => {
    setBusy(true);
    setDialogError(null);
    try {
      for (const i of held) await api.handover(i.eventId, null, handoverNote);
      onLogout();
    } catch (e) {
      if (isUnsupported(e))
        onLogout(); // eski API: devir ucu yok, kilit süresi dolunca olay kuyruğa döner
      else setDialogError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // ---- klavye (E-10) ----
  const handlers = useRef<(e: KeyboardEvent) => void>(() => undefined);
  handlers.current = (e: KeyboardEvent) => {
    const cmd = commandFor(
      {
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        editing: isEditing(document.activeElement),
      },
      dialog ? 'dialog' : mode,
    );
    if (!cmd) return;
    const idx = rows.findIndex((i) => i.eventId === selected);
    switch (cmd.kind) {
      case 'escape':
        if (isEditing(document.activeElement)) (document.activeElement as HTMLElement).blur();
        setMode('normal');
        setDialog(null);
        return;
      case 'up':
      case 'down': {
        const next = rows[Math.min(Math.max(idx + (cmd.kind === 'up' ? -1 : 1), 0), rows.length - 1)];
        if (next) setSelected(next.eventId);
        break;
      }
      case 'claim':
        if (document.activeElement?.tagName === 'BUTTON') return; // düğmenin kendi Enter'ı
        claim();
        break;
      case 'call':
        call();
        break;
      case 'result':
        result(cmd.result);
        break;
      case 'assess':
        assess(cmd.assessment);
        break;
      case 'withPerson':
        setWithPerson(cmd.value);
        break;
      case 'handover':
        openHandover();
        break;
      case 'skip':
        skip();
        break;
      case 'note':
        if (!mine) return;
        setTimeout(() => noteRef.current?.focus(), 0);
        break;
      case 'close':
        if (mine) setMode('close');
        break;
      case 'escalate':
        if (mine) {
          setDialog(null);
          setMode('escalate');
        }
        break;
    }
    e.preventDefault();
  };
  useEffect(() => {
    const l = (e: KeyboardEvent) => handlers.current(e);
    window.addEventListener('keydown', l);
    return () => window.removeEventListener('keydown', l);
  }, []);

  const scriptVars = {
    operator: operatorName,
    name: item?.person?.displayName,
    age: item?.person?.age ?? undefined,
    type: item ? t(`O-TYPE-${item.type}`) : undefined,
  };

  return (
    <div
      className={`layout v-${viewport} pane-${pane}${personOpen ? ' person-open' : ''}${training ? ' training' : ''}`}
      data-viewport={viewport}
    >
      <TopBar
        training={training}
        operator={operatorName}
        online={online}
        count={queue.items.length}
        flash={flash}
        inbound={inbound}
        onLogout={logout}
        myStatus={myStatus}
        onMyStatus={changeMyStatus}
        {...(onSupervisor ? { onSupervisor } : {})}
        {...(onAdmin ? { onAdmin } : {})}
      />
      <Banners items={banners} onAction={(k) => (k === 'sound-off' ? void unlockSound() : setDialog('sound'))} />
      <QueueList
        items={rows}
        selected={selected}
        me={me}
        now={now}
        lockNow={offlineAt ?? now}
        onSelect={(id) => {
          setSelected(id);
          setPane('event');
        }}
      />
      <main className="center">
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {item ? (
          <EventCard
            api={api}
            cpaasDown={ops?.cpaas === 'down'}
            item={item}
            detail={detail && detail.event.id === selected ? detail : null}
            me={me}
            now={now}
            mode={mode}
            busy={busy}
            note={note}
            skipReason={skipReason}
            scriptVars={scriptVars}
            dispatch={dispatchScript}
            deskLine={telConfig?.deskLine ?? null}
            noteRef={noteRef}
            skipRef={skipRef}
            onNote={setNote}
            onSkipReason={setSkipReason}
            onClaim={claim}
            onCall={call}
            onResult={result}
            onAssess={assess}
            withPerson={withPerson}
            triage={triage}
            onWithPerson={setWithPerson}
            onTriage={setTriage}
            onHandover={openHandover}
            onSkip={skip}
            onSkipSubmit={skipSubmit}
            onScriptRead={(n) => void run(() => api.scriptRead(selected!, n))}
            onClose={() => setMode('close')}
            onEscalate={() => setMode('escalate')}
            onReopen={(n, reason) => void run(() => api.reopenStep(selected!, n, reason))}
          />
        ) : (
          <p className="muted pad">{t('O-UI-NO-SELECTION')}</p>
        )}
        {ev && (
          <DevicePanel
            key={`devices-${ev.id}`}
            api={api}
            event={ev}
            mine={mine}
            now={now}
            prompts={detail?.ladder?.prompts}
            onSent={() => {
              if (selected) void load(selected);
            }}
            onError={(m) => setError(m)}
          />
        )}
        {ev && ev.state !== 'CLOSED' && <VitalsPanel key={`vitals-${ev.id}`} api={api} event={ev} />}
        {ev?.type === 'WELFARE_CHECK' && (
          <section className="script welfare-script" aria-labelledby="welfare-script-title" data-testid="welfare">
            <h2 id="welfare-script-title">{t('O-UI-SCRIPT-WELFARE')}</h2>
            {welfareReasonCode(detail?.ladder?.welfareReason) && (
              <p className="gap-reason">
                {t('O-UI-WELFARE-REASON', { reason: t(welfareReasonCode(detail?.ladder?.welfareReason)!) })}
              </p>
            )}
            <p>{t('O-SCRIPT-WELFARE', scriptVars)}</p>
            <p className="muted small">{t('O-UI-WELFARE-112')}</p>
          </section>
        )}
        {ev?.type === 'COVERAGE_GAP' && (
          <section className="script coverage-script" aria-labelledby="coverage-script-title">
            <h2 id="coverage-script-title">{t('O-UI-SCRIPT-COVERAGE')}</h2>
            <p>{t('O-SCRIPT-COVERAGE', scriptVars)}</p>
          </section>
        )}
        {item && (ev?.state ?? item.state) === 'DISPATCH' && (
          // Uçtan uca bulgu (2026-11-13): anahtar DevicePanel'inkiyle aynıydı (olay kimliği); DISPATCH'te iki kardeş
          // aynı anahtarla çizilince React cihaz panelini her saniye çoğaltıyor, konsol kilitleniyordu.
          <DispatchPanel
            key={`dispatch-${item.eventId}`}
            api={api}
            eventId={item.eventId}
            personName={item.person?.displayName}
          />
        )}
        {ev?.type === 'CALLBACK' && ev.sourceSignalIds?.some((s) => s.startsWith('wellness:')) && (
          <section className="script wellness-script" aria-labelledby="wellness-script-title">
            <h2 id="wellness-script-title">{t('O-UI-SCRIPT-WELLNESS')}</h2>
            <p>{t('O-SCRIPT-WELLNESS', scriptVars)}</p>
          </section>
        )}
      </main>
      {viewport === 'tablet' && (
        <button
          type="button"
          className="person-toggle"
          aria-expanded={personOpen}
          aria-controls="person-panel"
          onClick={() => setPersonOpen((o) => !o)}
        >
          {t('O-UI-PERSON')}
        </button>
      )}
      <PersonPanel
        item={item}
        card={card && card.id === selected ? card.card : undefined}
        cardFailed={cardFailed !== null && cardFailed === selected}
        onRetryCard={() => setCardTry((n) => n + 1)}
        mine={mine}
        onOpenEvent={setSelected}
      />
      <PhoneBar
        phone={phoneState}
        call={live?.call ?? null}
        otherEventId={live && live.eventId !== selected ? live.eventId : null}
        now={now}
        busy={busy}
        onHold={(on) => phoneAction((id) => api.hold(id, on))}
        onAddFamily={() => phoneAction((id) => api.conference(id))}
        onHangup={() => {
          phoneRef.current?.hangup();
          phoneAction((id) => api.hangup(id));
        }}
        inboundCall={inboundCall}
        missed={missed?.length ?? null}
        onSearch={openSearch}
        onMissed={() => setDialog('missed')}
        onAccept={() => phoneRef.current?.accept()}
        onReject={() => phoneRef.current?.reject()}
        onOpenEvent={setSelected}
      />
      {viewport === 'phone' && (
        <nav className="tabbar" aria-label={t('O-UI-NAV')}>
          {(['queue', 'event', 'person'] as const).map((p) => (
            <button
              key={p}
              type="button"
              aria-current={pane === p ? 'page' : undefined}
              className={pane === p ? 'on' : ''}
              onClick={() => setPane(p)}
            >
              {p === 'queue'
                ? t('O-UI-QUEUE', { n: queue.items.length })
                : t(p === 'event' ? 'O-UI-NAV-EVENT' : 'O-UI-PERSON')}
            </button>
          ))}
        </nav>
      )}
      {dialog === 'sound' && (
        <SoundCheckDialog
          play={async () => (await unlockSound()) && alertSound('SOS', 1)}
          onConfirm={() => {
            confirmSound(me);
            setSoundOk(true);
            setDialog(null);
            if (wantAvailable.current) void putMyStatus('AVAILABLE');
          }}
          onLater={() => setDialog(null)}
        />
      )}
      {dialog === 'search' && searchFor && (
        <PersonSearchDialog
          api={api}
          inboundId={searchFor}
          onOpened={(id) => {
            setDialog(null);
            setWanted({ id, link: false });
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'missed' && (
        <MissedCallsDialog
          api={api}
          items={missed ?? []}
          onStarted={(id) => setInboundCall({ inboundId: id, eventId: null, callerRole: null })}
          onSearch={openSearch}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'handover' && mine && (
        <HandoverDialog
          busy={busy}
          targets={targets}
          error={dialogError}
          onSubmit={(to, n) => void handover(to, n)}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'logout' && (
        <LogoutDialog
          busy={busy}
          events={held.map((i) => ({
            id: i.eventId,
            label: [t(`O-TYPE-${i.type}`), i.person?.displayName].filter(Boolean).join(' · '),
          }))}
          error={dialogError}
          onRelease={(n) => void releaseAndLogout(n)}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'break' && (
        <BreakDialog
          busy={busy}
          onSubmit={(r) => {
            setDialog(null);
            void putMyStatus('BREAK', r);
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {mode === 'close' && mine && (
        <ClosePanel
          allowed={allowedOutcomes()}
          initialNote={note}
          busy={busy}
          ask112For={ev?.state === 'DISPATCH' ? [] : alarm ? ['EMERGENCY', 'UNREACHABLE'] : ['EMERGENCY']}
          reached={personReached(detail)}
          called112={ev?.state === 'DISPATCH' || !!chain112}
          priority={ev?.priority ?? item?.priority ?? 1}
          isTest={isTest}
          onSubmit={(o, n, f, x, s) => void close(o, n, f, x, s)}
          onCancel={() => setMode('normal')}
        />
      )}
      {mode === 'escalate' && mine && (
        <EscalateDialog busy={busy} onSubmit={(r) => void escalate(r)} onCancel={() => setMode('normal')} />
      )}
    </div>
  );
}

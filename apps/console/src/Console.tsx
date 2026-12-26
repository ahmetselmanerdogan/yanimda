import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { alertText } from './components/Alerts';
import { Banners } from './components/Banners';
import { DevicePanel } from './components/Devices';
import { BreakDialog, EscalateDialog, HandoverDialog, SoundCheckDialog } from './components/Dialogs';
import { DispatchPanel } from './components/Dispatch';
import { EventActions, EventCard, NotePanel, type OperatorResult, stepLabel } from './components/EventCard';
import { MissedCallsDialog, PersonSearchDialog } from './components/Inbound';
import { useLogoutGuard } from './components/LogoutGuard';
import { modalOpen } from './components/Modal';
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
  type OperatorStatus,
  type PersonCard,
  type SelfStatus,
  type StepResultBody,
  type TelephonyConfig,
} from './lib/api';
import type { Backend } from './lib/backend';
import {
  type Callback,
  clearEventParam,
  clearMissedParam,
  type DeskCall,
  deskTalking,
  eventParam,
  isAmbiguous,
  missedParam,
  nextCallback,
  nextDesk,
  useLiveCall,
  watchGone,
} from './lib/calls';
import { asks112For, assessBody, canSayOk, closeFacts, isMissingParty, knowsWithPerson, NO_TRIAGE } from './lib/card';
import { promptPending, welfareReasonCode } from './lib/devices';
import { type HandoverTarget, handoverTargets } from './lib/handover';
import { action, t } from './lib/i18n';
import { commandFor, isEditing, type Mode } from './lib/keys';
import { isDeviceStep } from './lib/ladder';
import { bannersOf, useMissedCalls, useOpsStatus } from './lib/ops';
import {
  arrivalText,
  byUrgency,
  canTakeOver,
  HELD,
  heldBy,
  keepSelection,
  newOffer,
  offerFor,
  overdueMine,
  queueReducer,
  releasesTo,
  waitingAlarms,
} from './lib/queue';
import { RingScheduler, TALKING_VOLUME } from './lib/ring';
import { clock } from './lib/sla';
import { type PhoneSnapshot, startSoftphone } from './lib/softphone';
import {
  alertSound,
  confirmSound,
  deadlineSound,
  guardUnheard,
  onSoundConfirmed,
  soundConfirmed,
  type SoundState,
  unlockSound,
  watchSound,
} from './lib/sound';
import { type Pane, useViewport } from './lib/viewport';

/** Kilit P1/P2'de 90 sn; arka plandaki sekme zamanlayıcıyı dakikada bire indirse de yetişir. */
const HEARTBEAT_MS = 15_000;

/** T-023 operatör konsolu: düzen 04 "Operatör konsolu" (üst bar, kuyruk, olay kartı, kişi paneli, telefon barı). */
export interface Operator {
  sub: string;
  name: string;
  /** Kimlik sunucusunun oturum kimliği (hoparlör testi oturum boyunca bir kez). */
  session?: string;
}

export function Console({
  operator,
  backend,
  training = false,
  hidden = false,
  onShow,
  onLogout,
  onSupervisor,
  onAdmin,
}: {
  operator: Operator;
  backend: Backend;
  training?: boolean;
  /** T-113: pano önde, konsol arkada bağlı (kilit, telefon, alarm ve teklif sürer). */
  hidden?: boolean;
  /** Arkadaki konsolu öne getir. */
  onShow?(): void;
  onLogout(): void;
  /** T-074: amir ise panoya geçiş. */
  onSupervisor?(): void;
  /** Amir / yönetici: yönetim paneline geçiş. */
  onAdmin?(): void;
}) {
  const me = operator.sub;
  const session = operator.session;
  const operatorName = operator.name;
  const api = backend.api;

  const [queue, dispatch] = useReducer(queueReducer, { items: [] });
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<EventWithChain | null>(null);
  const [mode, setMode] = useState<Mode>('normal');
  const [withPerson, setWithPerson] = useState<boolean | null>(null);
  const [triage, setTriage] = useState(NO_TRIAGE);
  const [soundOk, setSoundOk] = useState(() => training || soundConfirmed({ sub: me, session }));
  const [dialog, setDialog] = useState<'sound' | 'break' | 'search' | 'missed' | 'handover' | null>(() =>
    soundOk ? null : 'sound',
  );
  // Not yazıldığı olayındır: operatör başka olaya geçince onunla karışmaz.
  const [notes, setNotes] = useState<Record<string, string>>({});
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
  const note = (selected && notes[selected]) || '';
  const setNote = (v: string) => selected && setNotes((m) => ({ ...m, [selected]: v }));
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const skipRef = useRef<HTMLInputElement>(null);
  const prevItems = useRef(queue.items);
  /** Yazarken gelen teklif: seçim ve odak yerinde kalır, üstte şerit çıkar; yazı bitince açılır. */
  const [pendingOffer, setPendingOffer] = useState<string | null>(null);
  /** Operatör bir şey yazıyor ya da yarım bir karar penceresinde mi (aşağıda her çizimde güncellenir). */
  const engagedRef = useRef<() => boolean>(() => false);
  /** Arkadayken konsolu öne getirir; öndeyken bir şey yapmaz. */
  const showRef = useRef<() => void>(() => undefined);
  showRef.current = () => hidden && onShow?.();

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
      if (missedParam()) {
        clearMissedParam();
        setDialog('missed');
      }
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
          if (on) return; // kuyruk ve kilitler ilk anlık görüntüyle tazelenir
          setOfflineAt((at) => at ?? Date.now());
          setSynced(false);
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
    setFlash(arrivalText(queue.arrived, queue.alarm, me, Date.now()));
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

  const openOffer = useCallback((id: string) => {
    setWanted(null);
    setSelected(id);
    setDialog(null); // teklif beklemez: Enter "Kabul et" olsun
    setPane('event');
    setPendingOffer(null);
    // Odak "Kabul et"e: teklif bandı çizilince kendisi alır (EventCard).
  }, []);
  useEffect(() => {
    // 0039 otomatik atama: bana yeni atanan olay hemen açılır (sesli uyarı); kabul düğmesi kartta.
    const offered = newOffer(prevItems.current, queue.items, me);
    if (offered) {
      alertSound(offered.type, offered.priority);
      ringer.heard(offered.eventId, Date.now());
    }
    if (offered && !engagedRef.current()) {
      openOffer(offered.eventId);
      showRef.current(); // teklifin süresi kısa: pano öndeyse konsol öne gelir
      setFlash(t('O-UI-ASSIGNED', { type: t(`O-TYPE-${offered.type}`) }));
    } else {
      // Yazarken açılsaydı not / gerekçe kapanır, yazının boşluk ya da Enter'ı "Kabul et"e basardı.
      if (offered) setPendingOffer(offered.eventId);
      setSelected((s) => keepSelection(prevItems.current, queue.items, s));
    }
    prevItems.current = queue.items;
  }, [queue.items, me, ringer, openOffer]);
  const waitingOffer = queue.items.find((i) => i.eventId === pendingOffer && offerFor(i, me, now)) ?? null;
  useEffect(() => {
    if (!pendingOffer) return;
    if (!waitingOffer || selected === pendingOffer) setPendingOffer(null);
    else if (!engagedRef.current()) openOffer(pendingOffer);
  }, [now, pendingOffer, waitingOffer, selected, openOffer]);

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
  // Ayrıntı isteklerinin sırası: yavaş gelen eski yanıt daha yenisini, bir işlemin (üstlen, ara, sonuç) sonucunu da
  // ezmesin; ezerse olay kısa süre "sizin değil" sayılır ve basılan tuş (A, Ctrl+1) sessizce kaybolur.
  const order = useRef({ last: 0, shown: 0, acted: 0 });
  const showResult = useCallback((d: EventWithChain) => {
    order.current.acted = ++order.current.last;
    setDetail(d);
  }, []);
  const load = useCallback(
    async (id: string) => {
      const o = order.current;
      try {
        for (;;) {
          const n = ++o.last;
          const d = await api.event(id);
          if (id !== selectedRef.current || n < o.shown) return;
          if (n < o.acted) continue; // istek sürerken işlem yapıldı: hangisi yeni bilinmez, yeniden sor
          o.shown = n;
          setDetail(d);
          return;
        }
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) setError(t('O-UI-ERROR', { detail: errorText(e) }));
      }
    },
    [api],
  );
  // Öncelik ve aile alanı: kişi otomatik aramada yardım istedi, aileye bildirim ulaşmadı ya da geç ulaştı.
  // Yinelenen alarm da ayrıntıyı yeniler: kapanışta gönderilen kaynak sayısı (T-113) ekranla aynı kalsın.
  const itemKey = item
    ? [
        item.eventId,
        item.state,
        item.lockedBy,
        item.priority,
        item.headOfQueue,
        item.familyUnreachableAt,
        item.repeatCount,
        queue.alarms?.[item.eventId]?.n,
      ].join('|')
    : '';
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
  // Çalan aramayı yalnız konsolun telefon çubuğu açar: pano öndeyse konsol öne gelir.
  const ringing = !!phoneState.incoming;
  useEffect(() => {
    if (ringing) showRef.current();
  }, [ringing]);
  const present = !!wanted && queue.items.some((i) => i.eventId === wanted.id);
  useEffect(() => {
    if (!wanted) return;
    if (present) {
      setSelected(wanted.id);
      setPane('event');
      setWanted(null);
      if (wanted.link) clearEventParam();
      return;
    }
    if (!wanted.link || !synced) return;
    return watchGone(
      () => api.event(wanted.id),
      () => {
        setFlash(t('O-UI-EVENT-GONE'));
        setWanted(null);
        clearEventParam();
      },
    );
  }, [wanted, present, synced, api]);
  /** Operatörün kendi seçimi: bekleyen `?event=` sonradan gelip ekranı değiştirmesin. */
  const choose = (id: string) => {
    setSelected(id);
    setWanted(null);
    clearEventParam();
    setPersonOpen(false); // tablette çekmece, seçilen olayın "Üstlen" düğmesini örtmesin
  };

  // "Geri ara" kaydı: bağlanan görüşmeyle biter, bağlanmazsa süreyle düşer. Gelen aramanın kaydını telefon tutar.
  const [callback, setCallback] = useState<Callback | null>(null);
  useEffect(() => setCallback((c) => nextCallback(c, phoneState, now)), [phoneState, now]);
  const [searchFor, setSearchFor] = useState<{ inboundId: string; ambiguous: boolean } | null>(null);
  const openSearch = (inboundId: string) => {
    // Gelen aramada aday olup olmadığı bellidir; geri aramada bilinmez, sorulur.
    const c = [phoneState.incoming, phoneState.caller].find((x) => x?.inboundId === inboundId);
    setSearchFor({ inboundId, ambiguous: !c || isAmbiguous(c) });
    setDialog('search');
  };
  const missed = useMissedCalls(api);
  // ---- operatörün kendi durumu (gelen SOS yönlendirmesi) ve telefoni yapılandırması (T-052 masa hattı) ----
  const [myStatus, setMyStatus] = useState<OperatorStatus | null>(null);
  /** İki teklifi kaçırdım: müsait sayılmıyorum (sunucu söyler). */
  const [silent, setSilent] = useState(false);
  const [telConfig, setTelConfig] = useState<TelephonyConfig | null>(null);
  // Kendi durumum: sistem cevapsız atamada molaya alabilir (0039) ya da müsait saymayı bırakır; 30 sn'de bir ve
  // elimdeki olaylar değişince (teklif kabulü, işlem) yenilenir.
  useEffect(() => {
    const refresh = () =>
      void api
        .myStatus()
        .then((s) => {
          setSilent(!!s.notResponding);
          setMyStatus((prev) => {
            if (prev === 'AVAILABLE' && s.status === 'BREAK') setFlash(t('O-UI-STATUS-AUTO-BREAK'));
            return s.status;
          });
        })
        .catch(() => undefined);
    refresh();
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [api, heldKey]);
  useEffect(() => {
    void api
      .telephonyConfig()
      .then(setTelConfig)
      .catch(() => undefined);
  }, [api]);
  const putMyStatus = (s: SelfStatus, reason?: BreakReason) =>
    api
      .setMyStatus(s, reason)
      .then((r) => {
        setMyStatus(r.status);
        setSilent(!!r.notResponding);
      })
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
  useEffect(
    () =>
      onSoundConfirmed({ sub: me, session }, () => {
        setSoundOk(true);
        setDialog((d) => (d === 'sound' ? null : d));
      }),
    [me, session],
  );
  // Önceki vardiyadan Müsait kalmış operatör testi yapmazsa molaya alınır.
  const unheard = !soundOk && !heldKey && myStatus === 'AVAILABLE';
  useEffect(() => {
    if (!unheard) return;
    return guardUnheard({
      visible: () => document.visibilityState === 'visible',
      takeBreak: () =>
        api.setMyStatus('BREAK', 'TECH').then((r) => {
          wantAvailable.current = true;
          setMyStatus(r.status);
          setFlash(t('O-UI-SOUND-BREAK'));
        }),
    });
  }, [unheard, api]);
  const ops = useOpsStatus(api);
  const banners = bannersOf({
    status: ops,
    authGrace: backend.authGrace?.() ?? false,
    holding: !!heldKey,
    sound,
    soundPending: !soundOk && dialog !== 'sound',
    available: myStatus === 'AVAILABLE',
    notResponding: silent && myStatus === 'AVAILABLE',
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
  /** Süren işlemler ("result:<olay>"): yalnız aynı işlemin tekrarı durur. Arama sürerken basılan sonuç ya da 112 yutulmaz. */
  const running = useRef(new Set<string>());
  const run = useCallback(
    async (key: string, fn: () => Promise<EventWithChain | void>) => {
      if (running.current.has(key)) return false;
      running.current.add(key);
      setBusy(true);
      setError(null);
      try {
        const r = await fn();
        if (r) showResult(r);
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          setError(e.code ? errorText(e) : t('O-UI-CONFLICT')); // ör. O-ERR-CALL-IN-PROGRESS, O-ERR-LAST-OPERATOR
          if (selectedRef.current) void load(selectedRef.current);
        } else setError(t('O-UI-ERROR', { detail: errorText(e) }));
        return false;
      } finally {
        running.current.delete(key);
        if (!running.current.size) setBusy(false);
      }
    },
    [load, showResult],
  );

  const claim = () =>
    selected &&
    item &&
    (item.state === 'OPERATOR_QUEUE' || canTakeOver(item, me, now) || offerFor(item, me, now)) &&
    void run(`claim:${selected}`, () => api.claim(selected));
  const call = () =>
    mine &&
    current &&
    void run(`call:${selected}`, async () => {
      const d = await api.call(selected!, current.n);
      setCallback(null); // sıradaki bağlantı bu aramanındır
      return d;
    });
  const send = async (body: Omit<StepResultBody, 'note'>) => {
    if (!mine || !current) return;
    const ok = await run(`result:${selected}`, () =>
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
    void send(assessBody(a, { step: current, withPerson, triage, knows: knowsWithPerson(detail) }));
  };
  const skip = () => {
    if (!mine || !current) return;
    // Aranacak kişi kayıtlı değil: gerekçe bellidir, sorulmaz.
    if (isMissingParty(current, detail, mine))
      return void send({ result: 'SKIPPED', reason: t('O-UI-STEP-MISSING-REASON') });
    setSkipReason(''); // önceki olayda yarım kalan gerekçe bu kayda geçmesin
    setMode('skip');
    setTimeout(() => skipRef.current?.focus(), 0);
  };
  const skipSubmit = () => skipReason.trim() && void send({ result: 'SKIPPED', reason: skipReason.trim() });
  // Gerçek olay "test" diye kapatılamaz (sunucu da reddeder).
  const isTest = !!ev && (ev.isTest || ev.type === 'TEST');
  const testOutcome: CloseOutcome[] = isTest ? ['TEST'] : [];
  const allowedOutcomes = (): CloseOutcome[] =>
    ev?.state === 'CONFIRMED_EMERGENCY' || ev?.state === 'DISPATCH'
      ? ['EMERGENCY']
      : ev?.state === 'CONFIRMED_OK'
        ? ['OK', 'FALSE_ALARM', ...testOutcome]
        : ['OK', 'FALSE_ALARM', 'UNREACHABLE', ...testOutcome, 'EMERGENCY'];
  const [closeError, setCloseError] = useState<unknown>(null);
  const close = async (
    outcome: CloseOutcome,
    closeNote: string,
    followUp?: number,
    notified112?: boolean,
    summary?: FamilySummary,
    seenSources?: number,
  ) => {
    if (!selected) return;
    setBusy(true);
    setCloseError(null);
    try {
      await api.close(selected, outcome, closeNote || undefined, followUp, notified112, summary, seenSources);
      setMode('normal');
      setNote('');
    } catch (e) {
      setCloseError(e); // pencere açık kalır, hata içinde görünür
      if (e instanceof ApiError && e.status === 409) void load(selected);
    } finally {
      setBusy(false);
    }
  };
  const openClose = () => {
    setCloseError(null);
    setMode('close');
    if (selected) void load(selected); // görüşüldü mü: kişi bu arada kendisi aramış olabilir
  };
  /** T-113 meşgul yakın: adımı açar ve hemen arar. Arama başlamazsa adım açık (sırada) kalır, hata görünür. */
  const retryBusy = (n: number) => {
    if (!mine || !selected) return;
    const id = selected;
    void run(`call:${id}`, async () => {
      const d = await api.reopenStep(id, n, t('O-UI-RETRY-BUSY-REASON'));
      if (d.chain?.current !== n) return d;
      if (selectedRef.current === id) showResult(d);
      const called = await api.call(id, n);
      setCallback(null);
      return called;
    });
  };
  const chain112 = detail?.chain?.steps.some((s) => s.kind === 'CALL_112' && s.result === 'REACHED');
  const phoneAction = (key: string, fn: (callId: string) => Promise<unknown>) => {
    if (!live) return;
    void run(`${key}:${live.call.id}`, async () => {
      await fn(live.call.id);
      const d = await api.event(live.eventId);
      observe(d);
      if (selectedRef.current === live.eventId) return d;
    });
  };
  /** 112 penceresi yalnız kendi isteğini bekler; süren arama onu kilitlemez. */
  const [escalating, setEscalating] = useState(false);
  const escalate = async (reason: EscalateReason) => {
    setEscalating(true);
    if (await run(`escalate:${selected}`, () => api.escalate(selected!, reason))) setMode('normal');
    setEscalating(false);
  };

  // ---- T-108 devir ve çıkış ----
  const [targets, setTargets] = useState<HandoverTarget[]>([]);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const openHandover = () => {
    if (!mine) return;
    setDialogError(null);
    setTargets([]);
    setDialog('handover');
    void handoverTargets(api, me, !!onSupervisor).then(setTargets);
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
  const guard = useLogoutGuard({ api, me, onLogout, known: held });

  engagedRef.current = () =>
    !hidden &&
    (isEditing(document.activeElement) ||
      guard.open ||
      dialog === 'handover' ||
      dialog === 'search' ||
      mode === 'close' ||
      mode === 'escalate' ||
      mode === 'skip');

  // ---- klavye (E-10) ----
  const handlers = useRef<(e: KeyboardEvent) => void>(() => undefined);
  handlers.current = (e: KeyboardEvent) => {
    if (hidden) return; // tuşlar öndeki panonun
    // Basılı kalan tuş bir kez sayılır: yinelenen "2" sıradaki adımlara da "cevap yok" yazardı.
    if (e.repeat && e.key === 'Enter' && document.activeElement?.tagName === 'BUTTON') return e.preventDefault();
    const cmd = commandFor(
      {
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        editing: isEditing(document.activeElement),
      },
      dialog || guard.open || modalOpen() ? 'dialog' : mode,
    );
    if (!cmd) return;
    if (e.repeat && cmd.kind !== 'up' && cmd.kind !== 'down') return e.preventDefault();
    const idx = rows.findIndex((i) => i.eventId === selected);
    switch (cmd.kind) {
      case 'escape':
        if (isEditing(document.activeElement)) (document.activeElement as HTMLElement).blur();
        setMode('normal');
        setDialog(null);
        setPersonOpen(false);
        guard.close();
        return;
      case 'up':
      case 'down': {
        const next = rows[Math.min(Math.max(idx + (cmd.kind === 'up' ? -1 : 1), 0), rows.length - 1)];
        if (next) choose(next.eventId);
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
        if (mine) openClose();
        break;
      case 'escalate':
        if (mine) {
          setDialog(null);
          guard.close();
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

  const showTimeline = () => {
    const title = document.getElementById('timeline-title');
    title?.scrollIntoView({ block: 'start' });
    title?.focus({ preventScroll: true });
  };
  // Masaüstünde kişi panelinde, dar ekranda olay kartının altında; her zaman tek panel.
  const devices = ev && (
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
    />
  );

  const layout = (
    <div
      className={`layout v-${viewport} pane-${pane}${personOpen ? ' person-open' : ''}${training ? ' training' : ''}`}
      data-viewport={viewport}
      hidden={hidden}
      inert={hidden}
    >
      <TopBar
        training={training}
        operator={operatorName}
        online={online}
        flash={flash}
        inbound={inbound}
        onLogout={guard.logout}
        myStatus={myStatus}
        onMyStatus={changeMyStatus}
        soundPending={!soundOk}
        {...(onSupervisor ? { onSupervisor } : {})}
        {...(onAdmin ? { onAdmin } : {})}
      />
      <Banners
        items={banners}
        error={viewport === 'phone' && pane !== 'event' ? error : null}
        onAction={(k) =>
          k === 'sound-off'
            ? void unlockSound()
            : k === 'not-responding'
              ? changeMyStatus('AVAILABLE')
              : setDialog('sound')
        }
      />
      {/* Sonuç girilince sıradaki adım ekran okuyucuya da söylenir. */}
      <p className="sr-only" role="status">
        {mine && current ? `${t('O-UI-NEXT-STEP')}: ${stepLabel(current)}` : ''}
      </p>
      <div className="side">
        <QueueList
          items={rows}
          selected={selected}
          me={me}
          now={now}
          lockNow={offlineAt ?? now}
          loaded={synced}
          onSelect={(id) => {
            choose(id);
            setPane('event');
          }}
        />
        {viewport !== 'phone' && ev && (
          <div className="dock">
            {mine && <NotePanel value={note} noteRef={noteRef} onChange={setNote} />}
            {!!detail?.timeline?.length && (
              <button type="button" onClick={showTimeline}>
                {t('O-UI-TIMELINE')}
              </button>
            )}
          </div>
        )}
      </div>
      {/* Tablette kişi çekmecesi açıkken alttaki karta dokunmak çekmeceyi de kapatır: yanıt düğmeleri örtülü kalmaz. */}
      <main className="center" onClickCapture={() => setPersonOpen(false)}>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {item ? (
          <EventCard
            layout={viewport}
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
            onScriptRead={(n) => void run(`script:${selected}:${n}`, () => api.scriptRead(selected!, n))}
            onClose={openClose}
            onEscalate={() => setMode('escalate')}
            onReopen={(n, reason) => void run(`reopen:${selected}`, () => api.reopenStep(selected!, n, reason))}
            onRetryBusy={retryBusy}
            onBack={() => setMode('normal')}
          >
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
          </EventCard>
        ) : (
          <p className="muted pad">{t('O-UI-NO-SELECTION')}</p>
        )}
        {viewport !== 'desktop' && devices}
        {ev && ev.state !== 'CLOSED' && <VitalsPanel key={`vitals-${ev.id}`} api={api} event={ev} />}
      </main>
      <PersonPanel
        item={item}
        card={card && card.id === selected ? card.card : undefined}
        cardFailed={cardFailed !== null && cardFailed === selected}
        onRetryCard={() => setCardTry((n) => n + 1)}
        mine={mine}
        onOpenEvent={choose}
        {...(viewport === 'desktop' && ev ? { location: detail?.location, flags: detail?.personFlags } : {})}
      >
        {viewport === 'desktop' && devices}
      </PersonPanel>
      <PhoneBar
        phone={phoneState}
        call={live?.call ?? null}
        otherEventId={live && live.eventId !== selected ? live.eventId : null}
        now={now}
        busy={busy}
        onHold={(on) => phoneAction('hold', (id) => api.hold(id, on))}
        onAddFamily={() => phoneAction('conference', (id) => api.conference(id))}
        onHangup={() => {
          phoneRef.current?.hangup();
          phoneAction('hangup', (id) => api.hangup(id));
        }}
        callbackId={callback?.inboundId ?? null}
        missed={missed?.length ?? null}
        onSearch={openSearch}
        onMissed={() => setDialog('missed')}
        onAccept={() => phoneRef.current?.accept()}
        onReject={() => phoneRef.current?.reject()}
        onOpenEvent={choose}
      >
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
        {viewport !== 'phone' && mine && (
          <EventActions
            state={ev.state}
            current={current}
            busy={busy}
            onEscalate={() => setMode('escalate')}
            onHandover={openHandover}
            onClose={openClose}
          />
        )}
      </PhoneBar>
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
            confirmSound({ sub: me, session });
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
          inboundId={searchFor.inboundId}
          ambiguous={searchFor.ambiguous}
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
          onStarted={(id) => setCallback({ inboundId: id, at: Date.now(), connected: false })}
          onSearch={openSearch}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'handover' && mine && ev && (
        <HandoverDialog
          busy={busy}
          targets={targets}
          returns={releasesTo(ev.state)}
          error={dialogError}
          onSubmit={(to, n) => void handover(to, n)}
          onCancel={() => setDialog(null)}
        />
      )}
      {guard.dialog}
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
          onNote={setNote}
          busy={busy}
          ask112For={ev ? asks112For(ev) : []}
          facts={closeFacts(detail)}
          called112={ev?.state === 'DISPATCH' || !!chain112}
          priority={ev?.priority ?? item?.priority ?? 1}
          isTest={isTest}
          error={closeError}
          {...(ev?.sourceSignalIds ? { sources: ev.sourceSignalIds.length } : {})}
          {...(selected && queue.alarms?.[selected] ? { alarm: queue.alarms[selected] } : {})}
          onSubmit={(o, n, f, x, s, seen) => void close(o, n, f, x, s, seen)}
          onCancel={() => setMode('normal')}
        />
      )}
      {mode === 'escalate' && mine && (
        <EscalateDialog
          busy={escalating}
          error={error}
          onSubmit={(r) => void escalate(r)}
          onCancel={() => setMode('normal')}
        />
      )}
    </div>
  );
  return (
    <>
      {hidden && (held.length > 0 || waiting.length > 0 || talking || flash) && (
        <section className="behind" aria-label={t('O-UI-TITLE')} data-testid="console-behind">
          <p role="status">
            {flash && <strong>{flash} </strong>}
            {talking && `${t('O-UI-PHONE-CONNECTED')}. `}
            {t('O-UI-CONSOLE-BEHIND', { held: held.length, waiting: waiting.length })}
          </p>
          <button type="button" className="primary" onClick={onShow}>
            {action('O-UI-CONSOLE-BEHIND')}
          </button>
        </section>
      )}
      {!hidden && waitingOffer && (
        <section className="offer-pending" data-testid="offer-pending">
          <p role="alert">{t('O-UI-OFFER-PENDING', { type: t(`O-TYPE-${waitingOffer.type}`) })}</p>
          <span className="offer-left">{clock((Date.parse(waitingOffer.offerUntil!) - now) / 1000)}</span>
          <button type="button" className="primary" onClick={() => openOffer(waitingOffer.eventId)}>
            {action('O-UI-OFFER-PENDING')}
          </button>
        </section>
      )}
      {layout}
    </>
  );
}

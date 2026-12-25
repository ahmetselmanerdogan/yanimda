import { useCallback, useEffect, useState } from 'react';

import { type Api, ApiError, CALL_ACTIVE, type CallView, type EventWithChain, type PersonHit } from './api';
import { has, t } from './i18n';
import type { IncomingSos, PhoneSnapshot } from './softphone';

/**
 * T-108 (operasyon-10) telefon barı seçili olaya değil operatörün canlı aramasına bağlıdır: operatör başka olaya
 * bakarken süren görüşmeyi bekletebilir ve kapatabilir.
 */
export interface LiveCall {
  eventId: string;
  call: CallView;
}

/** Olay bendeyse süren araması. */
export function activeCallOf(d: EventWithChain | null, me: string): CallView | null {
  if (!d || d.event.operatorId !== me) return null;
  return d.calls?.filter((c) => CALL_ACTIVE.includes(c.status)).at(-1) ?? null;
}

/** Yeni olay ayrıntısından sonra canlı arama: aynı olayın araması bittiyse düşer, başka olayınki korunur. */
export function nextLive(prev: LiveCall | null, d: EventWithChain, me: string): LiveCall | null {
  const call = activeCallOf(d, me);
  if (call) return { eventId: d.event.id, call };
  return prev?.eventId === d.event.id ? null : prev;
}

/**
 * 112 masa hattından konuşulurken yazılım telefonu bağlı görünmez: "Sabit hattan aradım" işareti görüşme sayılır.
 * Sonuç girilmesi unutulursa alarm kısık kalmasın diye en çok 3 dk; seçili olaya bağlı değildir.
 */
export interface DeskCall {
  eventId: string;
  at: number;
}
const DESK_TALK_MS = 3 * 60_000;

/** Yeni olay ayrıntısından sonra masa hattı görüşmesi: sonucu girilen düşer, başka olayınki (en yenisi) korunur. */
export function nextDesk(prev: DeskCall | null, d: EventWithChain, me: string): DeskCall | null {
  const id = d.event.id;
  const step = d.chain?.steps.find((s) => s.n === d.chain!.current);
  if (d.event.operatorId !== me || step?.kind !== 'CALL_112' || !step.calledAt)
    return prev?.eventId === id ? null : prev;
  const at = Date.parse(step.calledAt);
  return prev && (prev.eventId === id ? prev.at === at : prev.at > at) ? prev : { eventId: id, at };
}
export const deskTalking = (c: DeskCall | null, held: string[], now: number) =>
  !!c && held.includes(c.eventId) && now - c.at < DESK_TALK_MS;

const POLL_MS = 1_500;

export function useLiveCall(x: {
  api: Pick<Api, 'event'>;
  me: string;
  /** Seçili olayın ayrıntısı (Console kendisi yeniler). */
  detail: EventWithChain | null;
  /** Bendeki açık olaylar, virgülle. */
  held: string;
}): { live: LiveCall | null; observe(d: EventWithChain): void } {
  const { api, me, detail, held } = x;
  const [live, setLive] = useState<LiveCall | null>(null);
  const observe = useCallback((d: EventWithChain) => setLive((p) => nextLive(p, d, me)), [me]);
  useEffect(() => {
    if (detail) observe(detail);
  }, [detail, observe]);
  // Olay benden çıktıysa araması da bar'dan çıkar.
  const mine = !!live && held.split(',').includes(live.eventId);
  // Sayfa yenilendi ya da olay başka yerden geldi: bendeki olaylarda süren arama var mı, bir kez bakılır.
  useEffect(() => {
    for (const id of held.split(',').filter(Boolean)) void api.event(id).then(observe, () => undefined);
  }, [held, api, observe]);
  const other = live && live.eventId !== detail?.event.id ? live.eventId : null;
  useEffect(() => {
    if (!other) return;
    const id = setInterval(() => void api.event(other).then(observe, () => undefined), POLL_MS);
    return () => clearInterval(id);
  }, [other, api, observe]);
  return { live: mine ? live : null, observe };
}

/**
 * Cevapsız aramaya "Geri ara": cihaz arayanı bilmez, kaydı düğme verir. Bağlanan ilk giden görüşmeye aittir ve onunla
 * biter; bağlanmazsa süreyle düşer ki sonraki aramada bayat arayan görünmesin.
 */
export interface Callback {
  inboundId: string;
  at: number;
  connected: boolean;
}
const CALLBACK_WAIT_MS = 60_000;
export function nextCallback(
  c: Callback | null,
  phone: Pick<PhoneSnapshot, 'connected' | 'inbound'>,
  now: number,
): Callback | null {
  if (!c) return null;
  const talking = phone.connected && !phone.inbound;
  if (c.connected) return talking ? c : null;
  if (talking) return { ...c, connected: true };
  return now - c.at < CALLBACK_WAIT_MS ? c : null;
}

/** Bekleyen `?event=` olayı kapanmış mı: kuyruk kopyasında yok diye değil, sunucuya sorularak karar verilir. */
export function watchGone(
  load: () => Promise<Pick<EventWithChain, 'event'>>,
  onGone: () => void,
  everyMs = 5_000,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    let gone = false;
    try {
      const { state } = (await load()).event;
      gone = state === 'CLOSED' || state === 'FOLLOW_UP' || state === 'CANCELLED_BY_USER';
    } catch (e) {
      gone = e instanceof ApiError && (e.status === 404 || e.status === 403);
    }
    if (stopped) return;
    if (gone) onGone();
    else timer = setTimeout(() => void tick(), everyMs);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Telefon barındaki arayan: gelen arama ya da süren "Geri ara" görüşmesi (kimin aradığı kayıttan bilinmez). */
export type Caller = IncomingSos & { callback?: boolean };
/** Numara birden çok kişide kayıtlı: hangisi olduğu sorulup seçilir. */
export const isAmbiguous = (c: IncomingSos) => (c.candidates ?? 0) > 1;

/**
 * Gelen aramanın eşleşme durumu: "Arayan: yakını · açık olayı yok"; numara birden çok kişideyse kaç kişi; eşleşmediyse
 * "Kayıtlı olmayan numara".
 */
export function callerText(c: Caller): string {
  if (c.callback) return t('O-UI-CALLER-CALLBACK');
  if (isAmbiguous(c)) return t('O-UI-CALLER-AMBIGUOUS', { n: c.candidates! });
  const code = c.callerRole ? `O-UI-CALLER-${c.callerRole}` : null;
  if (code && has(code)) return c.eventId ? t(code) : `${t(code)} · ${t('O-UI-INBOUND-NO-EVENT')}`;
  return t(c.eventId ? 'O-UI-INBOUND-EVENT' : 'O-UI-INBOUND-UNKNOWN');
}

/** Süren aramadaki numaranın kayıtlı olduğu kişiler. Sunucu aday yoksa sorgu ister (400): boş liste, kişi aranır. */
export async function candidatePersons(api: Pick<Api, 'searchPersons'>, inboundId: string): Promise<PersonHit[]> {
  try {
    return (await api.searchPersons(null, inboundId)).items;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'O-ERR-SEARCH-QUERY') return [];
    throw e;
  }
}

// ---- `?missed=1`: amir uyarısından cevapsız aramalar listesi ----
export const missedParam = (search: string = window.location.search): boolean =>
  new URLSearchParams(search).get('missed') === '1';
export const clearMissedParam = () => dropParam('missed');

// ---- `?event=<id>`: bildirimden ve amir panosundan açılan olay ----
export const eventParam = (search: string = window.location.search): string | null =>
  new URLSearchParams(search).get('event') || null;
/** Açılan olayın adresi temizlenir: yenilemede yeniden seçtirmez. */
export const clearEventParam = () => dropParam('event');
function dropParam(name: string): void {
  const p = new URLSearchParams(window.location.search);
  if (!p.has(name)) return;
  p.delete(name);
  const q = p.toString();
  window.history.replaceState({}, '', `${window.location.pathname}${q ? `?${q}` : ''}`);
}

import { useCallback, useEffect, useState } from 'react';

import { type Api, CALL_ACTIVE, type CallView, type EventWithChain } from './api';
import { has, t } from './i18n';
import type { IncomingSos } from './softphone';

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

/** Gelen aramanın eşleşme durumu: "Arayan: yakını · açık olayı yok"; eşleşmediyse "Kayıtlı olmayan numara". */
export function callerText(c: IncomingSos): string {
  const code = c.callerRole ? `O-UI-CALLER-${c.callerRole}` : null;
  if (code && has(code)) return c.eventId ? t(code) : `${t(code)} · ${t('O-UI-INBOUND-NO-EVENT')}`;
  return t(c.eventId ? 'O-UI-INBOUND-EVENT' : 'O-UI-INBOUND-UNKNOWN');
}

// ---- `?event=<id>`: bildirimden ve amir panosundan açılan olay ----
export const eventParam = (search: string = window.location.search): string | null =>
  new URLSearchParams(search).get('event') || null;
/** Açılan olayın adresi temizlenir: yenilemede yeniden seçtirmez. */
export function clearEventParam(): void {
  const p = new URLSearchParams(window.location.search);
  if (!p.has('event')) return;
  p.delete('event');
  const q = p.toString();
  window.history.replaceState({}, '', `${window.location.pathname}${q ? `?${q}` : ''}`);
}

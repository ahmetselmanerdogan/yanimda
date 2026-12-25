import { useEffect, useState } from 'react';

import { type Api, isUnsupported, type OpsStatus } from './api';
import type { SoundState } from './sound';

/**
 * T-108 (operasyon-3, sistem-5) servis durumu ve kalıcı bantlar. Kuyruk eşitlemesiyle aynı aralıkta (5 sn) okunur; uç
 * yoksa (eski API) bant çizilmez ve dakikada bir yeniden denenir. Yanıt kesilirse eski durum en çok 20 sn gösterilir.
 */
export const OPS_EVERY_MS = 5_000;
const OPS_MISSING_MS = 60_000;
const MAX_FAILURES = 4;

/** Durumu izler; dönen fonksiyon durdurur. */
export function watchOps(load: () => Promise<OpsStatus>, onStatus: (s: OpsStatus | null) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failures = 0;
  const tick = async () => {
    let wait = OPS_EVERY_MS;
    try {
      const s = await load();
      failures = 0;
      if (!stopped) onStatus(typeof s?.operatorsAvailable === 'number' ? s : null);
    } catch (e) {
      const missing = isUnsupported(e);
      if (missing) wait = OPS_MISSING_MS;
      if (!stopped && (missing || ++failures >= MAX_FAILURES)) onStatus(null);
    }
    if (!stopped) timer = setTimeout(() => void tick(), wait);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function useOpsStatus(api: Pick<Api, 'opsStatus'>): OpsStatus | null {
  const [status, setStatus] = useState<OpsStatus | null>(null);
  useEffect(() => watchOps(() => api.opsStatus(), setStatus), [api]);
  return status;
}

export type BannerKind = 'no-operator' | 'cpaas' | 'auth' | 'waiting' | 'sound-off' | 'sound-check';
export interface Banner {
  kind: BannerKind;
  code: string;
  tone: 'danger' | 'warn';
  n?: number;
}

/**
 * Gösterilecek bantlar, önem sırasıyla. Hiçbiri kapatılamaz: neden düzelince kendiliğinden kalkar.
 * `holding`: operatörün elinde olay var (o zaman kuyruktaki acil olay gözünden kaçabilir).
 */
export function bannersOf(x: {
  status: OpsStatus | null;
  /** Konsol, süresi dolmuş token'la uzatma süresinde (Keycloak'a ulaşılamıyor). */
  authGrace?: boolean;
  holding?: boolean;
  sound?: SoundState;
  /** Hoparlör testi bekleniyor. */
  soundPending?: boolean;
}): Banner[] {
  const s = x.status;
  const out: Banner[] = [];
  if (s?.operatorsAvailable === 0) out.push({ kind: 'no-operator', code: 'O-UI-NO-OPERATOR', tone: 'danger' });
  if (s && s.waitingP1 > 0 && x.holding)
    out.push({ kind: 'waiting', code: 'O-UI-WAITING-P1', tone: 'danger', n: s.waitingP1 });
  if (s?.cpaas === 'down') out.push({ kind: 'cpaas', code: 'O-UI-CPAAS-DOWN', tone: 'danger' });
  if (s?.auth === 'grace' || x.authGrace) out.push({ kind: 'auth', code: 'O-UI-AUTH-GRACE', tone: 'warn' });
  if (x.sound && x.sound !== 'running') out.push({ kind: 'sound-off', code: 'O-UI-SOUND-OFF', tone: 'danger' });
  if (x.soundPending) out.push({ kind: 'sound-check', code: 'O-UI-SOUND-PENDING', tone: 'warn' });
  return out;
}

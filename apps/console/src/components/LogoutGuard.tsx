import { type ReactNode, useRef, useState } from 'react';

import { type Api, ApiError, errorText, isUnsupported, type QueueItem } from '../lib/api';
import { t } from '../lib/i18n';
import { heldBy, isConfirmed } from '../lib/queue';
import { LogoutDialog } from './Dialogs';

type GuardApi = Pick<Api, 'queue' | 'handover'>;
const QUEUE_WAIT_MS = 3_000;

/**
 * Bu hesabın elindeki açık olaylar, sunucudan. Cevap gelmezse ekranın bildiği liste (`known`): sunucu kapalıyken
 * çıkış kilitlenmez.
 */
export async function heldEvents(api: GuardApi, me: string, known: QueueItem[] = []): Promise<QueueItem[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), QUEUE_WAIT_MS);
  });
  try {
    return heldBy((await Promise.race([api.queue(), late])).items, me, Date.now());
  } catch {
    return known;
  } finally {
    clearTimeout(timer);
  }
}

/** Hepsini bırakır; arada başkasına geçmiş olay atlanır. Eski API'de devir ucu yok: kilit süresi dolunca kuyruğa döner. */
export async function releaseAll(
  api: GuardApi,
  items: QueueItem[],
  note: string,
  onReleased: (eventId: string) => void,
): Promise<void> {
  for (const i of items) {
    try {
      await api.handover(i.eventId, null, note);
    } catch (e) {
      if (isUnsupported(e)) return;
      if (!(e instanceof ApiError && e.code === 'O-ERR-NOT-YOURS')) throw e;
    }
    onReleased(i.eventId);
  }
}

/**
 * Çıkış denetimi (T-108, operasyon-9): konsol, amir panosu ve yönetim paneli aynı kuralı kullanır. Elinde açık olay
 * varken çıkılmaz: olay kilit süresi dolana kadar sahipsiz beklerdi.
 */
export function useLogoutGuard(x: { api: GuardApi; me: string; onLogout(): void; known?: QueueItem[] }): {
  logout(): void;
  open: boolean;
  close(): void;
  dialog: ReactNode;
} {
  const [events, setEvents] = useState<QueueItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asking = useRef(false);
  const close = () => setEvents(null);
  const logout = () => {
    if (asking.current) return;
    asking.current = true;
    void heldEvents(x.api, x.me, x.known)
      .then((held) => {
        if (!held.length) return x.onLogout();
        setError(null);
        setEvents(held);
      })
      .finally(() => (asking.current = false));
  };
  const release = async (items: QueueItem[], note: string) => {
    setBusy(true);
    setError(null);
    try {
      await releaseAll(x.api, items, note, (id) => setEvents((xs) => xs?.filter((i) => i.eventId !== id) ?? null));
      x.onLogout();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return {
    logout,
    open: !!events,
    close,
    dialog: events && (
      <LogoutDialog
        busy={busy}
        events={events.map((i) => ({
          id: i.eventId,
          label: [t(`O-TYPE-${i.type}`), i.person?.displayName].filter(Boolean).join(' · '),
          confirmed: isConfirmed(i.state),
        }))}
        error={error}
        onRelease={(note) => void release(events, note)}
        onCancel={close}
      />
    ),
  };
}

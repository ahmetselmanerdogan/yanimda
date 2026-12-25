import type { Api } from './api';

/** VAPID açık anahtarı (base64url) → Uint8Array (PushManager.subscribe). */
export function urlBase64ToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const b64 = (s + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export type PushState = 'unsupported' | 'disabled' | 'denied' | 'on' | 'off';

/** Tarayıcı ve sunucu web push'u destekliyor mu, bu cihaz abone mi. */
export async function pushState(api: Api): Promise<PushState> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))
    return 'unsupported';
  const cfg = await api.pushConfig().catch(() => ({ enabled: false, publicKey: null }));
  if (!cfg.enabled || !cfg.publicKey) return 'disabled';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  // Kayıt henüz yoksa (main.tsx SW'yi `load`da kaydeder) 'off': düğme görünür; enablePush kaydı yeniden denetler.
  return (await reg?.pushManager.getSubscription()) ? 'on' : 'off';
}

/**
 * Amir uyarıları için bu cihazı abone eder (izin ister). Service worker kayıtlı değilse (geliştirme sunucusu, SW
 * engelli tarayıcı) `serviceWorker.ready` hiç çözülmez: önce kayıt aranır, yoksa 'unsupported'.
 */
export async function enablePush(api: Api): Promise<PushState> {
  if (!('serviceWorker' in navigator) || !(await navigator.serviceWorker.getRegistration())) return 'unsupported';
  const cfg = await api.pushConfig();
  if (!cfg.enabled || !cfg.publicKey) return 'disabled';
  if ((await Notification.requestPermission()) !== 'granted') return 'denied';
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(cfg.publicKey) }));
  await api.pushSubscribe(sub.toJSON());
  return 'on';
}

export async function disablePush(api: Api): Promise<PushState> {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api.pushUnsubscribe(sub.endpoint).catch(() => undefined);
    await sub.unsubscribe();
  }
  return 'off';
}

/**
 * Bildirime tıklanınca service worker adresi buraya yollar: sayfa yenilenmeden açılır (yenileme operatörün süren
 * görüşmesini koparırdı). Yanıt gelmezse service worker sayfayı kendisi yönlendirir.
 */
export function onNotificationOpen(open: (path: string) => void): () => void {
  const sw = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker;
  if (!sw) return () => undefined;
  const on = (e: MessageEvent) => {
    const d = e.data as { type?: unknown; url?: unknown } | null;
    if (d?.type !== 'open' || typeof d.url !== 'string') return;
    const u = new URL(d.url, window.location.origin);
    if (u.origin !== window.location.origin) return;
    e.ports[0]?.postMessage('ok');
    open(u.pathname + u.search);
  };
  sw.addEventListener('message', on);
  return () => sw.removeEventListener('message', on);
}

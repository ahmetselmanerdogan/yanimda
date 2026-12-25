import type { DeviceCategory, DeviceHealth, DeviceHealthFall, DeviceHealthSummary } from '@yanimda/contracts';

/**
 * T-103 cihaz sağlığı (HEARTBEAT `payload.health`): saat düşme algılamayı gerçekten kaydedebildi mi, hangi izinler
 * eksik, ekran kilidi / Türkçe ses / boş alan. Saf fonksiyonlar; veritabanı ve olay motoru bilmez.
 *
 * Alan hiç gelmemişse (eski istemci) davranış değişmez. Bozuk alan yok sayılır: canlılık sinyali, içindeki yanlış
 * tipli bir ek yüzünden reddedilmez.
 */
const FALL: readonly DeviceHealthFall[] = ['registered', 'unsupported', 'no-permission', 'failed'];
const PERM = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_PERMS = 20;

/** Boş alan bu kadar MB'ın altına inince aileye F-STORAGE-LOW; OK sınırının üstüne çıkmadan yeniden bildirilmez. */
export const STORAGE_LOW_MB = 50;
export const STORAGE_OK_MB = 100;

/** Saklanan biçim (device.device.health): son bildirim + boş alan uyarısının açık olup olmadığı. */
export type StoredHealth = DeviceHealth & { storageLow?: boolean };

/** Pil yüzdesi (0–100, yuvarlanmış); aralık dışı ya da sayı olmayan değer bilinmiyor sayılır (H39). */
export function batteryPctOf(v: unknown): number | null {
  return typeof v === 'number' && v >= 0 && v <= 100 ? Math.round(v) : null;
}

export function parseHealth(v: unknown): DeviceHealth | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const h = v as Record<string, unknown>;
  const out: DeviceHealth = { missingPerms: [] };
  if (FALL.includes(h.fall as DeviceHealthFall)) out.fall = h.fall as DeviceHealthFall;
  if (Array.isArray(h.missingPerms))
    out.missingPerms = [...new Set(h.missingPerms.filter((p): p is string => typeof p === 'string' && PERM.test(p)))]
      .sort()
      .slice(0, MAX_PERMS);
  if (typeof h.screenLock === 'boolean') out.screenLock = h.screenLock;
  if (typeof h.ttsTr === 'boolean') out.ttsTr = h.ttsTr;
  if (typeof h.freeMb === 'number' && Number.isFinite(h.freeMb) && h.freeMb >= 0) out.freeMb = Math.floor(h.freeMb);
  // Hiçbir geçerli alan yoksa bildirim sayılmaz ({} veya tümü bozuk).
  return Object.keys(out).length > 1 || Array.isArray(h.missingPerms) ? out : null;
}

/** Yeni bildirim eskisinin üzerine: gelmeyen isteğe bağlı alan son bilinen değerini korur. */
export function mergeHealth(prev: StoredHealth | null, next: DeviceHealth): StoredHealth {
  const free = next.freeMb ?? prev?.freeMb;
  const storageLow =
    free !== undefined && (free < STORAGE_LOW_MB || (prev?.storageLow === true && free < STORAGE_OK_MB));
  const merged: StoredHealth = { ...prev, ...next };
  delete merged.storageLow;
  return storageLow ? { ...merged, storageLow } : merged;
}

/** Düşme algılama çalışmıyorsa aileye gidecek metin: aile düzeltebilir (izin, kayıt) ya da saat desteklemiyor. */
const fallCode = (h: StoredHealth | null) =>
  h?.fall === undefined || h.fall === 'registered'
    ? null
    : h.fall === 'unsupported'
      ? 'F-FALL-UNSUPPORTED'
      : 'F-FALL-OFF';

/** Düşme algılamanın gerektirdiği izinler (F-FALL-OFF metni bunları zaten söyler). */
export const isFallPerm = (perm: string) => /BODY_SENSORS|ACTIVITY_RECOGNITION/i.test(perm);

/**
 * Durum kötüye döndüğünde aileye gidecek kodlar — yalnız geçişte, durum başına bir kez (düzelip yeniden bozulursa
 * yeniden). Düşme, ekran kilidi ve ses yalnız saatte sorulur; boş alan her cihazda.
 */
export function healthAlerts(prev: StoredHealth | null, next: StoredHealth, category: DeviceCategory): string[] {
  const codes: string[] = [];
  if (category === 'WATCH') {
    const fall = fallCode(next);
    if (fall && fall !== fallCode(prev)) codes.push(fall);
    if (next.screenLock === true && prev?.screenLock !== true) codes.push('F-WATCH-LOCK');
    if (next.ttsTr === false && prev?.ttsTr !== false) codes.push('F-TTS-MISSING');
  }
  if (next.storageLow && !prev?.storageLow) codes.push('F-STORAGE-LOW');
  return codes;
}

/** Eksik izin kümesi değişti ve boş değil (F-PERM). */
export const newMissingPerms = (prev: StoredHealth | null, next: StoredHealth): string[] =>
  next.missingPerms.length && next.missingPerms.join() !== (prev?.missingPerms ?? []).join() ? next.missingPerms : [];

/** Cihaz kartı özeti: bildirilmeyen alan null ("doğrulanmadı"). */
export function healthSummary(
  h: StoredHealth | null | undefined,
  at: Date | string | null,
): DeviceHealthSummary | null {
  if (!h) return null;
  return {
    fall: h.fall ?? null,
    missingPerms: h.missingPerms ?? [],
    screenLock: h.screenLock ?? null,
    ttsTr: h.ttsTr ?? null,
    freeMb: h.freeMb ?? null,
    at: at ? new Date(at).toISOString() : null,
  };
}

/**
 * docs/07 S2: Galaxy Watch'ta düşme algılama varsayılan kapalıdır ve Wear OS kaydı (`health.fall = registered`) Samsung'un
 * kendi ayarını göstermez. Model bilgisi `Build.MODEL`: Galaxy Watch `SM-R…` (Watch4–7) ve `SM-L…` (Watch7 / Ultra / 8).
 */
export const isSamsungWatch = (kind: string, model: string | null | undefined) =>
  kind === 'WEAROS_WATCH' && !!model && /^sm-[rl]\d|galaxy|samsung/i.test(model.trim());

/** Düşme yeteneği aile onayı bekliyor mu ("doğrulanmadı"). Düşme sinyali yine de her zaman kabul edilir. */
export const fallUnverified = (kind: string, model: string | null | undefined, confirmedAt: unknown) =>
  !confirmedAt && isSamsungWatch(kind, model);

/** Sağlık bildirimindeki izin adı → kurulum sihirbazının eksik adı (SETUP_REQUIREMENTS); bilinmiyorsa null. */
export function setupRequirementOf(perm: string): string | null {
  const p = perm.replace(/^android\.permission\.(health\.)?/, '').toUpperCase();
  if (p.includes('BACKGROUND') && p.includes('LOCATION')) return 'LOCATION_BACKGROUND';
  if (p.includes('LOCATION')) return 'LOCATION';
  if (p.includes('NOTIFICATION')) return 'NOTIFICATIONS';
  if (p.includes('ACTIVITY_RECOGNITION') || p.includes('MOTION')) return 'MOTION';
  if (p.includes('BATTERY')) return 'BATTERY';
  if (p.startsWith('CALL') || p === 'READ_PHONE_STATE' || p === 'ANSWER_PHONE_CALLS') return 'CALLS';
  if (p.includes('BODY_SENSORS') || p.includes('HEART_RATE') || p.includes('HEALTH')) return 'HEALTH';
  return null;
}

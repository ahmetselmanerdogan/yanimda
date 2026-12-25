import type { ChainStep, DeviceSummary, StepResult, StepTarget } from '@yanimda/contracts';

import { setupRequirementOf } from '../device/device-health';
import { isAlarmWearable, isWearable } from '../event/coverage';

/**
 * T-087 (docs/07 S5) ulaşılamama merdiveni — saf kurallar. Zincir yürütücüsü (ChainService) adım sırası geldiğinde
 * bunlara bakar; sistem cihazı çaldırır, çevrimdışı adımı atlar, ama 112'yi, komşuyu, anahtar sahibini asla kendisi
 * aramaz ve P1 olayı kapatmaz (S5.8) — bunlar operatörün adımlarıdır.
 */

/** Kişiye yönelik sesli cihaz adımları (saat, telefon, en iyi cihaza yeniden). */
export const DEVICE_TARGETS = new Set<StepTarget>(['WATCH', 'ELDER_PHONE', 'VOICE_DEVICE']);
export const isDeviceStep = (s: Pick<ChainStep, 'target'>) => DEVICE_TARGETS.has(s.target);

/** Sistemin kendiliğinden atladığı adımların gerekçe kodları (katalogda, konsol gösterir). */
export const SKIP = {
  offline: 'O-RES-SKIPPED_OFFLINE',
  away: 'O-SKIP-AWAY',
  impaired: 'O-SKIP-IMPAIRED',
  noKeyHolder: 'O-SKIP-NO-KEY-HOLDER',
  outOfHours: 'O-SKIP-OUT-OF-HOURS',
  noSecondVoice: 'O-SKIP-NO-VOICE-2',
} as const;

/**
 * Merdivendeki sesli hedef (rehber rolü): sesli giyilebilir (saat, kolye) saat adımında, telefon telefon adımında
 * aranır. Sesi olmayan yüzük / kulaklık / küpe asla aranmaz (S5.1); ev ünitesinin rehber rolü yok (aranmaz).
 */
export type VoiceTarget = 'WATCH' | 'ELDER_PHONE';

/**
 * Cihazın sesli hedefi. Kategori, sınıf ve ses yeteneği T-085 kapsama olgularından (sinyalin `source` alanı: adaptör +
 * katalog) gelir; merdiven cihaz modeli bilmez. Sesli arama sırası (voiceOrder) yalnız sesli cihazlarda doludur.
 */
export function voiceTargetOf(d: Pick<DeviceSummary, 'category' | 'voiceOrder'>): VoiceTarget | null {
  if (d.voiceOrder === null) return null;
  if (d.category === 'PHONE') return 'ELDER_PHONE';
  return isWearable(d) ? 'WATCH' : null;
}

/**
 * S5.2 T+0: çaldırılacak cihazlar — çevrimiçi (S3.2: A 15 dk, B 30 dk, köprü), şarjda olmayan ve çıkarılmamış A sınıfı
 * giyilebilirler (takılı bilgisi bilinmiyorsa çaldırılır: çaldırmak zararsız) ve çevrimiçi yaşlı telefonu.
 */
export function ringTargets(devices: DeviceSummary[]): DeviceSummary[] {
  return devices.filter(
    (d) =>
      d.online && ((isAlarmWearable(d) && !d.charging && d.onBody !== false) || voiceTargetOf(d) === 'ELDER_PHONE'),
  );
}

/**
 * T-113: konum istenecek cihazlar. Konum iznini kapalı bildirmiş cihaz (sağlık bilgisi) atlanır; çevrimdışı görünen
 * atlanmaz, yüksek öncelikli push uyuyan telefonu uyandırabilir. Konum yeteneği olmayan modeli DeviceService eler.
 */
export function locateTargets(devices: DeviceSummary[]): DeviceSummary[] {
  return devices.filter((d) => !d.health?.missingPerms.some((p) => setupRequirementOf(p) === 'LOCATION'));
}

export interface LadderContext {
  now: Date;
  /** Kişinin cihaz kartları (T-085 kapsama olguları: çevrimiçi, takılı, şarjda, sesli arama sırası). */
  devices: DeviceSummary[];
  /** S5.9: işitme/konuşma güçlüğü — otomatik cevap ulaşılamadı sayılır, yakınlara daha erken geçilir. */
  impaired: boolean;
  /** S5.5: kişi evden awayFromHomeM'den uzakta (yalnız taze ve isabetli konumla: location.ts, state = AWAY). */
  awayFromHome: boolean;
  /** S5.6: aranabilir anahtar sahibi var mı; kayıtlı ama ulaşılabilir saat dışında mı; hiç yok mu. */
  keyHolder: 'AVAILABLE' | 'OUT_OF_HOURS' | 'NONE';
  /**
   * T-105: P1'de sesli cihaz ancak bu kadar dk'dır görülmediyse çevrimdışı sayılır (daha yakında görülen aranır);
   * P1 değilse null: kapsamanın çevrimiçi kuralı.
   */
  p1OfflineSkipMin?: number | null;
}

/** Cihaz aranmaya değer mi: çevrimiçi ya da P1'de son p1OfflineSkipMin dk içinde görülmüş. */
export function reachableDevice(
  d: Pick<DeviceSummary, 'online' | 'lastSeenAt'>,
  ctx: Pick<LadderContext, 'now' | 'p1OfflineSkipMin'>,
): boolean {
  if (d.online) return true;
  if (!ctx.p1OfflineSkipMin || !d.lastSeenAt) return false;
  return ctx.now.getTime() - Date.parse(d.lastSeenAt) <= ctx.p1OfflineSkipMin * 60_000;
}

export interface AutoSkip {
  result: Extract<StepResult, 'SKIPPED' | 'OFFLINE_SKIPPED'>;
  reason: string;
}

/**
 * S5.2 sesli giyilebilirler (saat, sesli kolye) sesli arama sırasında (S1.8). Saat adımı `contactIndex` ile kaçıncı
 * sesli giyilebilirin arandığını taşır: CALL_WATCH 1. sesli cihaz, CALL_VOICE_2:2 ikincisi.
 */
export const voiceWearables = (devices: DeviceSummary[]) =>
  devices.filter((d) => voiceTargetOf(d) === 'WATCH').sort((a, b) => a.voiceOrder! - b.voiceOrder!);
/** Saat adımının sırası (0: 1. sesli cihaz). */
export const wearableIndex = (step: Pick<ChainStep, 'target' | 'contactIndex'>) =>
  step.target === 'WATCH' ? Math.max(0, (step.contactIndex ?? 1) - 1) : 0;

const devicesFor = (target: StepTarget, devices: DeviceSummary[]) =>
  devices.filter((d) => {
    const v = voiceTargetOf(d);
    return !!v && (target === 'VOICE_DEVICE' || v === target);
  });

/**
 * Sıradaki adım sistemce atlanmalı mı:
 *  - komşu / anahtar sahibi: kişi evden uzaktaysa (S5.5); anahtar sahibi kayıtlı değilse, P2 ve altında saat dışındaysa
 *  - sesli cihaz: işitme/konuşma güçlüğünde ilk cihaz denemesinden sonrakiler (S5.9); hedefin bilinen cihazları var
 *    ama hiçbiri çevrimiçi değilse (kapsamayla aynı kural: A sınıfı 15 dk, B 30 dk, köprülü cihazda köprü de; P1'de
 *    ancak p1OfflineSkipMin'den uzun süredir görülmediyse) "çevrimdışı — atlandı" (S5.1). Hiç cihaz bilinmiyorsa
 *    (yalnız rehber numarası) atlanmaz: operatör numarayı arar.
 * Aranmaya başlanmış ya da operatörün geri açtığı adım atlanmaz.
 */
export function autoSkip(step: ChainStep, done: ChainStep[], ctx: LadderContext): AutoSkip | null {
  if (step.calledAt || step.result || step.reopenedAt) return null;
  if ((step.target === 'NEIGHBOR' || step.target === 'KEY_HOLDER') && ctx.awayFromHome)
    return { result: 'SKIPPED', reason: SKIP.away };
  if (step.target === 'KEY_HOLDER' && ctx.keyHolder !== 'AVAILABLE')
    return { result: 'SKIPPED', reason: ctx.keyHolder === 'NONE' ? SKIP.noKeyHolder : SKIP.outOfHours };
  if (!isDeviceStep(step)) return null;
  if (ctx.impaired && done.some((s) => isDeviceStep(s) && s.result && s.result !== 'OFFLINE_SKIPPED'))
    return { result: 'SKIPPED', reason: SKIP.impaired };
  const i = wearableIndex(step);
  if (i > 0) {
    // S5.2 2. sesli cihaz: yoksa (sonradan kaldırıldı) atlanır; varsa ama çevrimiçi ikinci sesli giyilebilir yoksa
    // "çevrimdışı — atlandı" (1. adım çevrimiçi olanı aradı).
    const wearables = voiceWearables(ctx.devices);
    if (wearables.length <= i) return { result: 'SKIPPED', reason: SKIP.noSecondVoice };
    if (wearables.filter((d) => reachableDevice(d, ctx)).length <= i)
      return { result: 'OFFLINE_SKIPPED', reason: SKIP.offline };
    return null;
  }
  const own = devicesFor(step.target, ctx.devices);
  if (own.length && !own.some((d) => reachableDevice(d, ctx)))
    return { result: 'OFFLINE_SKIPPED', reason: SKIP.offline };
  return null;
}

/**
 * S5.2 "en iyi cihaza yeniden" ve S3.3 "ilk sesli arama doğrulayan cihaza": doğrulayan cihaz çevrimiçi ve sesliyse o,
 * değilse çevrimiçi sesli cihazlardan sesli arama sırasında (S1.8: elle verilen, takılı, en son görülen) ilki;
 * şarjdaki cihaz en sona. Yoksa undefined (rehber sırası: saat, telefon).
 */
export function bestVoiceTarget(ctx: LadderContext, preferDeviceId?: string | null): VoiceTarget | undefined {
  const d = bestVoiceDevice(ctx, preferDeviceId);
  return d ? voiceTargetOf(d)! : undefined;
}

/** Aranabilir sesli cihazların en iyisi: çevrimiçi olan önce (P1'de yakında görülmüş cihaz yedek). */
function bestVoiceDevice(ctx: DeviceContext, preferDeviceId?: string | null): DeviceSummary | undefined {
  const all = ctx.devices.filter((d) => voiceTargetOf(d) && reachableDevice(d, ctx));
  const preferred = all.find((d) => d.online && d.id === preferDeviceId);
  if (preferred) return preferred;
  return all.sort(
    (a, b) =>
      Number(b.online) - Number(a.online) || Number(a.charging) - Number(b.charging) || a.voiceOrder! - b.voiceOrder!,
  )[0];
}
type DeviceContext = Pick<LadderContext, 'devices' | 'now' | 'p1OfflineSkipMin'>;

/**
 * S5.2 adımın arayacağı cihaz (kendi numarası varsa ondan aranır; yoksa rehberdeki rol numarası):
 *  - saat adımı: çevrimiçi sesli giyilebilirlerden sırası gelen (1. adımda doğrulayan cihaz öne alınır)
 *  - telefon adımı: çevrimiçi telefon, yoksa bilinen telefon
 *  - en iyi cihaza yeniden: bestVoiceTarget ile aynı seçim
 * Bilinen cihaz yoksa undefined.
 */
export function deviceForStep(
  step: Pick<ChainStep, 'target' | 'contactIndex'>,
  ctx: DeviceContext,
  preferDeviceId?: string | null,
): DeviceSummary | undefined {
  if (step.target === 'WATCH') {
    // Çevrimiçi olanlar önce; P1'de son p1OfflineSkipMin dk içinde görülen cihaz onların arkasında yine denenir.
    const all = voiceWearables(ctx.devices).filter((d) => reachableDevice(d, ctx));
    const usable = [...all.filter((d) => d.online), ...all.filter((d) => !d.online)];
    const i = wearableIndex(step);
    const preferred = usable.find((d) => d.online && d.id === preferDeviceId);
    const order = preferred ? [preferred, ...usable.filter((d) => d !== preferred)] : usable;
    return order[i];
  }
  if (step.target === 'ELDER_PHONE') {
    const phones = ctx.devices.filter((d) => voiceTargetOf(d) === 'ELDER_PHONE');
    return phones.find((d) => d.online) ?? phones[0];
  }
  return step.target === 'VOICE_DEVICE' ? bestVoiceDevice(ctx, preferDeviceId) : undefined;
}

/**
 * S5.2 "2. sesli cihaz (varsa)": kişinin ikinci sesli giyilebilir cihazı bilinmiyorsa (çevrimiçi / çevrimdışı) o
 * adım plana hiç girmez. Numaralar yeniden verilir.
 */
export function dropMissingVoiceSteps(steps: ChainStep[], devices: DeviceSummary[]): ChainStep[] {
  const n = voiceWearables(devices).length;
  const kept = steps.filter((s) => wearableIndex(s) === 0 || wearableIndex(s) < n);
  return kept.length === steps.length ? steps : kept.map((s, i) => ({ ...s, n: steps[0]!.n + i }));
}

/**
 * S3.3: doğrulanmış düşmede ilk sesli arama doğrulayan cihaza. Doğrulayan cihaz telefonsa telefon adımı saat
 * adımının önüne alınır (numaralar yeniden verilir); saatse sıra zaten öyledir.
 */
export function orderForCorroboration(steps: ChainStep[], first: VoiceTarget | null | undefined): ChainStep[] {
  if (first !== 'ELDER_PHONE') return steps;
  const watch = steps.findIndex((s) => s.target === 'WATCH');
  const phone = steps.findIndex((s) => s.target === 'ELDER_PHONE');
  if (watch < 0 || phone < 0 || phone < watch) return steps;
  const out = [...steps];
  const [p] = out.splice(phone, 1);
  out.splice(watch, 0, p!);
  return out.map((s, i) => ({ ...s, n: steps[0]!.n + i }));
}

/** S5.5 iki nokta arası uzaklık (m, haversine). */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** S5.2: kuyruğa düşüşten 112 son sınırı. Sınır yoksa (tür, test olayı, kuyruğa düşmemiş) null. */
export function call112Deadline(
  ev: { escalatedAt?: string; isTest: boolean },
  deadlineSec: number | null,
): string | null {
  if (!deadlineSec || ev.isTest || !ev.escalatedAt) return null;
  return new Date(Date.parse(ev.escalatedAt) + deadlineSec * 1000).toISOString();
}

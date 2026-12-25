import type { EventType } from '@yanimda/contracts';

/**
 * E-08 yeni olay sesi (tip bazlı ton dizisi, dosya gerektirmez). P1 (SOS/düşme) üç kısa yüksek ton, diğerleri
 * tek ton. T-108 (E1): giriş yönlendirmeyle geldiği için sayfada henüz tıklama yoktur ve tarayıcı AudioContext'i
 * askıda açar; ses hiç duyulmaz. Durum izlenir, askıdayken konsol "Sesi aç" bandı gösterir, ilk dokunuş sesi açar.
 */
export type SoundState = 'running' | 'suspended' | 'none';
let ctx: AudioContext | undefined;
const listeners = new Set<(s: SoundState) => void>();

const stateOf = (c: AudioContext | undefined): SoundState =>
  c ? (c.state === 'running' ? 'running' : 'suspended') : 'none';

function context(): AudioContext | undefined {
  if (ctx && ctx.state !== 'closed') return ctx;
  try {
    ctx = new AudioContext();
    ctx.onstatechange = () => listeners.forEach((f) => f(stateOf(ctx)));
  } catch {
    ctx = undefined; // tarayıcıda Web Audio yok: görsel uyarı kalır
  }
  return ctx;
}

export const soundState = (): SoundState => stateOf(context());

/** Durumu hemen ve her değişiklikte bildirir. */
export function watchSound(fn: (s: SoundState) => void): () => void {
  listeners.add(fn);
  fn(soundState());
  return () => void listeners.delete(fn);
}

/** Tıklama içinden çağrılır: askıdaki sesi açar. Açıldıysa true. */
export async function unlockSound(): Promise<boolean> {
  const c = context();
  if (!c) return false;
  if (c.state !== 'running') await c.resume().catch(() => undefined);
  const s = stateOf(c);
  listeners.forEach((f) => f(s));
  return s === 'running';
}

const PATTERNS: Partial<Record<EventType, number[]>> = {
  SOS: [988, 988, 988],
  FALL: [880, 988, 880],
  INACTIVITY: [660, 660],
};

/** Elimdeki olayda 112 sınırı geçti: yeni alarmla karışmayan, pes ve iki perdeli ton. */
const DEADLINE_TONES = [440, 330, 440, 330];

/** `volume`: 1 normal; görüşme sürerken kısık (operatör 112 ile konuşuyor olabilir). Çalındıysa true. */
export const alertSound = (type: EventType, priority: number, volume = 1): boolean =>
  play(PATTERNS[type] ?? (priority <= 2 ? [740, 740] : [523]), volume);
export const deadlineSound = (volume = 1): boolean => play(DEADLINE_TONES, volume);

function play(tones: number[], volume: number): boolean {
  const c = context();
  if (!c) return false;
  if (c.state !== 'running') {
    // Askıdayken kurulan tonlar birikir ve ses açılınca hepsi üst üste çalardı: yalnız açmayı dene.
    void unlockSound();
    return false;
  }
  try {
    tones.forEach((f, i) => {
      const o = c.createOscillator();
      const g = c.createGain();
      const at = c.currentTime + i * 0.22;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.25 * volume, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
      o.connect(g).connect(c.destination);
      o.start(at);
      o.stop(at + 0.2);
    });
    return true;
  } catch {
    return false; // ses yoksa görsel uyarı yeter
  }
}

// ---- vardiya başı hoparlör testi: oturum boyunca bir kez (sekme deposu; çıkışta silinir) ----
const CHECK_KEY = 'yanimda.sound-check';
const store = (): Storage | undefined => {
  try {
    return window.sessionStorage;
  } catch {
    return undefined; // depolama kapalı: test her açılışta sorulur
  }
};
export const soundConfirmed = (sub: string): boolean => store()?.getItem(CHECK_KEY) === sub;
export const confirmSound = (sub: string): void => store()?.setItem(CHECK_KEY, sub);
export const clearSoundCheck = (): void => store()?.removeItem(CHECK_KEY);

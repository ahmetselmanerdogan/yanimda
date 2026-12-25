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

/** P1'de düşme dışındaki her olay SOS gibi çalar: türü ne olursa olsun kişi yardım istedi ya da acil teyidi verildi. */
const toneOf = (type: EventType, priority: number) =>
  PATTERNS[priority === 1 && type !== 'FALL' ? 'SOS' : type] ?? (priority <= 2 ? [740, 740] : [523]);

/** `volume`: 1 normal; görüşme sürerken kısık (operatör 112 ile konuşuyor olabilir). Çalındıysa true. */
export const alertSound = (type: EventType, priority: number, volume = 1): boolean =>
  play(toneOf(type, priority), volume);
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

// ---- vardiya başı hoparlör testi: oturum boyunca bir kez ----
/**
 * Onay, kimlik sunucusunun oturum kimliğiyle (`sid`) saklanır ve aynı tarayıcının sekmeleri arasında paylaşılır: ikinci
 * sekme operatörü yeniden teste sokup hesabını molaya düşürmesin. Yeni giriş yeni oturumdur, test yeniden istenir.
 * Oturum kimliği yoksa yalnız bu sekmede geçerlidir. Çıkışta silinir.
 */
const CHECK_KEY = 'yanimda.sound-check';
export interface SoundOwner {
  sub: string;
  session?: string;
}
const store = (kind: 'localStorage' | 'sessionStorage'): Storage | undefined => {
  try {
    return window[kind];
  } catch {
    return undefined; // depolama kapalı: test her açılışta sorulur
  }
};
const place = (o: SoundOwner) => store(o.session ? 'localStorage' : 'sessionStorage');
const valueOf = (o: SoundOwner) => (o.session ? `${o.sub}:${o.session}` : o.sub);
export const soundConfirmed = (o: SoundOwner): boolean => place(o)?.getItem(CHECK_KEY) === valueOf(o);
export const confirmSound = (o: SoundOwner): void => place(o)?.setItem(CHECK_KEY, valueOf(o));
export const clearSoundCheck = (): void => {
  store('localStorage')?.removeItem(CHECK_KEY);
  store('sessionStorage')?.removeItem(CHECK_KEY);
};
/** Aynı oturumun başka sekmesinde onaylandı. */
export function onSoundConfirmed(o: SoundOwner, fn: () => void): () => void {
  const l = (e: StorageEvent) => {
    if (e.key === CHECK_KEY && soundConfirmed(o)) fn();
  };
  window.addEventListener('storage', l);
  return () => window.removeEventListener('storage', l);
}

/** Hoparlör testi yapılmadan Müsait görünen operatör bu süre sonunda molaya alınır. */
export const SOUND_CHECK_MS = 30_000;
/**
 * Testsiz Müsait kalan operatör alarmı duymadan olay alır: molaya alınır. Hemen değil: testi birkaç saniyede bitiren
 * tek operatör servisi bir an bile operatörsüz bırakmasın. Yalnız ekranda görünen sekme sayar (arkada unutulan sekme
 * hesabı molaya düşürmesin). Sunucu reddederse (409, son müsait operatör) aynı aralıkla yeniden denenir: başka
 * operatör gelince mola gerçekleşir.
 */
export function guardUnheard(x: { visible(): boolean; takeBreak(): Promise<unknown> }): () => void {
  let seenMs = 0;
  let asking = false;
  const id = setInterval(() => {
    if (asking || !x.visible()) return;
    seenMs += 1_000;
    if (seenMs < SOUND_CHECK_MS) return;
    seenMs = 0;
    asking = true;
    void x
      .takeBreak()
      .catch(() => undefined)
      .finally(() => (asking = false));
  }, 1_000);
  return () => clearInterval(id);
}

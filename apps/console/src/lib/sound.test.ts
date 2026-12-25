import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** T-108 (E1): giriş yönlendirmeyle geldiği için ses askıda açılır; konsol bunu görür ve dokunuşla açar. */
class FakeCtx {
  static made: FakeCtx[] = [];
  state = 'suspended';
  currentTime = 0;
  onstatechange: (() => void) | null = null;
  oscillators = 0;
  tones: { value: number }[] = [];
  destination = {};
  constructor() {
    FakeCtx.made.push(this);
  }
  async resume() {
    this.state = 'running';
    this.onstatechange?.();
  }
  createOscillator() {
    this.oscillators++;
    const frequency = { value: 0 };
    this.tones.push(frequency);
    return { connect: (x: unknown) => x, start: () => undefined, stop: () => undefined, frequency };
  }
  createGain() {
    const ramp = () => undefined;
    return { connect: (x: unknown) => x, gain: { setValueAtTime: ramp, exponentialRampToValueAtTime: ramp } };
  }
}

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};
/** Tarayıcı penceresi: oturum deposu sekmeye özel, yerel depo ortak. */
const tab = (localStorage = memory()) => {
  const listeners = new Set<(e: { key: string }) => void>();
  return {
    localStorage,
    sessionStorage: memory(),
    addEventListener: (_: string, f: (e: { key: string }) => void) => void listeners.add(f),
    removeEventListener: (_: string, f: (e: { key: string }) => void) => void listeners.delete(f),
    emit: (key: string) => listeners.forEach((f) => f({ key })),
  };
};
beforeEach(() => {
  vi.resetModules();
  FakeCtx.made = [];
  vi.stubGlobal('AudioContext', FakeCtx);
  vi.stubGlobal('window', tab());
});
afterEach(() => vi.unstubAllGlobals());

describe('alarm sesi', () => {
  it('askıda: durum bildirilir, ton kurulmaz (sonra üst üste çalmasın), açılınca çalar', async () => {
    const s = await import('./sound');
    const seen: string[] = [];
    const off = s.watchSound((x) => seen.push(x));
    expect(seen).toEqual(['suspended']);
    FakeCtx.made[0]!.resume = async () => undefined; // dokunuş yok: tarayıcı açmaz
    expect(s.alertSound('SOS', 1)).toBe(false);
    expect(FakeCtx.made[0]!.oscillators).toBe(0);
    expect(await s.unlockSound()).toBe(false);
    FakeCtx.made[0]!.resume = FakeCtx.prototype.resume;
    expect(await s.unlockSound()).toBe(true);
    expect(seen.at(-1)).toBe('running');
    expect(s.alertSound('SOS', 1)).toBe(true);
    expect(FakeCtx.made[0]!.oscillators).toBe(3);
    expect(FakeCtx.made).toHaveLength(1);
    off();
  });
  it('112 sınırı sesi hiçbir yeni alarmın tonunu taşımaz', async () => {
    const s = await import('./sound');
    await s.unlockSound();
    const c = FakeCtx.made[0]!;
    expect(s.deadlineSound()).toBe(true);
    const deadline = c.tones.splice(0).map((f) => f.value);
    for (const type of ['SOS', 'FALL', 'INACTIVITY', 'CALLBACK', 'HEART_ANOMALY'] as const)
      for (const priority of [1, 3]) s.alertSound(type, priority);
    expect(deadline.length).toBeGreaterThan(0);
    expect(c.tones.filter((f) => deadline.includes(f.value))).toEqual([]);
  });
  it('P1 olan her olay SOS gibi çalar (yardım isteyen kişi, bırakılan acil teyit); düşmenin sesi kendinin', async () => {
    const s = await import('./sound');
    await s.unlockSound();
    const c = FakeCtx.made[0]!;
    const tones = (type: Parameters<typeof s.alertSound>[0], priority: number) => {
      s.alertSound(type, priority);
      return c.tones.splice(0).map((f) => f.value);
    };
    const sos = tones('SOS', 1);
    for (const type of ['WATCH_OFF', 'INACTIVITY', 'COVERAGE_GAP'] as const) expect(tones(type, 1)).toEqual(sos);
    expect(tones('FALL', 1)).not.toEqual(sos);
    expect(tones('INACTIVITY', 2)).not.toEqual(sos);
  });
  it('Web Audio yoksa çökmez: durum "none", çalma ve açma false', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const s = await import('./sound');
    expect(s.soundState()).toBe('none');
    expect(s.alertSound('FALL', 1)).toBe(false);
    expect(await s.unlockSound()).toBe(false);
  });
});

describe('vardiya başı hoparlör testi', () => {
  it('oturum boyunca bir kez, operatöre ve oturuma özel; çıkışta silinir', async () => {
    const s = await import('./sound');
    const op = { sub: 'op1', session: 's1' };
    expect(s.soundConfirmed(op)).toBe(false);
    s.confirmSound(op);
    expect(s.soundConfirmed(op)).toBe(true);
    expect(s.soundConfirmed({ ...op, sub: 'op2' })).toBe(false);
    expect(s.soundConfirmed({ ...op, session: 's2' })).toBe(false); // yeni giriş, yeni vardiya
    s.clearSoundCheck();
    expect(s.soundConfirmed(op)).toBe(false);
  });
  it('aynı oturumun ikinci sekmesinde sorulmaz; açık sekme de haber alır', async () => {
    const s = await import('./sound');
    const op = { sub: 'op1', session: 's1' };
    const first = tab();
    const second = tab(first.localStorage);
    vi.stubGlobal('window', second);
    const heard = vi.fn();
    const off = s.onSoundConfirmed(op, heard);
    second.emit('yanimda.sound-check');
    expect(heard).not.toHaveBeenCalled();
    vi.stubGlobal('window', first);
    s.confirmSound(op);
    vi.stubGlobal('window', second);
    expect(s.soundConfirmed(op)).toBe(true);
    second.emit('baska-anahtar');
    expect(heard).not.toHaveBeenCalled();
    second.emit('yanimda.sound-check');
    expect(heard).toHaveBeenCalledTimes(1);
    off();
    second.emit('yanimda.sound-check');
    expect(heard).toHaveBeenCalledTimes(1);
  });
  it('oturum kimliği yoksa onay yalnız o sekmede geçerli', async () => {
    const s = await import('./sound');
    s.confirmSound({ sub: 'op1' });
    expect(s.soundConfirmed({ sub: 'op1' })).toBe(true);
    vi.stubGlobal('window', tab());
    expect(s.soundConfirmed({ sub: 'op1' })).toBe(false);
  });
});

describe('testsiz Müsait kalan operatör', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('30 sn sonra molaya alınır; test yapılırsa (durdurulursa) alınmaz', async () => {
    const { guardUnheard } = await import('./sound');
    const takeBreak = vi.fn(async () => undefined);
    const stop = guardUnheard({ visible: () => true, takeBreak });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(takeBreak).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(takeBreak).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(takeBreak).toHaveBeenCalledTimes(1);
  });
  it("son müsait operatörde (409) Müsait kalır, 30 sn'de bir yeniden denenir", async () => {
    const { guardUnheard } = await import('./sound');
    const takeBreak = vi.fn(async () => Promise.reject(new Error('409')));
    const stop = guardUnheard({ visible: () => true, takeBreak });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(takeBreak).toHaveBeenCalledTimes(3);
    stop();
  });
  it('görünmeyen sekme hesabı molaya düşürmez; süre yalnız görünürken işler', async () => {
    const { guardUnheard } = await import('./sound');
    let visible = false;
    const takeBreak = vi.fn(async () => undefined);
    const stop = guardUnheard({ visible: () => visible, takeBreak });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(takeBreak).not.toHaveBeenCalled();
    visible = true;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(takeBreak).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(takeBreak).toHaveBeenCalledTimes(1);
    stop();
  });
});

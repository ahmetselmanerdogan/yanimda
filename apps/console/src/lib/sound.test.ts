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

const store = new Map<string, string>();
beforeEach(() => {
  vi.resetModules();
  FakeCtx.made = [];
  store.clear();
  vi.stubGlobal('AudioContext', FakeCtx);
  vi.stubGlobal('window', {
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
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
  it('Web Audio yoksa çökmez: durum "none", çalma ve açma false', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const s = await import('./sound');
    expect(s.soundState()).toBe('none');
    expect(s.alertSound('FALL', 1)).toBe(false);
    expect(await s.unlockSound()).toBe(false);
  });
  it('hoparlör testi oturum boyunca bir kez, operatöre özel; çıkışta silinir', async () => {
    const s = await import('./sound');
    expect(s.soundConfirmed('op1')).toBe(false);
    s.confirmSound('op1');
    expect(s.soundConfirmed('op1')).toBe(true);
    expect(s.soundConfirmed('op2')).toBe(false);
    s.clearSoundCheck();
    expect(s.soundConfirmed('op1')).toBe(false);
  });
});

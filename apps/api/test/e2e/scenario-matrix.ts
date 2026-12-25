import type { Stack } from './infra';

/**
 * T-100 rastgele senaryo matrisi. Her tohum (seed) bir kişinin birkaç saniyelik "hayatını" üretir: hangi cihazdan,
 * hangi sırayla, ne kadar gecikmeyle, kaç kez hangi sinyal gelir; operatör hangi cevabı alır, olayı bırakır mı…
 * Beklenti tek tek yazılmaz: programdan bağımsız, her durumda doğru olması gereken GÜVENLİK KURALLARI denetlenir
 * (`violations`). Bir ihlal çıktığında tohum ve program yazılır; aynı tohum aynı programı üretir.
 */

// ---- Üretilebilir rastgelelik (mulberry32) ----
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    chance: (p: number) => next() < p,
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
  };
}
type Rng = ReturnType<typeof rng>;

const uuid = (seed: number, n: number) =>
  `${(0xa0000000 + n).toString(16)}-0000-4000-8000-${seed.toString(16).padStart(12, '0')}`;

export type DeviceName = 'watch' | 'watch2' | 'phone';
export interface Step {
  /** Bir önceki adımdan sonra beklenen süre (ms). */
  wait: number;
  kind: string;
  device: DeviceName;
  key: string;
  /** Aynı sinyal aynı anda kaç kez gönderilir (yeniden deneme / çift teslim). */
  copies: number;
  /** Olay anı kaç ms önce (tamponlanmış, geç gelen sinyal). */
  lateMs: number;
  value?: number;
  charging?: boolean;
  payload?: Record<string, unknown>;
}
export type Operator = 'none' | 'quick' | 'chain' | 'abandon' | 'race';
export interface Program {
  seed: number;
  person: string;
  devices: Record<DeviceName, string>;
  theme: string;
  operator: Operator;
  steps: Step[];
}

const THEMES = [
  'sos',
  'fall-answered',
  'fall-silent',
  'fall-stale-cancel',
  'two-devices',
  'inactivity',
  'test-then-alarm',
  'callback-then-alarm',
  'watch-off',
  'clock-skew',
  'storm',
] as const;

const WATCH_ONLY = new Set(['FALL', 'INACTIVITY', 'OFF_BODY', 'ON_BODY', 'CHARGE_START', 'CHARGE_END', 'TEST']);

export function program(seed: number): Program {
  const r = rng(seed * 7919 + 17);
  const theme = THEMES[seed % THEMES.length];
  const steps: Step[] = [];
  const add = (kind: string, device: DeviceName, wait: number, extra: Partial<Step> = {}) => {
    const s: Step = {
      wait,
      kind,
      device,
      key: `m${seed}:${steps.length}:${kind}:${device}`,
      copies: r.chance(0.2) ? r.int(2, 4) : 1,
      lateMs: r.chance(0.15) ? r.int(500, 120_000) : 0,
      ...extra,
    };
    // Telefonun düşme, takılma ve şarj sinyali yok (cihaz profili reddeder): bunlar saatten gider.
    if (s.device === 'phone' && WATCH_ONLY.has(s.kind)) s.device = 'watch';
    steps.push(s);
    return s;
  };
  const worn: DeviceName = r.pick(['watch', 'watch', 'watch2']);
  if (r.chance(0.6)) add('HEARTBEAT', worn, 0, { lateMs: 0 });
  const noise = () => {
    if (r.chance(0.35))
      add(r.pick(['HEARTBEAT', 'HEART_RATE', 'STEPS', 'LOCATION', 'BATTERY']), worn, r.int(0, 400), {
        value: r.int(5, 99),
      });
  };
  const phoneOk = (wait: number) =>
    add(r.pick(['OK', 'CANCEL']), 'phone', wait, { lateMs: 0, payload: { screen: 'IM_OK' } });

  switch (theme) {
    case 'sos':
      add('SOS', r.pick(['watch', 'watch2', 'phone']), r.int(0, 300));
      noise();
      if (r.chance(0.5)) add(r.pick(['CANCEL', 'OK']), worn, r.int(0, 1500));
      if (r.chance(0.4)) add('SOS', r.pick(['watch', 'phone']), r.int(0, 3000));
      if (r.chance(0.3)) add('FALL', 'watch', r.int(0, 3000));
      break;
    case 'fall-answered': {
      const f = add('FALL', worn, r.int(0, 300), { lateMs: 0 });
      noise();
      if (r.chance(0.5))
        add(r.pick(['CANCEL', 'OK']), worn, r.int(300, 3500), { lateMs: 0, payload: { sourceSignalId: f.key } });
      else phoneOk(r.int(300, 3500));
      if (r.chance(0.5)) add('FALL', worn, r.int(300, 2000), { payload: { unconfirmed: true, sourceSignalId: f.key } });
      if (r.chance(0.3)) add('SOS', r.pick(['watch', 'phone']), r.int(0, 2500));
      break;
    }
    case 'fall-silent': {
      const f = add('FALL', worn, r.int(0, 300));
      noise();
      noise();
      if (r.chance(0.4)) add('FALL', worn, 6000, { payload: { unconfirmed: true, sourceSignalId: f.key } });
      if (r.chance(0.3)) add(r.pick(['CANCEL', 'OK']), worn, r.int(6500, 9000), { payload: { sourceSignalId: f.key } });
      break;
    }
    case 'fall-stale-cancel': {
      // Tamponda kalmış eski bir düşmenin iptali, yeni düşmenin sorusu açıkken ulaşır.
      add('FALL', worn, r.int(0, 300), { lateMs: 0 });
      add(r.pick(['CANCEL', 'OK']), worn, r.int(500, 3000), {
        lateMs: r.int(60_000, 3_600_000),
        payload: { sourceSignalId: `eski-${seed}:FALL` },
      });
      break;
    }
    case 'two-devices': {
      const f = add('FALL', 'watch', r.int(0, 300), { lateMs: 0 });
      add('FALL', 'watch2', r.int(0, 2500), { lateMs: 0 });
      if (r.chance(0.4))
        add('CANCEL', r.pick(['watch', 'watch2']), r.int(200, 1500), { lateMs: 0, payload: { sourceSignalId: f.key } });
      else if (r.chance(0.3)) phoneOk(r.int(200, 1500));
      break;
    }
    case 'inactivity':
      add('INACTIVITY', worn, r.int(0, 300), { value: r.int(30, 90) });
      if (r.chance(0.4)) add('OK', worn, r.int(300, 6000), { lateMs: 0 });
      if (r.chance(0.5)) add(r.pick(['FALL', 'SOS']), worn, r.int(0, 5000));
      break;
    case 'test-then-alarm':
      add('TEST', worn, r.int(0, 300));
      noise();
      if (r.chance(0.7)) add(r.pick(['SOS', 'FALL', 'INACTIVITY']), worn, r.int(0, 3500), { value: 60 });
      break;
    case 'callback-then-alarm':
      add('CALLBACK_REQUEST', r.pick(['watch', 'phone']), r.int(0, 300));
      if (r.chance(0.7)) add(r.pick(['SOS', 'FALL']), worn, r.int(0, 3500));
      if (r.chance(0.3)) add('CANCEL', worn, r.int(0, 2000));
      break;
    case 'watch-off':
      add('OFF_BODY', worn, r.int(0, 300), { lateMs: 0 });
      if (r.chance(0.4)) add(r.pick(['ON_BODY', 'CHARGE_START']), worn, r.int(200, 2000), { lateMs: 0 });
      if (r.chance(0.5)) add(r.pick(['SOS', 'FALL']), r.pick(['watch', 'phone']), r.int(0, 2500));
      if (r.chance(0.3)) add('FALL', worn, r.int(0, 800), { charging: true });
      break;
    case 'clock-skew':
      // Cihazın saati ileri: önce gelecekten bir sinyal, sonra saat düzelir ve gerçek durum gelir.
      add('HEARTBEAT', worn, 0, { lateMs: -r.int(600_000, 3 * 86_400_000), copies: 1 });
      add('OFF_BODY', worn, r.int(200, 800), { lateMs: 0, copies: 1 });
      if (r.chance(0.6))
        add(r.pick(['SOS', 'FALL']), worn, r.int(0, 1500), { lateMs: r.chance(0.5) ? -r.int(60_000, 86_400_000) : 0 });
      break;
    case 'storm': {
      const n = r.int(5, 12);
      for (let i = 0; i < n; i++)
        add(
          r.pick([
            'SOS',
            'FALL',
            'FALL',
            'INACTIVITY',
            'CANCEL',
            'OK',
            'TEST',
            'CALLBACK_REQUEST',
            'OFF_BODY',
            'ON_BODY',
            'CHARGE_START',
            'CHARGE_END',
            'HEARTBEAT',
          ]),
          r.pick(['watch', 'watch2', 'phone']),
          r.int(0, 900),
          { value: 45 },
        );
      break;
    }
  }
  return {
    seed,
    person: uuid(seed, 0),
    devices: { watch: uuid(seed, 1), watch2: uuid(seed, 2), phone: uuid(seed, 3) },
    theme,
    operator: r.pick(['none', 'quick', 'chain', 'chain', 'abandon', 'race']),
    steps,
  };
}

// ---- Koşturma ----
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Sent {
  step: Step;
  sentAt: number;
  status: number[];
}
export interface HttpFault {
  path: string;
  status: number;
}

export async function setup(st: Stack, ps: Program[]) {
  for (const p of ps)
    await st.query(`INSERT INTO profile.protected_person (id, display_name) VALUES ('${p.person}', 'Matris')`);
  for (const p of ps)
    await st.query(
      `INSERT INTO device.device (id, protected_person_id, kind) VALUES
       ('${p.devices.watch}', '${p.person}', 'WEAROS_WATCH'), ('${p.devices.watch2}', '${p.person}', 'WEAROS_WATCH'),
       ('${p.devices.phone}', '${p.person}', 'ANDROID_PHONE')`,
    );
  // Gündüz / gece farkı sonucu değiştirmesin: gece penceresi boş.
  for (const p of ps)
    await st.query(
      `INSERT INTO event.threshold (protected_person_id, sleep_start, sleep_end) VALUES ('${p.person}', '00:00', '00:00')`,
    );
}

/** Yeniden denenen gönderim sayısı ve nedeni (0 = bağlantı yok): kesintinin gerçekten yaşandığının kanıtı. */
export const retries: Record<string, number> = {};

async function post(st: Stack, s: Step, p: Program): Promise<number> {
  const body = [
    {
      schemaVersion: 1,
      idempotencyKey: s.key,
      deviceId: p.devices[s.device],
      protectedPersonId: p.person,
      kind: s.kind,
      occurredAt: new Date(Date.now() - s.lateMs).toISOString(),
      ...(s.value !== undefined ? { value: s.value } : {}),
      ...(s.payload ? { payload: s.payload } : {}),
      ...(s.device === 'phone' ? {} : { device: { batteryPct: 60, ...(s.charging ? { charging: true } : {}) } }),
    },
  ];
  // Gerçek cihaz gibi: 5xx ve ağ hatasında aynı anahtarla yeniden dener.
  for (let i = 0; ; i++) {
    const status = await fetch(`${st.api.base}/signals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(
      (r) => r.status,
      () => 0,
    );
    if ((status !== 0 && status < 500) || i >= 40) return status;
    retries[status] = (retries[status] ?? 0) + 1;
    await sleep(250);
  }
}

export async function play(st: Stack, p: Program): Promise<Sent[]> {
  const out: Sent[] = [];
  for (const step of p.steps) {
    await sleep(step.wait);
    const sentAt = Date.now();
    out.push({ step, sentAt, status: await Promise.all(Array.from({ length: step.copies }, () => post(st, step, p))) });
  }
  return out;
}

interface ChainStep {
  n: number;
  kind: string;
  result?: string | null;
}

/** Operatör robotu: kuyruğu izler, kişinin programındaki davranışa göre olayı yürütür. `faults`: 5xx cevaplar. */
export function operators(st: Stack, ps: Program[], faults: HttpFault[]) {
  const byPerson = new Map(ps.map((p) => [p.person, p]));
  const busy = new Set<string>();
  let stop = false;
  const call = async (op: string, path: string, body?: unknown) => {
    const res = await fetch(`${st.api.base}${path}`, {
      method: body === undefined && !/claim|call$|script-read|heartbeat/.test(path) ? 'GET' : 'POST',
      headers: st.op(op),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => null);
    if (!res) return { status: 0, body: null };
    if (res.status >= 500) faults.push({ path: path.replace(/[0-9a-f-]{36}/, ':id'), status: res.status });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const handle = async (id: string, p: Program) => {
    const r = rng(p.seed * 31 + id.charCodeAt(id.length - 1));
    const op = `op-${p.seed}`;
    await sleep(r.int(0, 1200));
    if (p.operator === 'race') {
      const c = await Promise.all([call(op, `/events/${id}/claim`), call(`${op}-b`, `/events/${id}/claim`)]);
      const ok = c.filter((x) => x.status === 200).length;
      if (ok > 1) faults.push({ path: 'iki operatör aynı olayı üstlendi', status: 200 });
      if (c[0].status !== 200) return; // diğeri aldı ve bıraktı: kilit dolunca kuyruğa döner
    } else if ((await call(op, `/events/${id}/claim`)).status !== 200) return;
    if (p.operator === 'abandon' && r.chance(0.6)) return; // tarayıcı kapandı: kilit dolar
    const close = (outcome: string, extra = {}) =>
      call(op, `/events/${id}/close`, { outcome, note: 'matris', ...extra });
    if (p.operator === 'quick') {
      const o = r.pick(['OK', 'EMERGENCY', 'FALSE_ALARM', 'UNREACHABLE']);
      await close(o, o === 'EMERGENCY' || o === 'UNREACHABLE' ? { notified112: r.chance(0.5) } : {});
      return;
    }
    for (let i = 0; i < 25; i++) {
      const v = await call(op, `/events/${id}`);
      const steps = ((v.body as { chain?: { steps?: ChainStep[] } } | null)?.chain?.steps ?? []) as ChainStep[];
      const state = (v.body as { event?: { state?: string } } | null)?.event?.state;
      if (state === 'CLOSED') return;
      const next = steps.find((s) => !s.result);
      if (!next || state === 'CONFIRMED_OK' || state === 'DISPATCH' || r.chance(0.04)) {
        await close(
          state === 'CONFIRMED_EMERGENCY' || state === 'DISPATCH' ? 'EMERGENCY' : r.pick(['OK', 'UNREACHABLE']),
        );
        return;
      }
      if (r.chance(0.05)) {
        await call(op, `/events/${id}/escalate-112`, { reason: 'matris' });
        continue;
      }
      const result = r.pick(['NO_ANSWER', 'NO_ANSWER', 'BUSY', 'WRONG_NUMBER', 'SKIPPED', 'REACHED']);
      await call(op, `/events/${id}/chain/steps/${next.n}/result`, {
        result,
        ...(result === 'REACHED'
          ? { assessment: next.kind === 'CALL_112' ? 'EMERGENCY' : r.pick(['OK', 'EMERGENCY']) }
          : {}),
        ...(result === 'SKIPPED' ? { reason: 'matris' } : {}),
      });
      await sleep(r.int(0, 150));
    }
    await close('UNREACHABLE');
  };

  const loop = (async () => {
    while (!stop) {
      const q = await call('op-izleyen', '/queue?limit=200');
      for (const it of ((q.body as { items?: { eventId: string }[] } | null)?.items ?? []) as { eventId: string }[]) {
        if (busy.has(it.eventId)) continue;
        busy.add(it.eventId);
        void (async () => {
          const ev = (await call('op-izleyen', `/events/${it.eventId}`)).body as {
            event?: { protectedPersonId: string };
          } | null;
          const p = ev?.event && byPerson.get(ev.event.protectedPersonId);
          if (p && p.operator !== 'none') await handle(it.eventId, p);
          else if (p) return; // operatörsüz: kuyrukta beklemeli (bir daha bakılmaz)
          setTimeout(() => busy.delete(it.eventId), 400);
        })();
      }
      await sleep(300);
    }
  })();
  return {
    stop: async () => {
      stop = true;
      await loop;
    },
  };
}

// ---- Güvenlik kuralları ----
export interface EventRow {
  id: string;
  person: string;
  type: string;
  priority: number;
  state: string;
  is_test: boolean;
  keys: string[];
  outcome: string | null;
  close_reason: string | null;
  prompt_until: string | null;
  created_at: string;
}
export interface TransitionRow {
  event_id: string;
  from_state: string | null;
  to_state: string;
  actor_kind: string;
  at: string;
}
export interface Snapshot {
  events: EventRow[];
  transitions: TransitionRow[];
  signals: { key: string; n: number; received: string }[];
  ignored: { action: string; key: string; reason: string }[];
  devices: { id: string; person: string; seen: string | null; worn: boolean | null }[];
}

export async function snapshot(st: Stack): Promise<Snapshot> {
  return {
    events: await st.query<EventRow>(
      `SELECT id::text, protected_person_id person, type, priority, state, is_test, source_signal_ids keys,
              confirmed_outcome outcome, close_reason, device_prompt_until::text prompt_until, created_at::text
       FROM event.event ORDER BY created_at`,
    ),
    transitions: await st.query<TransitionRow>(
      'SELECT event_id::text, from_state, to_state, actor_kind, at::text FROM event.transition ORDER BY seq',
    ),
    signals: await st.query(
      'SELECT idempotency_key key, count(*)::int n, min(received_at)::text received FROM signal.signal GROUP BY 1',
    ),
    ignored: await st.query(
      `SELECT action, coalesce(data ->> 'idempotencyKey', entity_id) key, data ->> 'reason' reason FROM audit.log
       WHERE action IN ('signal.ignored', 'event.answer_ignored')`,
    ),
    devices: await st.query(
      `SELECT id::text, protected_person_id::text person, last_seen_at::text seen, on_wrist worn FROM device.device`,
    ),
  };
}

const ALARMS = new Set(['SOS', 'FALL', 'INACTIVITY']);
const HUMAN = new Set(['OPERATOR_QUEUE', 'OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY', 'DISPATCH']);

export function violations(
  p: Program,
  sent: Sent[],
  snap: Snapshot,
  legal: Record<string, string[]>,
  now = Date.now(),
): string[] {
  const out: string[] = [];
  const evs = snap.events.filter((e) => e.person === p.person);
  const trOf = (id: string) => snap.transitions.filter((t) => t.event_id === id);
  const received = new Map(snap.signals.map((s) => [s.key, Date.parse(s.received)]));

  // K1 kayıp ve çift yok: kabul edilen her sinyal bir kez yazılı.
  for (const s of sent) {
    const n = snap.signals.find((x) => x.key === s.step.key)?.n ?? 0;
    if (s.status.some((x) => x === 202) && n !== 1) out.push(`K1 ${s.step.key}: ${n} kayıt`);
    if (s.status.some((x) => x !== 202)) out.push(`K1b ${s.step.key}: HTTP ${s.status.join(',')}`);
  }
  // K2 kişi başına en çok bir açık olay.
  if (evs.filter((e) => e.state !== 'CLOSED').length > 1) out.push('K2 birden çok açık olay');
  // K3 geçişler zincir halinde ve durum makinesine uygun.
  for (const e of evs) {
    const tr = trOf(e.id);
    let prev: string | null = null;
    for (const t of tr) {
      if (prev !== null && !legal[prev]?.includes(t.to_state)) out.push(`K3 ${e.id}: ${prev} → ${t.to_state}`);
      prev = t.to_state;
    }
    if (prev !== e.state) out.push(`K3 ${e.id}: son geçiş ${prev}, durum ${e.state}`);
    if (e.state === 'CLOSED' && !e.outcome) out.push(`K3 ${e.id}: sonuçsuz kapanış`);
    // K4 hiçbir olay süresi geçmiş soruda takılı kalmaz (tarama payı dahil).
    if (e.state === 'DEVICE_PROMPT' && e.prompt_until && Date.parse(e.prompt_until) + 8_000 < now)
      out.push(`K4 ${e.id}: süresi geçmiş soruda bekliyor`);
  }

  // K10 cihaz saati ileri diye cihaz gelecekte "görülmüş" sayılmaz ve sonraki gerçek durum yok sayılmaz.
  for (const d of snap.devices.filter((x) => x.person === p.person)) {
    if (d.seen && Date.parse(d.seen) > now + 60_000) out.push(`K10 ${d.id.slice(0, 8)}: son görülme gelecekte`);
    if (p.theme === 'clock-skew' && d.seen && d.worn !== false) out.push('K10 saat çıkarıldı bilgisi yok sayıldı');
  }

  for (const s of sent.filter((x) => ALARMS.has(x.step.kind))) {
    const { key, kind, charging } = s.step;
    const ign = snap.ignored.find((i) => i.key === key);
    const owners = evs.filter((e) => e.keys.includes(key));
    if (kind === 'FALL' && charging) {
      if (owners.length || ign?.reason !== 'CHARGING_FALL') out.push(`K5 ${key}: şarjdaki düşme olay açtı / kayıtsız`);
      continue;
    }
    // K6 her alarm tam bir olayda; değilse nedeni denetimde.
    if (owners.length !== 1) {
      if (!(kind === 'FALL' && ign?.reason === 'ALREADY_CANCELLED')) out.push(`K6 ${key}: ${owners.length} olayda`);
      continue;
    }
    const e = owners[0];
    const tr = trOf(e.id);
    const at = received.get(key) ?? s.sentAt;
    if (e.is_test) out.push(`K7 ${key}: gerçek alarm test olayında kaldı`);
    if (!ALARMS.has(e.type)) out.push(`K7 ${key}: alarm ${e.type} olayında kaldı`);
    if ((kind === 'SOS' || kind === 'FALL') && e.priority !== 1) out.push(`K7 ${key}: öncelik P${e.priority}`);
    const human = tr.some((t) => HUMAN.has(t.to_state) && t.actor_kind !== 'USER');
    const closed = tr.find((t) => t.to_state === 'CLOSED');
    const userCancel = tr.find((t) => t.to_state === 'CANCELLED_BY_USER');
    // K8 SOS yalnız insan tarafından sonuçlandırılır: cihazdan iptal edilemez, sistem kapatamaz.
    if (kind === 'SOS') {
      if (!human) out.push(`K8 ${key}: SOS operatör kuyruğuna girmedi`);
      if (userCancel && Date.parse(userCancel.at) >= at) out.push(`K8 ${key}: SOS cihazdan iptal edildi`);
    }
    if (closed && closed.actor_kind === 'SYSTEM' && !userCancel) {
      const next = evs.find((x) => Date.parse(x.created_at) >= Date.parse(closed.at) - 50 && x.id !== e.id);
      if (!next) out.push(`K8 ${key}: alarm olayını sistem kapattı (${e.close_reason})`);
    }
    // K9 düşme / hareketsizlik ya geçerli bir "iyiyim" ile kapanır ya insana gider.
    if (userCancel) {
      const answers = sent.filter((x) => ['CANCEL', 'OK'].includes(x.step.kind) && x.sentAt >= at - 1000);
      const valid = answers.some((x) => {
        const src = x.step.payload?.sourceSignalId as string | undefined;
        return !src || e.keys.includes(src);
      });
      if (!valid) out.push(`K9 ${key}: başka düşmenin iptali bu olayı kapattı`);
    } else if (!human && e.state !== 'DEVICE_PROMPT') out.push(`K9 ${key}: insana gitmeden ${e.state}`);
  }
  return out;
}

/** Hangi geçişler, türler, sonuçlar denendi (rapor). */
export function coverage(snap: Snapshot) {
  const count = (xs: string[]) =>
    Object.fromEntries([...new Set(xs)].sort().map((x) => [x, xs.filter((y) => y === x).length]));
  const last = new Map<string, string>();
  const edges = snap.transitions.map((t) => {
    const e = `${last.get(t.event_id) ?? '∅'}→${t.to_state}`;
    last.set(t.event_id, t.to_state);
    return e;
  });
  return {
    olay: count(snap.events.map((e) => e.type)),
    durum: count(snap.events.map((e) => e.state)),
    sonuc: count(snap.events.map((e) => e.outcome ?? '-')),
    gecis: count(edges),
    yokSayilan: count(snap.ignored.map((i) => i.reason)),
  };
}
export type { Rng };

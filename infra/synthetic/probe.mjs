#!/usr/bin/env node
// T-083 / T-104 sentetik sonda (bağımlılıksız, Node 20 ESM). Bir tur:
//   1) Keycloak consumers realm well-known (kimlik sağlayıcı ayakta mı)
//   2) API erişilebilirliği (kimliksiz /v1/ready → 200)
//   3) OIDC client-credentials ile token (servis hesabı; sırlar yalnız ortamdan)
//   4) GERÇEK CİHAZ YOLU: sentetik kişinin cihaz token'ıyla POST /v1/signals (TEST) → sinyal, outbox, motor, kuyruk
//   5) GET /v1/ops/synthetic/{key} yoklaması: kuyruğa giriş süresi ölçülür; API olayı operatöre göstermeden kapatır,
//      kapandığı da doğrulanır (cleanup)
// Kişi API'nin SYNTHETIC_PERSON_IDS listesinde değilse 404 döner ve sinyal HİÇ gönderilmez: operatörün önünde
// kapanmayan test olayı birikmez.
// Çıktı: Pushgateway (Prometheus metin biçimi) ve/veya Uptime Kuma push URL'i. Başarısızlıkta çıkış kodu 1.
// Token, sır ve kişi verisi LOG'A YAZILMAZ (kişi kimliği yalnız kısaltılmış: ilk 8 karakter).
//
// Kullanım: node probe.mjs          (bir tur)
//           node probe.mjs --dry    (yalnız yapılandırma doğrulaması, ağ yok)
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function loadConfig(env = process.env) {
  const errors = [];
  const req = (k) => {
    const v = (env[k] ?? '').trim();
    if (!v) errors.push(`${k} gerekli`);
    return v;
  };
  const url = (k, v) => {
    try {
      const u = new URL(v);
      if (!/^https?:$/.test(u.protocol)) errors.push(`${k} http(s) olmalı`);
    } catch {
      if (v) errors.push(`${k} geçerli URL değil`);
    }
    return v.replace(/\/+$/, '');
  };
  const cfg = {
    apiUrl: url('SYNTHETIC_API_URL', req('SYNTHETIC_API_URL')),
    issuer: url('SYNTHETIC_OIDC_ISSUER', req('SYNTHETIC_OIDC_ISSUER')),
    clientId: req('SYNTHETIC_CLIENT_ID'),
    clientSecret: req('SYNTHETIC_CLIENT_SECRET'),
    personIds: req('SYNTHETIC_PERSON_IDS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    timeoutSec: Number(env.SYNTHETIC_TIMEOUT_SEC || 60),
    pollMs: Number(env.SYNTHETIC_POLL_MS || 500),
    intervalSec: Number(env.SYNTHETIC_INTERVAL_SEC || 300),
    env: (env.SYNTHETIC_ENV || 'staging').replace(/[^a-z0-9_-]/gi, ''),
    pushgateway: env.PUSHGATEWAY_URL ? url('PUSHGATEWAY_URL', env.PUSHGATEWAY_URL) : '',
    kumaPush: env.UPTIME_KUMA_PUSH_URL ? url('UPTIME_KUMA_PUSH_URL', env.UPTIME_KUMA_PUSH_URL) : '',
  };
  cfg.deviceId = (env.SYNTHETIC_DEVICE_ID ?? '').trim();
  cfg.deviceToken = (env.SYNTHETIC_DEVICE_TOKEN ?? '').trim();
  const warnings = [];
  if (!cfg.deviceId || !cfg.deviceToken)
    warnings.push('SYNTHETIC_DEVICE_ID / SYNTHETIC_DEVICE_TOKEN yok: sinyal yolu ölçülemez, tur başarısız sayılır');
  if (cfg.deviceId && !UUID.test(cfg.deviceId)) errors.push('SYNTHETIC_DEVICE_ID UUID olmalı');
  for (const id of cfg.personIds) if (!UUID.test(id)) errors.push('SYNTHETIC_PERSON_IDS yalnız UUID içermeli');
  if (!(cfg.timeoutSec > 0 && cfg.timeoutSec <= 600)) errors.push('SYNTHETIC_TIMEOUT_SEC 1–600 olmalı');
  if (!(cfg.intervalSec >= 60)) errors.push('SYNTHETIC_INTERVAL_SEC ≥ 60 olmalı');
  if (!(cfg.pollMs >= 100)) errors.push('SYNTHETIC_POLL_MS ≥ 100 olmalı');
  return { cfg, errors: [...new Set(errors)], warnings };
}

const short = (id) => `${id.slice(0, 8)}…`;
const log = (msg) => console.log(`${new Date().toISOString()} synthetic: ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(url, init = {}, timeoutMs = 10_000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
}

async function checkIssuer(cfg) {
  const r = await http(`${cfg.issuer}/.well-known/openid-configuration`);
  if (r.status !== 200) throw new Error(`well-known HTTP ${r.status}`);
  const body = await r.json();
  if (!body.token_endpoint) throw new Error('well-known: token_endpoint yok');
  return body.token_endpoint;
}

async function checkApi(cfg) {
  const r = await http(`${cfg.apiUrl}/v1/ready`);
  // Hazırlık ucu (kimliksiz): 200 = API ve veritabanı ayakta, yönlendirme doğru. 503 = veritabanı yok; 502 = vekil
  // arkasında kopya yok.
  if (r.status !== 200) throw new Error(`API HTTP ${r.status}`);
}

async function token(cfg, tokenEndpoint) {
  const r = await http(tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString('base64')}`,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
  });
  if (r.status !== 200) throw new Error(`token HTTP ${r.status}`);
  const body = await r.json();
  if (typeof body.access_token !== 'string') throw new Error('token yanıtı geçersiz');
  return body.access_token;
}

const deviceAuth = (cfg) => ({ authorization: `Bearer ${cfg.deviceToken}` });

/** Sinyalin sonucu. Cihaz ilk SYNTHETIC_PERSON_IDS kişisine bağlıdır (kurulum: README "Sentetik"). */
async function status(cfg, key) {
  const r = await http(`${cfg.apiUrl}/v1/ops/synthetic/${encodeURIComponent(key)}`, { headers: deviceAuth(cfg) });
  if (r.status === 404) throw new Error("kişi API'nin SYNTHETIC_PERSON_IDS listesinde değil; sinyal gönderilmez");
  if (r.status !== 200) throw new Error(`sentetik durum HTTP ${r.status}`);
  return r.json();
}

async function sendTest(cfg, key) {
  const now = new Date().toISOString();
  const body = [
    {
      schemaVersion: 1,
      idempotencyKey: key,
      deviceId: cfg.deviceId,
      protectedPersonId: cfg.personIds[0],
      kind: 'TEST',
      occurredAt: now,
    },
  ];
  const t0 = performance.now();
  const r = await http(`${cfg.apiUrl}/v1/signals`, {
    method: 'POST',
    headers: { ...deviceAuth(cfg), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.status !== 202) throw new Error(`signals HTTP ${r.status}`);
  if ((await r.json()).accepted !== 1) throw new Error('TEST sinyali kabul edilmedi');
  return t0;
}

/** `field` dolana kadar yoklar; geçen süre (sn, sinyalin gönderilişinden). */
async function until(cfg, key, field, t0, what) {
  const deadline = performance.now() + cfg.timeoutSec * 1000;
  for (;;) {
    if ((await status(cfg, key))[field]) return (performance.now() - t0) / 1000;
    if (performance.now() > deadline) throw new Error(`zaman aşımı: ${what}`);
    await sleep(cfg.pollMs);
  }
}

function metrics(cfg, m) {
  const lines = [
    '# HELP synthetic_success Son sentetik tur başarılı mı (1/0)',
    '# TYPE synthetic_success gauge',
    `synthetic_success ${m.success ? 1 : 0}`,
    '# HELP synthetic_last_run_timestamp Son turun zamanı (unix sn)',
    '# TYPE synthetic_last_run_timestamp gauge',
    `synthetic_last_run_timestamp ${Math.floor(Date.now() / 1000)}`,
    '# HELP synthetic_interval_seconds Turlar arası bekleme (SyntheticStale eşiği bundan)',
    '# TYPE synthetic_interval_seconds gauge',
    `synthetic_interval_seconds ${cfg.intervalSec}`,
    '# HELP synthetic_check_success Alt kontrol başarısı (1/0)',
    '# TYPE synthetic_check_success gauge',
    ...Object.entries(m.checks).map(([k, v]) => `synthetic_check_success{check="${k}"} ${v ? 1 : 0}`),
  ];
  if (m.seconds !== undefined)
    lines.push(
      '# HELP synthetic_signal_to_queue_seconds cihaz TEST sinyali → olay operatör kuyruğunda (sn)',
      '# TYPE synthetic_signal_to_queue_seconds gauge',
      `synthetic_signal_to_queue_seconds ${m.seconds.toFixed(3)}`,
    );
  return `${lines.join('\n')}\n`;
}

async function report(cfg, m) {
  if (cfg.pushgateway) {
    try {
      const r = await http(`${cfg.pushgateway}/metrics/job/synthetic/env/${cfg.env}`, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain; version=0.0.4' },
        body: metrics(cfg, m),
      });
      if (r.status >= 300) log(`uyarı: Pushgateway HTTP ${r.status}`);
    } catch (e) {
      log(`uyarı: Pushgateway'e yazılamadı (${e.name})`);
    }
  }
  if (cfg.kumaPush) {
    try {
      const u = new URL(cfg.kumaPush);
      u.searchParams.set('status', m.success ? 'up' : 'down');
      u.searchParams.set('msg', m.success ? 'OK' : m.error.slice(0, 80));
      if (m.seconds !== undefined) u.searchParams.set('ping', String(Math.round(m.seconds * 1000)));
      await http(u.toString());
    } catch (e) {
      log(`uyarı: Uptime Kuma'ya yazılamadı (${e.name})`);
    }
  }
}

export async function run(cfg) {
  const m = { success: false, checks: {}, seconds: undefined, error: '' };
  try {
    const tokenEndpoint = await checkIssuer(cfg);
    m.checks.oidc = true;
    await checkApi(cfg);
    m.checks.api = true;
    await token(cfg, tokenEndpoint);
    m.checks.token = true;
    if (!cfg.deviceId || !cfg.deviceToken) throw new Error('SYNTHETIC_DEVICE_ID / SYNTHETIC_DEVICE_TOKEN eksik');
    const key = `synthetic-${randomUUID()}`;
    await status(cfg, key); // kişi sentetik işaretli değilse burada durur, sinyal gitmez
    const t0 = await sendTest(cfg, key);
    m.seconds = await until(cfg, key, 'queuedAt', t0, 'TEST olayı kuyruğa düşmedi');
    m.checks.signal = true;
    await until(cfg, key, 'closedAt', t0, 'TEST olayı kapanmadı');
    m.checks.cleanup = true;
    m.success = true;
    log(`başarılı: kişi ${short(cfg.personIds[0])} kuyruğa ${m.seconds.toFixed(2)} sn'de düştü`);
  } catch (e) {
    for (const k of ['oidc', 'api', 'token', 'signal', 'cleanup']) m.checks[k] ??= false;
    // Hata iletisinde URL/token yok: yalnız kendi ürettiğimiz metin veya hata türü.
    m.error = e instanceof Error && !(e instanceof TypeError) ? e.message : `ağ hatası (${e?.name ?? 'Error'})`;
    log(`BAŞARISIZ: ${m.error}`);
  }
  await report(cfg, m);
  return m;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { cfg, errors, warnings } = loadConfig();
  if (errors.length) {
    for (const e of errors) console.error(`yapılandırma: ${e}`);
    process.exit(2);
  }
  for (const w of warnings) log(`uyarı: ${w}`);
  if (process.argv.includes('--dry')) {
    log(
      `yapılandırma geçerli: ${cfg.personIds.length} kişi, zaman aşımı ${cfg.timeoutSec} sn, pushgateway=${cfg.pushgateway ? 'var' : 'yok'}, kuma=${cfg.kumaPush ? 'var' : 'yok'}`,
    );
    process.exit(0);
  }
  const m = await run(cfg);
  process.exit(m.success ? 0 : 1);
}

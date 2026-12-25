import { expect, type Page, test } from '@playwright/test';

/**
 * T-108: gerçek konsol (eğitim modu değil), taklit API ve WebSocket ile. Eski API (yeni alan ve uçlar yok) ile her
 * ekran açılır ve eski davranışa düşer; yeni API ile bantlar, hoparlör testi, son operatör uyarısı ve amir eylemleri.
 * Oturum taklittir: imzasız token yalnız tarayıcıda okunur, hiçbir sunucuya gitmez (bütün /v1 istekleri yakalanır).
 */
const NOW = () => new Date().toISOString();
const item = (id: string, x: Record<string, unknown> = {}) => ({
  eventId: id,
  type: 'SOS',
  priority: 1,
  state: 'OPERATOR_ASSIGNED',
  createdAt: NOW(),
  escalatedAt: null,
  lockedBy: 'op-1',
  lockUntil: new Date(Date.now() + 90_000).toISOString(),
  isTest: false,
  person: { displayName: 'Deneme Kişisi', age: 80 },
  ...x,
});
const detail = (id: string, x: Record<string, unknown> = {}) => ({
  event: {
    id,
    protectedPersonId: 'p1',
    type: 'SOS',
    priority: 1,
    state: 'OPERATOR_ASSIGNED',
    createdAt: NOW(),
    operatorId: 'op-1',
    isTest: false,
    transitions: [],
  },
  chain: {
    procedureVersion: 1,
    current: 1,
    steps: [
      {
        n: 1,
        kind: 'CALL_CONTACT',
        target: 'CONTACT',
        contactIndex: 1,
        label: 'O-STEP-CONTACT',
        script: 'O-SCRIPT-CONTACT',
        timeoutSec: 25,
        required: true,
      },
    ],
  },
  ...x,
});
const operator = (subject: string, name: string) => ({
  subject,
  name,
  status: 'AVAILABLE',
  online: true,
  lastSeenAt: null,
  open: [],
  claims24h: 0,
  avgClaimSec: null,
  closed24h: 0,
});
const dashboard = (x: Record<string, unknown> = {}) => ({
  at: NOW(),
  queue: [],
  inProgress: 0,
  activeOperators: 1,
  operators: [operator('op-1', 'Deneme Operatörü'), operator('op-2', 'İkinci Operatör')],
  sla: { claimSec: 10, firstCallSec: 30 },
  slaBreaches: [],
  byType24h: {},
  queueDepth24h: [],
  last24h: { closed: 0, claim: { p50Sec: null, p95Sec: null }, firstCall: { p50Sec: null, p95Sec: null } },
  falseAlarms: { windowDays: 7, ratio: 0, byCause: {}, repeatPersons: 0 },
  overflow: { enabled: false },
  autoAssign: { enabled: false, last24h: { offered: 0, accepted: 0, missed: 0, acceptP50Sec: null } },
  inbound: { queued: 0, ringing: 0, oldestQueuedSec: null, calls: [] },
  ...x,
});

type Reply = { status?: number; body?: unknown };
type Handler = (body: unknown) => Reply;
/** Anahtar: "GET /v1/yol". Tanımsız uç eski NestJS gibi 404 "Cannot GET …" döner. */
async function open(page: Page, path: string, routes: Record<string, Handler>, items: unknown[]) {
  const calls: string[] = [];
  const claims = Buffer.from(JSON.stringify({ realm_access: { roles: ['OPERATOR', 'SUPERVISOR'] } })).toString(
    'base64',
  );
  const user = JSON.stringify({
    access_token: `x.${claims}.x`,
    token_type: 'Bearer',
    scope: 'openid profile',
    profile: { sub: 'op-1', name: 'Deneme Operatörü', iss: '', aud: '', exp: 0, iat: 0 },
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  await page.addInitScript(
    ([k, v]) => window.sessionStorage.setItem(k!, v!),
    ['oidc.user:http://localhost:8080/realms/operations:console', user],
  );
  await page.route('**/realms/**', (r) => r.abort());
  await page.routeWebSocket(/\/v1\/ws\/queue/, (ws) => {
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: 'ready', user: { sub: 'op-1', roles: [] } }));
      ws.send(JSON.stringify({ type: 'snapshot', items, total: items.length }));
    });
  });
  await page.route(/\/v1\//, async (r) => {
    const u = new URL(r.request().url());
    const key = `${r.request().method()} ${u.pathname}`;
    calls.push(key);
    const h = routes[key];
    const { status = 200, body } = h
      ? h(r.request().postDataJSON())
      : { status: 404, body: { status: 404, detail: `Cannot ${key}` } };
    await r.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(path);
  await expect(page.locator('.conn')).toHaveText('Canlı');
  return { calls, errors };
}
const passSound = async (page: Page) => {
  const dlg = page.getByRole('dialog', { name: 'Alarm sesini duydunuz mu?' });
  await expect(dlg.getByRole('button', { name: 'Evet, duydum' })).toBeDisabled();
  await dlg.getByRole('button', { name: 'Alarm sesini çal' }).click();
  await dlg.getByRole('button', { name: 'Evet, duydum' }).click();
  await expect(dlg).toHaveCount(0);
};

test.beforeEach(() => test.skip(test.info().project.name !== 'masaustu', 'bir kez yeter'));

test('eski API: konsol ve amir panosu açılır, yeni bölümler görünmez, devir ucu yoksa çıkış engellenmez', async ({
  page,
}) => {
  const { errors } = await open(
    page,
    '/',
    {
      'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE' } }),
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      'GET /v1/supervisor/dashboard': () => ({ body: dashboard() }),
      'GET /v1/supervisor/alerts': () => ({
        body: [
          {
            id: 'a1',
            code: 'O-P1-UNCLAIMED',
            eventId: 'e1',
            eventType: 'SOS',
            operatorId: null,
            at: NOW(),
            ackedAt: null,
            ackedBy: null,
          },
        ],
      }),
    },
    [item('e1')],
  );
  await passSound(page);
  await page.locator('.queue-row').click();
  await expect(page.locator('.step.current')).toContainText('1. yakını ara');
  await expect(page.locator('.banner')).toHaveCount(0);
  for (const id of ['location', 'subscription', 'timeline', 'person-flag', 'missed-calls'])
    await expect(page.getByTestId(id)).toHaveCount(0);

  await page.getByRole('button', { name: 'Amir panosu' }).click();
  await expect(page.locator('main.sup-grid > section').first()).toHaveAttribute('data-testid', 'alerts');
  await expect(page.getByTestId('oncall')).toHaveCount(0);
  await expect(page.getByTestId('overflow')).toHaveCount(0);
  await page.getByRole('button', { name: 'Olayı aç' }).click();
  await expect(page.locator('.queue-row')).toHaveClass(/active/);

  await page.getByRole('button', { name: 'Çıkış' }).click();
  const out = page.getByRole('dialog');
  await expect(out).toContainText('SOS');
  await out.getByRole('textbox').fill('vardiya bitti');
  await out.getByRole('button', { name: 'Kuyruğa bırak ve çık' }).click();
  await expect(page.getByRole('button', { name: 'Giriş yap' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('yeni API: bantlar, kart, son müsait operatör molaya çıkamaz, devir, atama', async ({ page }) => {
  let handed: unknown;
  let assigned: unknown;
  const { errors } = await open(
    page,
    '/konsol?event=e2',
    {
      'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE' } }),
      'PUT /v1/operators/me/status': () => ({
        status: 409,
        body: { status: 409, code: 'O-ERR-LAST-OPERATOR', detail: 'Sizden başka müsait operatör yok.' },
      }),
      'GET /v1/ops/status': () => ({
        body: { operatorsAvailable: 0, waitingP1: 2, cpaas: 'down', auth: 'grace' },
      }),
      'GET /v1/telephony/inbound/missed': () => ({ body: { items: [{ id: 'm1', at: NOW(), waitedSec: 40 }] } }),
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      'GET /v1/events/e2': () => ({
        body: detail('e2', {
          location: { state: 'AWAY', distanceM: 1200, accuracyM: 20, ageMin: 3, lat: 41.01234, lon: 29.05678 },
          personFlags: { noAddress: true, noContacts: false, outOfProvince: false, city: null, directNumber: null },
          subscription: { status: 'ACTIVE', protectionActive: true },
          timeline: [{ at: NOW(), from: null, to: 'CREATED', actor: 'SYSTEM', note: null }],
        }),
      }),
      'POST /v1/events/e2/handover': (b) => {
        handed = b;
        return { status: 204 };
      },
      'POST /v1/supervisor/events/e2/assign': (b) => {
        assigned = b;
        return { status: 204 };
      },
      'GET /v1/supervisor/dashboard': () => ({ body: dashboard({ oncall: { phones: 0 } }) }),
      'GET /v1/supervisor/alerts': () => ({
        body: [
          { id: 'a1', code: 'O-HENUZ-YOK', eventId: null, eventType: 'SYSTEM', at: NOW(), persistent: true },
          { id: 'a2', code: 'O-P1-UNCLAIMED', eventId: 'e2', eventType: 'SOS', at: NOW() },
        ],
      }),
    },
    [item('e1'), item('e2')],
  );
  await passSound(page);
  // Bildirimden gelen olay seçili, adres temiz.
  await expect(page.locator('.queue-row[data-event-id="e2"]')).toHaveClass(/active/);
  await expect(page).toHaveURL(/\/konsol$/);
  for (const text of [
    'Müsait operatör yok.',
    'Telefon sistemi çalışmıyor. Masa hattından arayın.',
    'Kimlik sunucusu yok. Oturum 15 dakika korunuyor.',
    'Bekleyen acil olay: 2',
  ])
    await expect(page.locator('.banners')).toContainText(text);
  await expect(page.locator('.card')).toContainText('ADRES YOK');
  await expect(page.getByTestId('location')).toContainText('Evden 1,2 km uzakta');
  expect(await page.content()).not.toContain('41.01234');

  await page.getByRole('group', { name: 'Durumum' }).getByRole('button', { name: 'Molada' }).click();
  const brk = page.getByRole('dialog', { name: 'Mola nedeni' });
  await brk.getByRole('radio').first().check();
  await brk.getByRole('button', { name: 'Molaya çık' }).click();
  await expect(page.locator('.center > .error')).toHaveText('Sizden başka müsait operatör yok.');

  await page.getByRole('button', { name: /^Devret/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı devret' });
  await dlg.getByRole('combobox').selectOption({ label: 'İkinci Operatör' });
  await dlg.getByRole('textbox').fill('kızı yolda');
  await dlg.getByRole('button', { name: 'Devret' }).click();
  await expect(dlg).toHaveCount(0);
  expect(handed).toEqual({ toOperatorId: 'op-2', note: 'kızı yolda' });

  await page.getByRole('button', { name: 'Amir panosu' }).click();
  await expect(page.getByTestId('oncall')).toBeVisible();
  const alerts = page.getByTestId('alerts');
  await expect(alerts.getByRole('listitem').first()).toContainText('Uyarı: O-HENUZ-YOK');
  await expect(alerts.getByRole('button', { name: 'Gördüm' })).toHaveCount(1);
  await alerts.getByRole('combobox').selectOption({ label: 'İkinci Operatör' });
  await alerts.getByRole('button', { name: 'Operatöre ata' }).click();
  await expect.poll(() => assigned).toEqual({ operatorId: 'op-2' });
  expect(errors).toEqual([]);
});

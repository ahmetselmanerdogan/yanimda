import { expect, type Page } from '@playwright/test';

/** Taklit API, WebSocket ve oturum: gerçek konsol açılır, hiçbir istek sunucuya gitmez. */
export const NOW = () => new Date().toISOString();
export const item = (id: string, x: Record<string, unknown> = {}) => ({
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
export const detail = (id: string, x: Record<string, unknown> = {}) => ({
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
export const dashboard = (x: Record<string, unknown> = {}) => ({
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

/** `hold`: yanıt istek anındaki gövdeyle, söz çözülünce gider (yavaş ağ). */
export type Reply = { status?: number; body?: unknown; hold?: Promise<void> };
export type Handler = (body: unknown) => Reply;
/** Anahtar: "GET /v1/yol". Tanımsız uç eski NestJS gibi 404 "Cannot GET …" döner. */
export async function open(page: Page, path: string, routes: Record<string, Handler>, items: unknown[]) {
  const calls: string[] = [];
  // Amir panosu açıkken konsolun bağlantısı da sürer (T-113): yayın bütün bağlantılara gider.
  const sockets = new Set<(m: unknown) => void>();
  const claims = btoa(JSON.stringify({ realm_access: { roles: ['OPERATOR', 'SUPERVISOR'] } }));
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
    const send = (m: unknown) => ws.send(JSON.stringify(m));
    ws.onClose(() => void sockets.delete(send));
    ws.onMessage(() => {
      sockets.add(send);
      ws.send(JSON.stringify({ type: 'ready', user: { sub: 'op-1', roles: [] } }));
      ws.send(JSON.stringify({ type: 'snapshot', items, total: items.length }));
    });
  });
  await page.route(/\/v1\//, async (r) => {
    const u = new URL(r.request().url());
    const key = `${r.request().method()} ${u.pathname}`;
    calls.push(key);
    const h = routes[key];
    const {
      status = 200,
      body,
      hold,
    }: Reply = h ? h(r.request().postDataJSON()) : { status: 404, body: { status: 404, detail: `Cannot ${key}` } };
    await hold;
    await r.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(path);
  if (!path.startsWith('/yonetim')) await expect(page.locator('.conn')).toHaveText('Canlı');
  /** Olay eklendi ya da değişti (WS); yeniden bağlanınca gönderilen liste de günceldir. */
  const push = (x: { eventId: string } & Record<string, unknown>, alarm?: string) => {
    const i = items.findIndex((y) => (y as { eventId?: string }).eventId === x.eventId);
    items.splice(i < 0 ? items.length : i, 1, x);
    for (const send of sockets) send({ type: 'upsert', item: x, ...(alarm ? { alarm } : {}) });
  };
  return { calls, errors, push, connections: () => sockets.size };
}
export const passSound = async (page: Page) => {
  const dlg = page.getByRole('dialog', { name: 'Alarm sesini duydunuz mu?' });
  await expect(dlg.getByRole('button', { name: 'Evet, duydum' })).toBeDisabled();
  await dlg.getByRole('button', { name: 'Alarm sesini çal' }).click();
  await dlg.getByRole('button', { name: 'Evet, duydum' }).click();
  await expect(dlg).toHaveCount(0);
};

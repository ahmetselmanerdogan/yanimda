import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { dashboard, detail, type Handler, item, open, passSound } from './mock';

/**
 * T-113: amir panosu ya da yönetim açılınca konsol arkada bağlı kalır. Kilit yenilenir, telefon kapanmaz, alarm çalar,
 * teklif konsolu kendiliğinden öne getirir.
 */
const ROUTES: Record<string, Handler> = {
  'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE' } }),
  'GET /v1/supervisor/dashboard': () => ({ body: dashboard() }),
  'GET /v1/events/e1': () => ({ body: detail('e1') }),
  'GET /v1/events/e2': () => {
    const d = detail('e2');
    return { body: { ...d, event: { ...d.event, type: 'FALL', state: 'CONFIRMED_EMERGENCY' } } };
  },
};
test.beforeEach(() => test.skip(test.info().project.name !== 'masaustu', 'bir kez yeter'));

const BEAT = 'POST /v1/events/e1/heartbeat';
const TOKEN = 'GET /v1/telephony/token';

for (const to of ['Amir panosu', 'Yönetim'])
  test(`elde olay varken "${to}": kilit yenilenir, telefon kapanmaz, konsol geri gelir`, async ({ page }) => {
    const { calls, errors, connections } = await open(page, '/', ROUTES, [item('e1')]);
    await passSound(page);
    await page.locator('.queue-row').first().click();
    await expect.poll(() => calls.filter((c) => c === TOKEN).length).toBeGreaterThan(0);
    const phones = calls.filter((c) => c === TOKEN).length;

    await page.getByRole('button', { name: to }).click();
    const behind = page.getByTestId('console-behind');
    await expect(behind).toContainText('Elinizde 1 olay');
    await expect(page.locator('.layout')).toBeHidden();
    await expect(page.locator('.layout')).toHaveAttribute('inert', '');
    if (to === 'Amir panosu') await expect(page.locator('.conn:visible')).toHaveText('Canlı');
    const before = calls.filter((c) => c === BEAT).length;
    await expect.poll(() => calls.filter((c) => c === BEAT).length, { timeout: 20_000 }).toBeGreaterThan(before);
    // Arkadaki konsolun kısayolları panoda çalışmaz (Ctrl+3: "Devret").
    await page.keyboard.press('Control+3');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? '')).map((v) => v.id)).toEqual([]);

    await behind.getByRole('button', { name: 'Konsolu aç' }).click();
    await expect(page.locator('.layout')).toBeVisible();
    await expect(behind).toHaveCount(0);
    await expect(page.locator('.queue-row')).toHaveClass(/active/);
    expect(calls.filter((c) => c === TOKEN)).toHaveLength(phones); // telefon yeniden kurulmadı
    await expect.poll(connections).toBe(1);
    expect(errors).toEqual([]);
  });

test('pano açıkken gelen teklif konsolu öne getirir; odak "Kabul et"te', async ({ page }) => {
  const { push, errors } = await open(page, '/', ROUTES, [item('e1')]);
  await passSound(page);
  await page.getByRole('button', { name: 'Amir panosu' }).click();
  await expect(page.getByTestId('console-behind')).toBeVisible();
  push(
    item('e2', {
      type: 'FALL',
      state: 'CONFIRMED_EMERGENCY',
      offerUntil: new Date(Date.now() + 20_000).toISOString(),
    }),
  );
  await expect(page.locator('.layout')).toBeVisible();
  const accept = page.getByRole('button', { name: /^Kabul et/ });
  await expect(accept).toBeVisible();
  await expect(accept).toBeFocused();
  expect(errors).toEqual([]);
});

test('doğrudan açılan pano konsolu kurmaz: telefon ve hoparlör testi yok', async ({ page }) => {
  const { calls, errors } = await open(page, '/supervisor', ROUTES, [item('e1')]);
  await expect(page.locator('main.sup-grid')).toBeVisible();
  await expect(page.locator('.layout')).toHaveCount(0);
  expect(calls).not.toContain(TOKEN);
  expect(errors).toEqual([]);
});

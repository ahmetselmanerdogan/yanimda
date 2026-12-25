import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

import { login, newEvent, rowIds, sendSignal } from './support';

/**
 * T-023 kabulü: giriş → simülatör olayı → Enter → adım 1 "cevap yok" → adım 2 açılır → C ile kapat → kuyruktan
 * düşer; erişilebilirlik: axe ciddi hata 0.
 */
test('konsol: üstlen, cevap yok, kapat', async ({ page }) => {
  await login(page);
  const before = await rowIds(page);
  await sendSignal(page, 'SOS');
  const id = await newEvent(page, before);
  const row = page.locator(`.queue-row[data-event-id="${id}"]`);

  await row.click();
  await page.locator('main').click({ position: { x: 5, y: 5 } }); // odak düğmede kalmasın
  await page.keyboard.press('Enter');
  await expect(page.locator('.state')).toHaveText('Üstlenildi');
  await expect(page.locator('.step.current .step-n')).toHaveText('1');

  await page.keyboard.press('2');
  await expect(page.locator('.step').first()).toContainText('Cevap yok');
  await expect(page.locator('.step.current .step-n')).toHaveText('2');
  await expect(page.locator('.state')).toHaveText('Aranıyor');

  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'Olayı kapat' });
  await dialog.getByLabel('Ulaşılamadı').check();
  await dialog.getByRole('button', { name: 'Kapat' }).click();
  await expect(row).toHaveCount(0);
});

const statusGroup = (page: Page) => page.getByRole('group', { name: 'Durumum' });
const expectStatus = (page: Page, name: 'Müsait' | 'Molada') =>
  expect(statusGroup(page).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');

/** Molada → neden (T-108: zorunlu) → Molaya çık; sunucunun yanıtı. */
async function takeBreak(page: Page) {
  const put = page.waitForResponse(
    (r) => r.url().endsWith('/v1/operators/me/status') && r.request().method() === 'PUT',
  );
  await statusGroup(page).getByRole('button', { name: 'Molada' }).click();
  const reason = page.getByRole('dialog', { name: 'Mola nedeni' });
  await reason.getByRole('radio').first().check();
  await reason.getByRole('button', { name: 'Molaya çık' }).click();
  return put;
}

// T-102 / T-108 kararı: yerine bakacak kimse yokken mola verilmez (eski test tek operatörün molaya çıkmasını bekliyordu).
test('tek operatör molaya çıkamaz: 409, ne yapacağı yazar, Müsait kalır', async ({ page }) => {
  await login(page);
  await expectStatus(page, 'Müsait');
  const r = await takeBreak(page);
  expect(r.status()).toBe(409);
  expect(await r.json()).toMatchObject({ code: 'O-ERR-LAST-OPERATOR' });
  await expect(page.locator('.center > .error')).toHaveText(
    /^Yerinize bakacak operatör yok: .* Molaya çıkmak için amire haber verin\.$/,
  );
  await expectStatus(page, 'Müsait');
  await page.reload();
  await expectStatus(page, 'Müsait');
});

test('ikinci operatör müsaitken molaya çıkılır (PUT /v1/operators/me/status); yenileyince korunur', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000); // ikinci hesabın OTP penceresi
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const second = await ctx.newPage();
    await login(second, 'operator2');
    await statusGroup(second).getByRole('button', { name: 'Müsait' }).click();
    await expectStatus(second, 'Müsait');

    await login(page);
    expect((await takeBreak(page)).status()).toBe(200);
    await expectStatus(page, 'Molada');
    await page.reload();
    await expectStatus(page, 'Molada');

    // Sonraki testler için ilk operatör müsait, ikinci molada: alarm ve otomatik atama hep ilkine gelir.
    await statusGroup(page).getByRole('button', { name: 'Müsait' }).click();
    await expectStatus(page, 'Müsait');
    expect((await takeBreak(second)).status()).toBe(200);
  } finally {
    await ctx.close();
  }
});

test('konsol: erişilebilirlik (axe) ciddi/kritik hata yok', async ({ page }) => {
  await login(page);
  const before = await rowIds(page);
  await sendSignal(page, 'SOS');
  const id = await newEvent(page, before);
  await page.locator(`.queue-row[data-event-id="${id}"]`).click();
  await page.locator('main').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Enter');
  await expect(page.locator('.step.current')).toBeVisible();

  const r = await new AxeBuilder({ page }).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
});

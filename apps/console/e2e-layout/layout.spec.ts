import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

/** Duyarlı düzen: her boyutta görünür bölmeler, yatay kaydırma yok, axe ciddi/kritik 0, dokunma hedefi ≥ 44 px. */
const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/?training=1');
  await expect(page.locator('.queue-row').first()).toBeVisible();
});

test('düzen ve üstlenme akışı', async ({ page }, info) => {
  const layout = page.locator('.layout');
  const v = info.project.name;
  await expect(layout).toHaveAttribute(
    'data-viewport',
    v === 'masaustu' ? 'desktop' : v === 'tablet' ? 'tablet' : 'phone',
  );
  expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);

  if (v === 'masaustu') {
    await expect(page.locator('.queue')).toBeVisible();
    await expect(page.locator('.center')).toBeVisible();
    await expect(page.locator('#person-panel')).toBeVisible();
    await expect(page.locator('.tabbar')).toBeHidden();
  }
  if (v === 'tablet') {
    await expect(page.locator('.queue')).toBeVisible();
    await expect(page.locator('.center')).toBeVisible();
    await expect(page.locator('#person-panel')).not.toBeInViewport();
    await page.getByRole('button', { name: 'Kişi', exact: true }).click();
    await expect(page.locator('#person-panel')).toBeInViewport();
    await page.keyboard.press('Escape'); // Esc çekmeceyi de kapatır
    await expect(page.locator('#person-panel')).not.toBeInViewport();
    await page.getByRole('button', { name: 'Kişi', exact: true }).click();
    await expect(page.locator('#person-panel')).toBeInViewport();
    await page.locator('.center').click({ position: { x: 20, y: 5 } }); // dışına dokunmak da
    await expect(page.locator('#person-panel')).not.toBeInViewport();
    await page.getByRole('button', { name: 'Kişi', exact: true }).click();
    await expect(page.locator('#person-panel')).toBeInViewport();
  }
  if (v === 'telefon') {
    const tabs = page.getByRole('navigation', { name: 'Bölümler' });
    await expect(tabs).toBeVisible();
    await expect(page.locator('.queue')).toBeVisible();
    await expect(page.locator('.center')).toBeHidden();
    await page.locator('.queue-row').first().tap();
    await expect(page.locator('.center')).toBeVisible();
    await expect(page.locator('.queue')).toBeHidden();
    await tabs.getByRole('button', { name: 'Kişi' }).tap();
    await expect(page.locator('#person-panel')).toBeVisible();
    await tabs.getByRole('button', { name: 'Olay' }).tap();
  } else {
    await page.locator('.queue-row').first().click();
  }
  // Olay seçilince çekmece kapanır: "Üstlen" örtülmez.
  if (v === 'tablet') await expect(page.locator('#person-panel')).not.toBeInViewport();

  // Üstlen (her boyutta dokunarak / tıklayarak) → adım düğmeleri görünür ve yeterince büyük.
  const claim = page.getByRole('button', { name: /Üstlen/ });
  await claim.click();
  await expect(page.locator('.state')).toHaveText('Üstlenildi');
  const callBtn = page.locator('.step-actions button').first();
  await expect(callBtn).toBeVisible();
  if (v !== 'masaustu') {
    const box = (await callBtn.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  // T-089 (S7.1): cihaz şeridi ve kapsama rozeti; olay bendeyken "Tümünü çaldır" ve cihaz başına komutlar.
  const devices = page.getByTestId('devices');
  await expect(devices.getByTestId('coverage-level')).toHaveText('Kapsama: Tam');
  await expect(devices.getByTestId('device-WATCH')).toContainText('Takılı');
  await expect(devices.getByTestId('device-WATCH')).toContainText('Sesli arama 1');
  await devices.getByRole('button', { name: 'Tümünü çaldır' }).click();
  await expect(devices.getByTestId('command-lines')).toContainText('Saat: gönderildi');
  expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);
  await axe(page);
});

test('kapatma penceresi telefonda tam ekran, her boyutta erişilebilir', async ({ page }, info) => {
  if (info.project.name === 'telefon') await page.locator('.queue-row').first().tap();
  else await page.locator('.queue-row').first().click();
  await page.getByRole('button', { name: /Üstlen/ }).click();
  await page.getByRole('button', { name: /Kapat/ }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Olayı kapat' });
  await expect(dlg).toBeVisible();
  if (info.project.name === 'telefon') {
    const box = (await dlg.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual((page.viewportSize()?.width ?? 0) - 1);
  }
  await axe(page);
});

test('PWA: manifest, simge ve service worker yayınlanır; API önbellek dışı', async ({ page, request }) => {
  test.skip(test.info().project.name !== 'masaustu', 'bir kez yeter');
  await page.goto('/?training=1');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  const m = (await (await request.get(href!)).json()) as {
    name: string;
    display: string;
    icons: unknown[];
    start_url: string;
  };
  expect(m).toMatchObject({ name: 'Yanımda Konsol', display: 'standalone', start_url: '/' });
  expect(m.icons.length).toBeGreaterThanOrEqual(2);
  expect((await request.get('/icon.svg')).ok()).toBe(true);
  const sw = await (await request.get('/sw.js')).text();
  expect(sw).toContain('/^\\/v1\\//');
});

test('T-108: değerlendirme, 112 gerekçesi, devir ve kapanış gerekçesi her boyutta sığar ve erişilebilir', async ({
  page,
}, info) => {
  if (info.project.name === 'telefon') await page.locator('.queue-row').first().tap();
  else await page.locator('.queue-row').first().click();
  await page.getByRole('button', { name: /Üstlen/ }).click();
  await expect(page.locator('.state')).toHaveText('Üstlenildi');

  // Cihaz adımında konuşan kişinin kendisidir: "yanında mı" sorulmaz; yakın adımında sorulmadan "Kişi iyi" denemez.
  const steps = page.locator('.step-actions');
  await steps.getByRole('button', { name: /^Ulaşıldı/ }).click();
  const assess = page.getByRole('group', { name: 'Ulaşıldı. Kişinin durumu?' });
  await expect(assess).toBeVisible();
  await expect(assess.getByText('Kişinin yanında mı?')).toHaveCount(0);
  await expect(assess.getByRole('radiogroup', { name: 'Nefes alıyor mu?' })).toBeVisible();
  expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);
  await axe(page);
  await page.keyboard.press('Escape');
  while (!(await page.locator('.step.current').innerText()).includes('yakını ara')) {
    const n = await page.locator('.step.current .step-n').innerText();
    await steps.getByRole('button', { name: /^Cevap yok/ }).click();
    await expect(page.locator('.step.current .step-n')).not.toHaveText(n);
  }
  await steps.getByRole('button', { name: /^Ulaşıldı/ }).click();
  await expect(assess.getByRole('button', { name: /Kişi iyi/ })).toBeDisabled();
  await assess
    .getByRole('group', { name: 'Kişinin yanında mı?' })
    .getByRole('radio', { name: /^Hayır/ })
    .check();
  await expect(assess.getByRole('button', { name: /Kişi iyi/ })).toBeEnabled();
  await page.keyboard.press('Escape');

  for (const [button, name] of [
    [/^Devret/, 'Olayı devret'],
    [/^112'ye aktar/, "Doğrudan 112'ye aktar"],
  ] as const) {
    await page.getByRole('button', { name: button }).click();
    await expect(page.getByRole('dialog', { name })).toBeVisible();
    await expect(page.getByRole('dialog', { name }).locator('button[type="submit"]')).toBeDisabled();
    await axe(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }

  // Kişiyle görüşülmeden "yanlış alarm": gerekçe olmadan kapatılamaz.
  await page.getByRole('button', { name: /^Kapat/ }).click();
  const close = page.getByRole('dialog', { name: 'Olayı kapat' });
  await close.getByRole('radio', { name: 'Yanlış alarm' }).check();
  await expect(close.getByRole('button', { name: 'Kapat' })).toBeDisabled();
  await axe(page);
  await close.getByLabel(/^Gerekçe/).fill('tatbikat');
  await close.getByRole('button', { name: 'Kapat' }).click();
  await expect(close).toHaveCount(0);
});

test('T-108: bildirimden gelen ?event= olayı seçer ve adres temizlenir', async ({ page }) => {
  const id = await page.locator('.queue-row').nth(1).getAttribute('data-event-id');
  await page.goto(`/?training=1&event=${id}`);
  await expect(page.locator(`.queue-row[data-event-id="${id}"]`)).toHaveClass(/active/);
  await expect(page).toHaveURL(/\?training=1$/);
});

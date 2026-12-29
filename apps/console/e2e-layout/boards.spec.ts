import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

import { type Handler, open } from './mock';
import { SHIFT } from './shift';

/** Amir panosu ve yönetim dolu bir vardiya verisiyle: üç ekran boyunda da taşma yok, her şey dokunulabilir ve okunur. */
const shot = async (page: Page, name: string) => {
  const dir = process.env.EKRAN_DIR; // yalnız gözle denetim için
  if (dir) await page.screenshot({ path: `${dir}/${name}-${test.info().project.name}.png`, fullPage: true });
};
/** Sayfa yana kaymaz; panel, uyarı ve düğme kendi kutusunun içinde kalır. */
const fits = async (page: Page) => {
  const out = await page.evaluate(() => {
    const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const bad = [...document.querySelectorAll<HTMLElement>('.sup-panel, .tile, .alert-item, .op-row, .drawer-sheet')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className);
    const cut = [...document.querySelectorAll<HTMLElement>('main button, dialog button')]
      .filter((b) => b.offsetParent && b.scrollWidth > b.clientWidth + 1)
      .map((b) => b.textContent);
    const small = [...document.querySelectorAll<HTMLElement>('main button, main select, dialog button')]
      .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
      .map((b) => b.textContent);
    return { wide, bad, cut, small };
  });
  expect(out).toEqual({ wide: 0, bad: [], cut: [], small: [] });
};
const accessible = async (page: Page) => {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
};
const admin = async (page: Page, tab: string, routes: Record<string, Handler> = SHIFT) => {
  const x = await open(page, '/yonetim', routes, []);
  await page.locator('.admin-tabs').getByRole('button', { name: tab }).click();
  return x;
};

test('amir panosu: önce uyarılar, sonra şu anki durum; hiçbir şey taşmaz', async ({ page }) => {
  const { errors } = await open(page, '/supervisor', SHIFT, []);
  await expect(page.getByTestId('operator-card')).toHaveCount(4);
  await expect(page.locator('main.sup-grid > section').first()).toHaveAttribute('data-testid', 'alerts');
  await expect(page.getByTestId('tile-waiting')).toHaveClass(/t-danger/);
  await expect(page.getByTestId('tile-waiting')).toContainText('En uzun bekleyen');
  // Müsait görünen ama yanıt vermeyen ya da elinde olay olan operatör boşta sayılmaz.
  await expect(page.getByTestId('tile-free').locator('strong')).toHaveText('0');
  await expect(page.getByTestId('dispatches').getByTestId('dispatch')).toHaveCount(2);
  await fits(page);
  await accessible(page);
  await shot(page, 'pano');
  expect(errors).toEqual([]);
});

test('amir panosu: saatlik sütunun cümlesi üstüne gelince ekranın içinde görünür', async ({ page }) => {
  test.skip(test.info().project.name === 'telefon', 'dokunmatikte üstüne gelme yok');
  await open(page, '/supervisor', SHIFT, []);
  const cols = page.locator('.day .columns-plot li');
  for (const li of [cols.first(), cols.last()]) {
    await li.hover();
    const tip = li.locator('.columns-tip');
    await expect(tip).toHaveCSS('opacity', '1');
    const box = (await tip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
});

for (const [i, tab] of [
  'Genel bakış',
  'Kapsama ve cihazlar',
  'Olaylar',
  'Çağrılar',
  '112 süreçleri',
  'Yanınızdayız aramaları',
  'Denetim kaydı',
].entries())
  test(`yönetim · ${tab}: taşma yok, erişilebilir`, async ({ page }) => {
    const { errors } = await admin(page, tab);
    await expect(page.locator('.load-state')).toHaveCount(0);
    await expect(page.locator('main .sup-panel').first()).toBeVisible();
    await fits(page);
    await accessible(page);
    await shot(page, `yonetim-${i}`);
    expect(errors).toEqual([]);
  });

test('vaka dosyası: yandan açılır, ham kod göstermez, Esc kapatır, odak açan düğmeye döner', async ({ page }) => {
  await admin(page, 'Olaylar');
  const opener = page.getByRole('button', { name: 'Vaka dosyası' }).last();
  await opener.click();
  const file = page.getByRole('dialog');
  await expect(file.getByRole('heading', { name: 'Durum geçmişi' })).toBeVisible();
  await expect(file).toContainText('Zeynep Arslan');
  await expect(file).not.toContainText(/op-\d|OPERATOR|SYSTEM|PUSH|delivered|failed/);
  await expect(file.getByRole('button', { name: 'Kapat' })).toBeFocused();
  await fits(page);
  await accessible(page);
  await shot(page, 'yonetim-vaka');
  await page.keyboard.press('Escape');
  await expect(file).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('çağrılar: seçili süzgeç belli; kayıt gerekçesiz dinlenmez', async ({ page }) => {
  const { calls } = await admin(page, 'Çağrılar');
  await expect(page.getByRole('button', { name: 'Tümü' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Cevapsız' }).click();
  await expect(page.getByRole('button', { name: 'Cevapsız' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Tümü' }).click();
  await page.getByRole('button', { name: 'Dinle' }).first().click();
  const ask = page.getByRole('dialog');
  await expect(ask.getByRole('textbox')).toBeFocused();
  await ask.getByRole('textbox').fill('   ');
  await expect(ask.getByRole('button', { name: 'Dinle' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(ask).toHaveCount(0);
  expect(calls.filter((c) => c.includes('recording'))).toEqual([]);
});

test('veri gelmezse ne olduğu yazar; "Yeniden dene" ile gelir', async ({ page }) => {
  let down = true;
  const events = SHIFT['GET /v1/admin/events']!;
  await admin(page, 'Olaylar', {
    ...SHIFT,
    'GET /v1/admin/events': (b) => (down ? { status: 503, body: { status: 503, detail: 'kapalı' } } : events(b)),
  });
  await expect(page.locator('.load-state')).toContainText('Veri alınamadı');
  down = false;
  await page.getByRole('button', { name: 'Yeniden dene' }).click();
  await expect(page.getByRole('button', { name: 'Vaka dosyası' }).first()).toBeVisible();
  await expect(page.locator('.load-state')).toHaveCount(0);
});

test('dondurulmuş modüller: düzenli arama sekmesi ve kutusu, ortak listesi görünmez', async ({ page }) => {
  const off: Record<string, Handler> = { ...SHIFT };
  for (const [path, extra] of [
    ['GET /v1/admin/analytics', { planned: 0, done: 0, help: 0, notified: 0, missed: 0 }],
    ['GET /v1/admin/health', { missed24h: 0 }],
  ] as const) {
    const on = SHIFT[path]!;
    off[path] = (r) => {
      const res = on(r) as { body: object };
      return { ...res, body: { ...res.body, wellness: { enabled: false, ...extra } } };
    };
  }
  off['GET /v1/supervisor/partners'] = () => ({ body: [] });
  off['GET /v1/supervisor/work-orders'] = () => ({ body: [] });

  const { errors } = await open(page, '/yonetim', off, []);
  await expect(page.getByText('Yanlış alarm').first()).toBeVisible();
  await expect(page.getByText(/yanınızdayız/i)).toHaveCount(0);
  await expect(page.locator('.admin-tabs button')).toHaveCount(6);
  // Kutu kalkınca yerinde boş kare kalmaz: son kutu satırın sonuna dek uzanır.
  const gap = await page.locator('.sup-tiles.kpis').evaluate((el) => {
    const last = el.lastElementChild!.getBoundingClientRect();
    return Math.round(el.getBoundingClientRect().right - last.right);
  });
  expect(gap).toBeLessThanOrEqual(1);
  await fits(page);
  await accessible(page);
  await shot(page, 'yonetim-dondurulmus');

  await open(page, '/supervisor', off, []);
  await expect(page.getByTestId('operator-card')).toHaveCount(4);
  await expect(page.getByTestId('sup-partner-ops')).toHaveCount(0);
  await fits(page);
  expect(errors).toEqual([]);
});

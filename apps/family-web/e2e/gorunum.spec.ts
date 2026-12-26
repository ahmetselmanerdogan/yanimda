import { readFileSync } from 'node:fs';

import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

/**
 * Kayıt ve hesap ekranlarının görünüm kuralları: koyu temada okunurluk, dar ekranda taşma, fiyatın her adımda görünmesi,
 * hatanın yeri ve odağı, geri dönüşü olmayan eylemin sakin durması. API taklit edilir; metinler katalogdan.
 */
const catalog = JSON.parse(
  readFileSync(new URL('../../../packages/messages/tr.json', import.meta.url), 'utf8'),
) as Record<string, { text: string; action?: string }>;
const t = (code: string) => catalog[code]!.text;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

const SUB = '01960000-0000-7000-8000-000000000001';
const PERSON = '01960000-0000-7000-8000-000000000002';
const plan = (code: string, interval: string, amountMinor: number) => ({
  code,
  interval,
  nameCode: `F-WEB-PLAN-${code}`,
  currency: 'TRY',
  amountMinor,
  placeholder: false,
});
const PLANS = {
  country: 'TR',
  trialDays: 30,
  kvkkNoticeVersion: 'v1',
  countries: ['TR'],
  legal: { precontract: { version: 'v1', hash: 'a' }, contract: { version: 'v1', hash: 'b' } },
  plans: [plan('STANDARD', 'month', 49_900), plan('STANDARD_YEARLY', 'year', 499_000)],
};
const subscription = (over: object = {}) => ({
  id: 's',
  protectedPersonId: PERSON,
  plan: 'STANDARD',
  countryCode: 'TR',
  status: 'ACTIVE',
  effectiveStatus: 'ACTIVE',
  protectionActive: true,
  until: null,
  trialEndsAt: null,
  canceledAt: null,
  provider: 'IYZICO',
  paymentMethodOnFile: true,
  renewsAt: day(18),
  cancelAt: null,
  cancelUndoable: false,
  amountMinor: 49_900,
  currency: 'TRY',
  closed: null,
  ...over,
});

interface Mock {
  signup?: { status: number; json: object };
  sub?: object;
}
async function mockApi(page: Page, o: Mock = {}) {
  await page.route('**/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    const json = (body: object, status = 200) => r.fulfill({ status, json: body });
    if (path === '/v1/plans') return json(PLANS);
    if (path === '/v1/public/support')
      return json({ phone: '+90 212 000 00 00', email: 'destek@example.com', serviceNumber: '+902120000001' });
    if (path === '/v1/signup')
      return o.signup
        ? json(o.signup.json, o.signup.status)
        : json(
            {
              subscriptionId: SUB,
              protectedPersonId: PERSON,
              signupToken: 'tok',
              signupTokenExpiresAt: day(1),
              trialEndsAt: day(30),
              phoneVerification: 'SENT',
            },
            201,
          );
    if (path === '/v1/protected-persons')
      return json({ items: [{ id: PERSON, displayName: 'Fatma', myRole: 'OWNER' }] });
    if (path.endsWith('/subscription')) return json(o.sub ?? subscription());
    if (path.endsWith('/members/invite')) return json({ code: '7KQ2M-9XD4R', expiresAt: day(3), relation: null }, 201);
    if (path.endsWith('/members'))
      return json({
        items: [
          { id: 'm1', role: 'OWNER', relation: 'Kızı', displayName: 'Ayşe Yılmaz', createdAt: day(-9), isMe: true },
          { id: 'm2', role: 'MEMBER', relation: 'Oğlu', displayName: 'Mehmet Yılmaz', createdAt: day(-2), isMe: false },
        ],
      });
    return json({});
  });
}
const login = (page: Page) =>
  page.addInitScript(
    (s) => sessionStorage.setItem('yanimda.oidc', s),
    JSON.stringify({ at: 'at', until: Date.now() + 600_000, idt: null, rt: null }),
  );
const button = (page: Page, code: string) => page.getByRole('button', { name: t(code), exact: true });

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}
const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function openAccount(page: Page) {
  await page.goto('/kayit');
  await button(page, 'F-WEB-CHOOSE').first().click();
}
async function fill(page: Page, values: Record<string, string>) {
  for (const [id, v] of Object.entries(values)) await page.locator(`#${id}`).fill(v);
}
async function openElder(page: Page) {
  await openAccount(page);
  await fill(page, { firstName: 'Ayşe', lastName: 'Yılmaz', email: 'aile@example.com', phone: '05551112233' });
  await button(page, 'F-WEB-CONTINUE').click();
}
async function createAccount(page: Page) {
  await openElder(page);
  await fill(page, {
    elderName: 'Fatma Y.',
    elderFullName: 'Fatma Yılmaz',
    city: 'İstanbul',
    district: 'Kadıköy',
    line: 'Moda Cd. 1',
  });
  for (const cb of await page.getByRole('checkbox').all()) await cb.check();
  await button(page, 'F-WEB-CREATE-ACCOUNT').click();
}
const price = (page: Page) => page.getByText('₺499,00').filter({ visible: true }).first();

for (const width of [320, 768, 1280])
  test(`her adımda seçilen paketin fiyatı görünür ve sayfa yana kaymaz (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await mockApi(page);
    await openAccount(page);
    await expect(price(page)).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await createAccount(page);
    await expect(page.locator('#code')).toBeVisible();
    await expect(price(page)).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.locator('#code').fill('123456');
    await button(page, 'F-WEB-PHONE-VERIFY').click();
    await expect(button(page, 'F-WEB-PAY-CONFIRM')).toBeVisible();
    await expect(price(page)).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    // Ödeme sayfasından dönüşte (yeniden yükleme) de fiyat kaybolmaz.
    await page.goto(`/kayit?sub=${SUB}&hata=1`);
    await expect(button(page, 'F-WEB-PAY-CONFIRM')).toBeVisible();
    await expect(price(page)).toBeVisible();
  });

test('koyu tema: kayıt, hesap, davet, çıkış ve yasal sayfalarda ciddi axe ihlali yok', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await mockApi(page);
  await openAccount(page);
  await button(page, 'F-WEB-CONTINUE').click();
  await axe(page);
  await openElder(page);
  await button(page, 'F-WEB-CREATE-ACCOUNT').click();
  await axe(page);
  for (const path of ['/kayit', '/hesap', '/hesap/davet', '/cikar', '/kvkk', '/sozlesme', '/odeme/sahte?ref=r']) {
    await page.goto(path);
    await expect(page.getByRole('heading').first()).toBeVisible();
    await axe(page);
  }
  await login(page);
  await page.goto('/hesap');
  await expect(button(page, 'F-WEB-MEMBERS-INVITE')).toBeVisible();
  await axe(page);
});

test('alan adı ile açıklaması arasında boşluk var (ekranda ve ekran okuyucuda)', async ({ page }) => {
  await mockApi(page);
  await openElder(page);
  for (const id of ['elderName', 'elderFullName', 'line']) {
    const input = page.locator(`#${id}`);
    const label = page.locator(`label[for="${id}"]`);
    await expect(input).toHaveAccessibleName(/\S \(.+\)$/);
    expect(await label.innerText()).toMatch(/\S \(/);
  }
});

test('eksik form: odak ilk hatalı alana gider', async ({ page }) => {
  await mockApi(page);
  await openAccount(page);
  await fill(page, { firstName: 'Ayşe' });
  await button(page, 'F-WEB-CONTINUE').click();
  await expect(page.locator('#lastName')).toBeFocused();
  await openElder(page);
  await fill(page, {
    elderName: 'Fatma Y.',
    elderFullName: 'Fatma Yılmaz',
    city: 'İstanbul',
    district: 'Kadıköy',
    line: 'Moda',
  });
  await button(page, 'F-WEB-CREATE-ACCOUNT').click();
  await expect(page.locator('#kvkkRead')).toBeFocused();
});

test('ödeme: eksik fatura adresi kendi alanında gösterilir, sipariş gitmez', async ({ page }) => {
  await mockApi(page);
  let ordered = false;
  await page.route('**/checkout', (r) => {
    ordered = true;
    return r.fulfill({ json: {} });
  });
  await page.addInitScript(
    (s) => sessionStorage.setItem('yanimda.signup', s),
    JSON.stringify({ subscriptionId: SUB, token: 'tok', country: 'TR', phoneVerified: true }),
  );
  await page.goto(`/kayit?sub=${SUB}`);
  for (const cb of await page.getByRole('checkbox').all()) await cb.check();
  await button(page, 'F-WEB-PAY-CONFIRM').click();
  await expect(page.locator('#city')).toBeFocused();
  await expect(page.locator('#city')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#address-err')).toHaveText(t('F-WEB-REQUIRED'));
  expect(ordered).toBe(false);
});

test('paketler yüklenemezse yeniden denenebilir', async ({ page }) => {
  await mockApi(page);
  let fail = true;
  await page.route('**/v1/plans**', (r) => (fail ? r.abort() : r.fulfill({ json: PLANS })));
  await page.goto('/kayit');
  const retry = page.getByRole('button', { name: catalog['F-UI-ERROR']!.action! });
  await expect(retry).toBeVisible();
  fail = false;
  await retry.click();
  await expect(button(page, 'F-WEB-CHOOSE').first()).toBeVisible();
  await expect(page.getByText(t('F-WEB-ERROR'))).toHaveCount(0);
});

test('kayıtlı e-posta: iletinin yanında "Giriş yap" var', async ({ page }) => {
  await mockApi(page, { signup: { status: 409, json: {} } });
  await createAccount(page);
  await expect(page.getByText(t('F-WEB-ERROR-EMAIL-TAKEN'))).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: t('F-WEB-LOGIN'), exact: true })).toBeVisible();
});

test('hesabım: iptal dolu kırmızı değil, davet kodu kopyalanır', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await mockApi(page);
  await login(page);
  await page.goto('/hesap');
  const cancel = button(page, 'F-WEB-CANCEL');
  await expect(cancel).toBeVisible();
  // Geri dönüşü zor eylem ekranın en baskın öğesi olmasın: zemini düğmenin üstündeki yüzeyle aynı (saydam).
  expect(await cancel.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  await button(page, 'F-WEB-MEMBERS-INVITE').click();
  await button(page, 'F-UI-COPY').click();
  await expect(button(page, 'F-UI-COPIED')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('7KQ2M-9XD4R');
});

test('telefonda birincil düğme tam genişlikte ve en az 48 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await mockApi(page);
  await openAccount(page);
  const box = (await button(page, 'F-WEB-CONTINUE').boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(280);
  expect(box.height).toBeGreaterThanOrEqual(48);
});

for (const width of [320, 1280])
  test(`onay penceresi: kimin için olduğu yazar, ilk odak "Vazgeç"te, Esc işi yapmaz (${width} px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 640 });
    await mockApi(page);
    await login(page);
    const calls: string[] = [];
    page.on('request', (r) => {
      if (r.method() !== 'GET') calls.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });
    await page.goto('/hesap');
    const box = page.getByRole('alertdialog');
    const cancel = button(page, 'F-WEB-CANCEL');

    await cancel.click();
    await expect(box).toHaveAccessibleName(/^Fatma /);
    await expect(box.getByRole('button', { name: t('F-UI-CANCEL') })).toBeFocused();
    await axe(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    // Telefonda başparmağa yakın (altta), genişte ortada.
    const at = (await box.boundingBox())!;
    const below = 640 - at.y - at.height;
    if (width < 600) expect(Math.abs(below - 16)).toBeLessThanOrEqual(2);
    else expect(Math.abs(below - at.y)).toBeLessThanOrEqual(2);
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    await expect(cancel).toBeFocused();

    const remove = page.getByRole('button', { name: /Mehmet Yılmaz/ }).last();
    await remove.click();
    await expect(box).toContainText('Mehmet Yılmaz');
    await box.getByRole('button', { name: t('F-UI-CANCEL') }).click();
    expect(calls).toEqual([]);

    await remove.click();
    await box.getByRole('button', { name: t('F-WEB-MEMBERS-REMOVE'), exact: true }).click();
    await expect(page.getByText(t('F-WEB-MEMBERS-REMOVED'))).toBeVisible();
    expect(calls).toEqual([`DELETE /v1/protected-persons/${PERSON}/members/m2`]);
  });

test('abonelik okunamazsa "abonelik yok" denmez; yeniden denenince gelir', async ({ page }) => {
  await mockApi(page);
  let down = true;
  await page.route('**/subscription', (r) => (down ? r.fulfill({ status: 503, json: {} }) : r.fallback()));
  await login(page);
  await page.goto('/hesap');
  const retry = page.getByRole('button', { name: catalog['F-UI-ERROR']!.action! });
  await expect(retry).toBeVisible();
  await expect(page.getByText(t('F-WEB-NO-SUBSCRIPTION'))).toHaveCount(0);
  down = false;
  await retry.click();
  await expect(page.getByText(t('F-WEB-STATUS-ACTIVE'), { exact: true })).toBeVisible();
});

test('abonelik durumu yeşil değildir; iptalin sonucu görünür ve odaklanır', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await mockApi(page);
  const canceled = subscription({ effectiveStatus: 'CANCELING', cancelAt: day(18), cancelUndoable: true });
  await page.route('**/subscription/cancel', (r) => r.fulfill({ json: canceled }));
  await login(page);
  await page.goto('/hesap');
  await expect(page.locator('.status')).toHaveClass(/info/);
  await button(page, 'F-WEB-CANCEL').click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: t('F-WEB-CANCEL') })
    .click();
  const message = page.locator('.message');
  await expect(message).toBeInViewport();
  await expect(message).toBeFocused();
});

test('kod beklerken sayfa yenilenirse kayıt kaldığı adımdan sürer; kod yeniden gönderilince söylenir', async ({
  page,
}) => {
  await mockApi(page);
  await createAccount(page);
  await expect(page.locator('#code')).toBeVisible();
  await page.reload();
  await expect(page.locator('#code')).toBeVisible();
  await expect(page.getByText(/^ numarasına/)).toHaveCount(0);
  await button(page, 'F-WEB-PHONE-RESEND').click();
  await expect(page.locator('.notice.ok')).toHaveText(t('F-WEB-PHONE-SENT'));
});

test('ödeme formu açılınca görünür ve odaklanır', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await mockApi(page, { sub: subscription({ status: 'TRIAL', effectiveStatus: 'TRIAL', paymentMethodOnFile: false }) });
  await page.route('**/subscription/checkout', (r) =>
    r.fulfill({ json: { kind: 'embed', html: '<p style="height:300px">form</p>', checkoutRef: 'r' } }),
  );
  await login(page);
  await page.goto('/hesap');
  await expect(button(page, 'F-WEB-PAY-CONFIRM')).toBeVisible();
  for (const cb of await page.getByRole('checkbox').all()) await cb.check();
  await page.getByLabel(t('F-WEB-BILLING-CITY'), { exact: true }).fill('İstanbul');
  await page.getByLabel(t('F-WEB-BILLING-ADDRESS'), { exact: true }).fill('Moda Cd. 1');
  await button(page, 'F-WEB-PAY-CONFIRM').click();
  await expect(page.locator('#iyzipay-checkout-form')).toBeFocused();
  await expect(page.locator('#iyzipay-checkout-form')).toBeInViewport();
});

test('kayıt tamam: durum okunamazsa söylenir ve yeniden denenir; yeşil kalkan yok', async ({ page }) => {
  await mockApi(page);
  let down = true;
  await page.route(`**/v1/signup/${SUB}/subscription`, (r) =>
    down ? r.fulfill({ status: 503, json: {} }) : r.fulfill({ json: subscription() }),
  );
  await page.addInitScript(
    (s) => sessionStorage.setItem('yanimda.signup', s),
    JSON.stringify({ subscriptionId: SUB, token: 'tok', country: 'TR', phoneVerified: true }),
  );
  await page.goto(`/kayit/tamam?sub=${SUB}`);
  await expect(page.getByText(t('F-WEB-ERROR'))).toBeVisible();
  down = false;
  await page.getByRole('button', { name: catalog['F-UI-ERROR']!.action! }).click();
  await expect(page.locator('.notice.info')).toHaveText(t('F-WEB-DONE-ACTIVE'));
  await expect(page.locator('.notice.ok')).toHaveCount(0);
});

test('davet: bağlantı hatası koda yazılmaz; her sayfanın kendi başlığı var', async ({ page }) => {
  await mockApi(page);
  await page.route('**/v1/family-members/**', (r) => r.abort());
  await page.route('**/accept**', (r) => r.abort());
  await login(page);
  await page.goto('/hesap/davet');
  await expect(page).toHaveTitle(`${t('F-WEB-MEMBERS-ACCEPT-TITLE')} · ${t('F-UI-APP-TITLE')}`);
  await page.locator('#member-code').fill('7KQ2M-9XD4R');
  await page.getByRole('checkbox').check();
  await button(page, 'F-WEB-MEMBERS-ACCEPT').click();
  await expect(page.locator('.notice.warn')).toHaveText(t('F-WEB-ERROR'));
  await expect(page.locator('#member-code')).not.toHaveAttribute('aria-invalid', 'true');
});

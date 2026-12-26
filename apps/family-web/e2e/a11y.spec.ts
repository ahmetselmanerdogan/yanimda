import { readFileSync } from 'node:fs';

import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

// Görünen metinler katalogdan (packages/messages/tr.json): metin değişince test kendiliğinden uyar. JSON içe
// aktarma Playwright'ın ESM yükleyicisinde içe aktarma özniteliği ister; dosya doğrudan okunur.
const catalog = JSON.parse(
  readFileSync(new URL('../../../packages/messages/tr.json', import.meta.url), 'utf8'),
) as Record<string, { text: string }>;
const t = (code: string) => catalog[code]!.text;

/**
 * T-082 (04 kontrol listesi, web): aile kayıt sihirbazının her adımı ve diğer sayfalar axe ile taranır;
 * ciddi/kritik ihlal 0. Ayrıca klavyeyle gezinme ve 200% yakınlaştırmada yatay kaydırma yok (WCAG 1.4.10).
 */
const PLANS = {
  country: 'TR',
  trialDays: 30,
  kvkkNoticeVersion: 'v1',
  countries: ['TR'],
  legal: { precontract: { version: 'v1', hash: 'a' }, contract: { version: 'v1', hash: 'b' } },
  plans: [
    {
      code: 'STANDARD',
      interval: 'month',
      nameCode: 'F-WEB-PLAN-STANDARD',
      currency: 'TRY',
      amountMinor: 49900,
      placeholder: true,
    },
    {
      code: 'STANDARD_YEARLY',
      interval: 'year',
      nameCode: 'F-WEB-PLAN-STANDARD_YEARLY',
      currency: 'TRY',
      amountMinor: 499000,
      placeholder: true,
    },
  ],
};

async function mockApi(page: Page) {
  await page.route('**/v1/plans**', (r) => r.fulfill({ json: PLANS }));
  await page.route('**/v1/public/support', (r) =>
    r.fulfill({
      json: {
        phone: '+90 212 000 00 00',
        email: 'destek@example.com',
        serviceNumber: '+902120000001',
        kvkkContact: 'kvkk@example.com',
        seller: { name: 'Örnek A.Ş.', mersis: '0000000000000000', address: 'İstanbul' },
      },
    }),
  );
  await page.route('**/v1/signup', (r) =>
    r.fulfill({
      status: 201,
      json: {
        subscriptionId: '01960000-0000-7000-8000-000000000001',
        protectedPersonId: '01960000-0000-7000-8000-000000000002',
        signupToken: 'test-token',
        signupTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        trialEndsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        phoneVerification: 'SENT',
      },
    }),
  );
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

test.beforeEach(async ({ page }) => mockApi(page));

test('kayıt: paket → hesap → korunan kişi ve adres (hatalı gönderim dahil) → telefon kodu', async ({ page }) => {
  await page.goto('/kayit');
  await expect(page.getByRole('button', { name: t('F-WEB-CHOOSE') }).first()).toBeVisible();
  await axe(page);

  await page
    .getByRole('button', { name: t('F-WEB-CHOOSE') })
    .first()
    .click();
  await expect(page.getByLabel(t('F-WEB-FIRST-NAME'), { exact: true })).toBeVisible();
  await axe(page);
  // Tek ülke açıkken ülke seçimi yok.
  await expect(page.getByLabel(t('F-WEB-COUNTRY'))).toHaveCount(0);
  // Boş gönderim: hata iletileri alanlara bağlı ve erişilebilir olmalı.
  await page.getByRole('button', { name: t('F-WEB-CONTINUE') }).click();
  await expect(page.getByLabel(t('F-WEB-EMAIL'))).toHaveAttribute('aria-invalid', 'true');
  await axe(page);
  await page.getByLabel(t('F-WEB-FIRST-NAME'), { exact: true }).fill('Ayşe');
  await page.getByLabel(t('F-WEB-LAST-NAME')).fill('Yılmaz');
  await page.getByLabel(t('F-WEB-EMAIL')).fill('aile@example.com');
  await page.getByLabel(t('F-WEB-PHONE')).fill('05551112233');
  await page.getByRole('button', { name: t('F-WEB-CONTINUE') }).click();

  await expect(page.getByRole('heading', { name: t('F-WEB-ELDER'), level: 2 })).toBeFocused();
  await page.getByRole('button', { name: t('F-WEB-CREATE-ACCOUNT') }).click();
  // Onay kutuları da hatalı işaretlenir ve hata iletisine bağlanır (Field ile aynı).
  for (const cb of await page.getByRole('checkbox').all()) {
    await expect(cb).toHaveAttribute('aria-invalid', 'true');
    const err = page.locator(`#${await cb.getAttribute('aria-describedby')}`);
    await expect(err).toHaveAttribute('role', 'alert');
  }
  await axe(page);
  await page.getByLabel(t('F-WEB-ELDER-NAME')).fill('Fatma');
  await page.getByLabel(t('F-WEB-ELDER-FULL-NAME')).fill('Fatma Yılmaz');
  await page.getByLabel(t('F-WEB-ADDRESS-CITY'), { exact: true }).fill('İstanbul');
  await page.getByLabel(t('F-WEB-ADDRESS-DISTRICT')).fill('Kadıköy');
  await page.getByLabel(t('F-WEB-ADDRESS-LINE')).fill('Moda Cd. No:1 D:4');
  for (const cb of await page.getByRole('checkbox').all()) await cb.check();
  await page.getByRole('button', { name: t('F-WEB-CREATE-ACCOUNT') }).click();
  await expect(page.getByLabel(t('F-WEB-PHONE-CODE'))).toBeVisible();
  // WCAG 2.4.3: adım değişince odak yeni adımın başlığında.
  await expect(page.getByRole('heading', { name: t('F-WEB-PHONE'), level: 2 })).toBeFocused();
  await axe(page);
});

test('klavye: paket seçimi ve form yalnız klavyeyle tamamlanabilir; odak görünür', async ({ page }) => {
  await page.goto('/kayit');
  const choose = page.getByRole('button', { name: t('F-WEB-CHOOSE') }).first();
  await expect(choose).toBeVisible();
  for (let i = 0; i < 20 && !(await choose.evaluate((el) => el === document.activeElement)); i++)
    await page.keyboard.press('Tab');
  await expect(choose).toBeFocused();
  const outline = await choose.evaluate((el) => getComputedStyle(el).outlineStyle + getComputedStyle(el).boxShadow);
  expect(outline).not.toBe('nonenone');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel(t('F-WEB-FIRST-NAME'), { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: t('F-WEB-ACCOUNT'), level: 2 })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel(t('F-WEB-FIRST-NAME'), { exact: true })).toBeFocused();
});

test('KVKK ve hesabım sayfaları', async ({ page }) => {
  await page.goto('/kvkk');
  await axe(page);
  await page.goto('/hesap');
  await axe(page);
  await page.goto('/hesap/davet');
  await expect(page.getByRole('heading', { name: t('F-WEB-MEMBERS-ACCEPT-TITLE') })).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: t('F-WEB-MEMBERS-NO-ACCOUNT') }).click();
  await expect(page.getByRole('button', { name: t('F-WEB-MEMBERS-SIGNUP') })).toBeVisible();
  await axe(page);
});

test('yasal metinler ve "Beni çıkar" sayfası', async ({ page }) => {
  await page.route('**/v1/public/contacts/opt-out', (r) => r.fulfill({ json: { optedOut: true } }));
  for (const path of ['/on-bilgilendirme', '/sozlesme', '/cikar']) {
    await page.goto(path);
    await axe(page);
  }
  await page.goto('about:blank');
  await page.goto('/cikar#k=01960000-0000-7000-8000-000000000001.abc');
  await page.getByRole('button', { name: t('F-WEB-OPTOUT'), exact: true }).click();
  await expect(page.getByText(t('F-WEB-OPTOUT-DONE'))).toBeVisible();
  await axe(page);
});

test('200% yakınlaştırma (320 px genişlik) yatay kaydırma yok', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/kayit');
  await expect(page.getByRole('button', { name: t('F-WEB-CHOOSE') }).first()).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test('ödeme adımı: iki ayrı onay olmadan sipariş gitmez; onaylanan metnin özeti gönderilir', async ({ page }) => {
  const sub = '01960000-0000-7000-8000-000000000001';
  await page.addInitScript(
    (s) => sessionStorage.setItem('yanimda.signup', s),
    JSON.stringify({ subscriptionId: sub, token: 'tok', country: 'TR', phoneVerified: true }),
  );
  let body: unknown;
  await page.route(`**/v1/signup/${sub}/checkout`, (r) => {
    body = r.request().postDataJSON();
    return r.fulfill({ json: { kind: 'embed', html: '<p>form</p>', checkoutRef: 'r' } });
  });
  await page.goto(`/kayit?sub=${sub}`);
  const order = page.getByRole('button', { name: t('F-WEB-PAY-CONFIRM') });
  await order.click();
  for (const cb of await page.getByRole('checkbox').all()) await expect(cb).toHaveAttribute('aria-invalid', 'true');
  expect(body).toBeUndefined();
  await axe(page);
  for (const cb of await page.getByRole('checkbox').all()) await cb.check();
  await page.getByLabel(t('F-WEB-BILLING-CITY'), { exact: true }).fill('İstanbul');
  await page.getByLabel(t('F-WEB-BILLING-ADDRESS'), { exact: true }).fill('Moda Cd. 1');
  await order.click();
  await expect(page.getByText('form', { exact: true })).toBeVisible();
  expect(body).toEqual({
    consents: { precontractHash: 'a', contractHash: 'b' },
    billing: { city: 'İstanbul', address: 'Moda Cd. 1' },
  });
});

test('hesabım: telefon doğrulanmadan ödeme → doğrulama adımı; hesabı kapat → başsağlığı', async ({ page }) => {
  const id = '01960000-0000-7000-8000-000000000002';
  const view = {
    id: 's',
    protectedPersonId: id,
    plan: 'STANDARD',
    countryCode: 'TR',
    status: 'TRIAL',
    effectiveStatus: 'TRIAL',
    protectionActive: true,
    until: null,
    trialEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
    canceledAt: null,
    provider: null,
    paymentMethodOnFile: false,
    renewsAt: null,
    cancelAt: null,
    cancelUndoable: false,
    amountMinor: 49_900,
    currency: 'TRY',
    closed: null as unknown,
  };
  let verified = false;
  await page.addInitScript(
    (s) => sessionStorage.setItem('yanimda.oidc', s),
    JSON.stringify({ at: 'at', until: Date.now() + 600_000, idt: null, rt: null }),
  );
  await page.route('**/v1/protected-persons**', (r) =>
    r.fulfill({ json: { items: [{ id, displayName: 'Fatma', myRole: 'OWNER' }] } }),
  );
  await page.route(`**/v1/protected-persons/${id}/**`, (r) => {
    const path = new URL(r.request().url()).pathname.split(`${id}/`)[1];
    switch (path) {
      case 'subscription':
        return r.fulfill({ json: view });
      case 'subscription/checkout':
        return verified
          ? r.fulfill({ json: { kind: 'embed', html: '<p>form</p>', checkoutRef: 'r' } })
          : r.fulfill({ status: 409, json: { code: 'F-ERR-PHONE-NOT-VERIFIED' } });
      case 'subscription/phone/code':
        return r.fulfill({ status: 202, json: { phoneVerification: 'SENT' } });
      case 'subscription/phone/verify':
        verified = true;
        return r.fulfill({ json: { phoneVerified: true } });
      case 'terminate':
        // OTHER: süren acil olayı bekleyen kapatma; DECEASED: hemen kapanır.
        view.closed = {
          reason: r.request().postDataJSON().reason,
          pending: r.request().postDataJSON().reason === 'OTHER',
          purgeAt: new Date().toISOString(),
        };
        if (r.request().postDataJSON().reason !== 'OTHER') view.status = 'CANCELED';
        return r.fulfill({ status: 204 });
      case 'subscription/restart':
        view.closed = null;
        return r.fulfill({ json: view });
      default:
        return r.fulfill({
          json: { items: [{ id: 'm', role: 'MEMBER', relation: 'Oğlu', createdAt: view.trialEndsAt, isMe: false }] },
        });
    }
  });
  await page.goto(`/hesap?kisi=${id}`);
  const order = page.getByRole('button', { name: t('F-WEB-PAY-CONFIRM') });
  await expect(order).toBeVisible();
  for (const cb of await page.getByRole('checkbox').all()) await cb.check();
  await page.getByLabel(t('F-WEB-BILLING-CITY'), { exact: true }).fill('İstanbul');
  await page.getByLabel(t('F-WEB-BILLING-ADDRESS'), { exact: true }).fill('Moda Cd. 1');
  await page.getByText(t('F-WEB-CLOSE'), { exact: true }).first().click();
  await axe(page);
  await order.click();
  await expect(page.getByText(t('F-ERR-PHONE-NOT-VERIFIED'))).toBeVisible();
  await page.getByRole('button', { name: t('F-WEB-PHONE-SEND') }).click();
  await page.getByLabel(t('F-WEB-PHONE-CODE')).fill('123456');
  await axe(page);
  await page.getByRole('button', { name: t('F-WEB-PHONE-VERIFY'), exact: true }).click();
  await expect(page.getByText(t('F-WEB-PHONE-OK'))).toBeVisible();
  await order.click();
  await expect(page.getByText('form', { exact: true })).toBeVisible();

  await page.getByRole('radio', { name: t('F-WEB-CLOSE-OTHER') }).check();
  await page.getByRole('button', { name: t('F-WEB-CLOSE'), exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: t('F-WEB-CLOSE'), exact: true })
    .click();
  await expect(page.getByText(t('F-WEB-CLOSE-PENDING'))).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: t('F-WEB-CLOSE-UNDO') }).click();
  await expect(page.getByText(t('F-WEB-CLOSE-UNDONE'))).toBeVisible();
  await page.getByText(t('F-WEB-CLOSE'), { exact: true }).first().click();

  await page.getByRole('radio', { name: t('F-WEB-CLOSE-DECEASED') }).check();
  await page.getByRole('button', { name: t('F-WEB-CLOSE'), exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: t('F-WEB-CLOSE'), exact: true })
    .click();
  await expect(page.getByText(t('F-UI-CONDOLENCE'))).toBeVisible();
  // Vefatta başka iş istenmez: ödeme, üyeler, yeniden başlatma yok.
  await expect(order).toHaveCount(0);
  await expect(page.getByRole('button', { name: t('F-WEB-RESTART') })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: t('F-WEB-MEMBERS') })).toHaveCount(0);
  await axe(page);
});

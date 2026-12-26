import { expect, test } from '@playwright/test';

import { dashboard, detail, type Handler, item, NOW, open, passSound } from './mock';

/**
 * Kullanım denetimi (2026-12-26): basılı kalan tuş, yazarken gelen teklif, pencerede odak, geri dönüşü olmayan
 * işlemlerde onay, "veri gelmedi" ile "yok" ayrımı, telefonda görünmeyen hata.
 */
test.beforeEach(() => test.skip(test.info().project.name !== 'masaustu', 'bir kez yeter'));

const step = (n: number, x: Record<string, unknown> = {}) => ({
  n,
  kind: 'CALL_CONTACT',
  target: 'CONTACT',
  contactIndex: n,
  label: 'O-STEP-CONTACT',
  script: 'O-SCRIPT-CONTACT',
  timeoutSec: 25,
  required: true,
  ...x,
});
const chain = (current: number) => ({ procedureVersion: 1, current, steps: [step(1), step(2), step(3)] });
const AVAILABLE: Record<string, Handler> = {
  'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE' } }),
};
const offer = (id: string) => item(id, { type: 'FALL', offerUntil: new Date(Date.now() + 25_000).toISOString() });

test('basılı tutulan sonuç tuşu yalnız bir adıma yazılır', async ({ page }) => {
  const sent: string[] = [];
  let current = 1;
  const result = (n: number): Handler => {
    return () => {
      sent.push(`${n}`);
      current = n + 1;
      return { body: detail('e1', { chain: chain(current) }) };
    };
  };
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1', { chain: chain(current) }) }),
      'POST /v1/events/e1/chain/steps/1/result': result(1),
      'POST /v1/events/e1/chain/steps/2/result': result(2),
    },
    [item('e1')],
  );
  await passSound(page);
  await expect(page.locator('.step-actions')).toBeVisible();
  await page.keyboard.down('2');
  await expect.poll(() => sent).toEqual(['1']);
  for (let i = 0; i < 10; i++) {
    await page.keyboard.down('2'); // işletim sisteminin tuş yinelemesi
    await page.waitForTimeout(40);
  }
  expect(sent).toEqual(['1']);
  await page.keyboard.up('2');
  await page.keyboard.press('2');
  await expect.poll(() => sent).toEqual(['1', '2']);
});

test('arama isteği sürerken basılan sonuç ve 112 yutulmaz; aynı işlem iki kez gitmez', async ({ page }) => {
  const sent: string[] = [];
  const body = () => detail('e1', { chain: chain(1) });
  await open(page, '/', { ...AVAILABLE, 'GET /v1/events/e1': () => ({ body: body() }) }, [item('e1')]);
  let release: () => void = () => undefined;
  const dialing = new Promise<void>((r) => (release = r));
  for (const name of ['call', 'result', 'escalate-112']) {
    await page.route(new RegExp(`/v1/events/e1/.*${name}$`), async (r) => {
      sent.push(name);
      await dialing;
      await r.fulfill({ json: body() });
    });
  }
  await passSound(page);
  await expect(page.locator('.step-actions')).toBeVisible();
  await page.keyboard.press('a');
  await expect.poll(() => sent).toEqual(['call']);
  await page.keyboard.press('2');
  await page.keyboard.press('2');
  await expect.poll(() => sent).toEqual(['call', 'result']);
  await page.keyboard.press('Control+1');
  const dlg = page.getByRole('dialog', { name: "Doğrudan 112'ye aktar" });
  await page.keyboard.press('1');
  await dlg.getByRole('button', { name: /112/ }).click({ timeout: 3000 });
  await expect.poll(() => sent).toEqual(['call', 'result', 'escalate-112']);
  release();
});

test('not yazarken gelen teklif: yazı ve odak kalır, boşluk kabul etmez; yazı bitince teklif açılır', async ({
  page,
}) => {
  const { calls, push } = await open(page, '/', { ...AVAILABLE, 'GET /v1/events/e1': () => ({ body: detail('e1') }) }, [
    item('e1'),
  ]);
  await passSound(page);
  await page
    .getByRole('button', { name: /^Kapat/ })
    .first()
    .click();
  const note = page.getByRole('dialog').getByRole('textbox').first();
  await note.fill('kızı');
  push(offer('e2'));
  const strip = page.getByTestId('offer-pending');
  await expect(strip).toBeVisible();
  await expect(note).toBeFocused();
  await page.keyboard.type(' geldi');
  await expect(note).toHaveValue('kızı geldi');
  expect(calls).not.toContain('POST /v1/events/e2/claim');

  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /^Kabul et/ })).toBeFocused();
  await expect(strip).toHaveCount(0);
  // Kapanış penceresine yazılan, olayın notunda durur.
  await page.locator('.queue-row').first().click();
  await expect(page.locator('.dock').getByRole('textbox')).toHaveValue('kızı geldi');
});

test('pencere odağı içeride tutar, kapanınca açan düğmeye geri verir', async ({ page }) => {
  await open(page, '/', { ...AVAILABLE, 'GET /v1/events/e1': () => ({ body: detail('e1') }) }, [item('e1')]);
  await passSound(page);
  for (const [name, dialog] of [
    [/^Devret/, 'Olayı devret'],
    [/^112'ye aktar/, /112/],
    [/^Kapat/, /apat/],
  ] as const) {
    const opener = page.getByRole('button', { name }).first();
    await opener.click();
    const dlg = page.getByRole('dialog', { name: dialog });
    await expect(dlg).toBeVisible();
    for (const key of ['Shift+Tab', 'Shift+Tab', 'Tab', 'Tab', 'Tab', ...Array<string>(14).fill('Tab')]) {
      await page.keyboard.press(key);
      expect(await dlg.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});

test('atlama gerekçesi başka olaya taşınmaz', async ({ page }) => {
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      'GET /v1/events/e2': () => ({ body: detail('e2') }),
    },
    [item('e1'), item('e2')],
  );
  await passSound(page);
  await page.locator('.queue-row').first().click();
  await expect(page.locator('.step-actions')).toBeVisible();
  await page.keyboard.press('5');
  await page.locator('#skip-reason').fill('numara yurt dışı');
  await page.keyboard.press('Escape');
  await page.locator('.queue-row').nth(1).click();
  await expect(page.locator('.step-actions')).toBeVisible();
  await page.keyboard.press('5');
  await expect(page.locator('#skip-reason')).toHaveValue('');
});

const dispatchView = (x: Record<string, unknown> = {}) => ({
  eventId: 'e1',
  status: 'NOTIFIED',
  open: true,
  notifiedAt: NOW(),
  stages: { NOTIFIED: NOW() },
  caseRef: null,
  etaMin: null,
  hospital: null,
  arrivalMin: null,
  arrivalLate: false,
  hospitalModeSuggestion: null,
  timeline: [],
  ...x,
});

test('112 kaydının iptali onaysız gitmez; onay açıkken kısayollar çalışmaz', async ({ page }) => {
  const sent: unknown[] = [];
  const dispatched = detail('e1', { chain: null });
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: { ...dispatched, event: { ...dispatched.event, state: 'DISPATCH' } } }),
      'GET /v1/events/e1/dispatch': () => ({ body: dispatchView() }),
      'POST /v1/events/e1/dispatch': (b) => {
        sent.push(b);
        return { body: dispatchView({ status: 'CANCELLED', open: false }) };
      },
    },
    [item('e1', { state: 'DISPATCH' })],
  );
  await passSound(page);
  const panel = page.getByTestId('dispatch');
  await panel.locator('summary').click();
  const cancel = panel.getByRole('button', { name: 'İptal', exact: true });
  await cancel.click();
  const dlg = page.getByRole('dialog', { name: '112 süreci' });
  await expect(dlg.getByRole('button', { name: 'Vazgeç' })).toBeFocused();
  await page.keyboard.press('c'); // arkadaki "Kapat" kısayolu
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(cancel).toBeFocused();
  expect(sent).toEqual([]);
  await cancel.click();
  await dlg.getByRole('button', { name: 'Evet, iptal et' }).click();
  await expect.poll(() => sent).toEqual([{ source: 'EMS', status: 'CANCELLED' }]);
});

test('amir panosu: uyarılar alınamazsa "yok" demez; olayı almak ve numara silmek onay ister; hatada numara kalır', async ({
  page,
}) => {
  let alertsUp = false;
  const board = dashboard({ oncall: { phones: 1 } });
  board.operators[1]!.open = [
    { eventId: 'e9', type: 'SOS', priority: 1, state: 'OPERATOR_ASSIGNED', claimedAt: NOW() },
  ] as never;
  const { calls } = await open(
    page,
    '/supervisor',
    {
      ...AVAILABLE,
      'GET /v1/supervisor/dashboard': () => ({ body: board }),
      'GET /v1/supervisor/alerts': () => (alertsUp ? { body: [] } : { status: 500, body: { status: 500 } }),
      'POST /v1/events/e9/unclaim': () => ({ status: 204 }),
      'PUT /v1/supervisor/oncall': () => ({ status: 500, body: { status: 500 } }),
    },
    [],
  );
  const alerts = page.getByTestId('alerts');
  await expect(alerts).toContainText('Veri alınamadı');
  await expect(alerts).not.toContainText('Açık uyarı yok');
  alertsUp = true;
  await alerts.getByRole('button', { name: 'Yeniden dene' }).click();
  await expect(alerts).toContainText('Açık uyarı yok');

  await page.getByRole('button', { name: 'Kuyruğa döndür' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('İkinci Operatör');
  await dlg.getByRole('button', { name: 'Vazgeç' }).click();
  expect(calls.filter((c) => c.startsWith('POST /v1/events/e9'))).toEqual([]);

  const oncall = page.getByTestId('oncall');
  await oncall.getByRole('textbox').fill('0555 111 22 33');
  await oncall.getByRole('button', { name: 'Numarayı sil' }).click();
  await dlg.getByRole('button', { name: 'Vazgeç' }).click();
  expect(calls).not.toContain('PUT /v1/supervisor/oncall');
  await oncall.getByRole('button', { name: 'Kaydet' }).click();
  await expect(page.locator('.error[role="alert"]')).toBeVisible();
  await expect(oncall.getByRole('textbox')).toHaveValue('0555 111 22 33');
});

test('panoda çıkış penceresi Esc ile kapanır', async ({ page }) => {
  await open(page, '/yonetim', { 'GET /v1/queue': () => ({ body: { items: [item('e1')], total: 1 } }) }, []);
  await page.getByRole('button', { name: 'Çıkış' }).click();
  await expect(page.getByRole('dialog', { name: 'Çıkış' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('yönetimde ad soyad aranır; geç gelen eski sonuç yenisini ezmez', async ({ page }) => {
  const asked: (string | null)[] = [];
  await page.addInitScript(() => undefined);
  await open(page, '/yonetim', {}, []);
  await page.route(/\/v1\/admin\/events/, async (r) => {
    const q = new URL(r.request().url()).searchParams.get('q');
    asked.push(q);
    if (q === 'Ay') await new Promise((ok) => setTimeout(ok, 700));
    await r.fulfill({
      json: [
        {
          id: `x-${q}`,
          createdAt: NOW(),
          person: `Sonuç ${q}`,
          priority: 1,
          type: 'SOS',
          state: 'CLOSED',
          isTest: false,
        },
      ],
    });
  });
  await page.getByRole('button', { name: 'Olaylar' }).click();
  const box = page.getByRole('searchbox');
  await box.pressSequentially('Ay');
  await box.pressSequentially('şe Yılmaz');
  await expect(box).toHaveValue('Ayşe Yılmaz');
  await expect(page.getByText('Sonuç Ayşe Yılmaz')).toBeVisible();
  await page.waitForTimeout(900);
  await expect(page.getByText('Sonuç Ayşe Yılmaz')).toBeVisible();
  expect(asked.at(-1)).toBe('Ayşe Yılmaz');
});

test('telefonda kuyruk açıkken reddedilen mola görünür', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'PUT /v1/operators/me/status': () => ({ status: 409, body: { status: 409, code: 'O-ERR-LAST-OPERATOR' } }),
      'POST /v1/operators/me/status': () => ({ status: 409, body: { status: 409, code: 'O-ERR-LAST-OPERATOR' } }),
    },
    [],
  );
  await passSound(page);
  await page.getByRole('button', { name: 'Molada' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByRole('radio').first().check();
  await dlg.locator('button[type="submit"]').click();
  await expect(
    page
      .locator('[role="alert"]')
      .filter({ hasText: /müsait/i })
      .first(),
  ).toBeVisible();
});

test('kapsama rozeti: yeşil yalnız tam korumada, kolye ve telefon kehribar, gece mavi', async ({ page }) => {
  let level = 'FULL';
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      'GET /v1/protected-persons/p1/coverage': () => ({
        body: {
          level,
          since: null,
          reasons: [],
          capabilities: { sos: true, fall: level === 'FULL', voice: true, location: true },
          devices: [],
        },
      }),
    },
    [item('e1')],
  );
  await passSound(page);
  const token = (name: string) =>
    page.evaluate((n) => {
      const probe = document.createElement('i');
      probe.style.color = `var(${n})`;
      document.body.append(probe);
      const rgb = getComputedStyle(probe).color;
      probe.remove();
      return rgb;
    }, name);
  const badge = page.getByTestId('coverage-level');
  for (const [next, text, ink] of [
    ['FULL', 'Tam', '--ok'],
    ['BASIC', 'Temel', '--attention'],
    ['PHONE_ONLY', 'Yalnız telefon', '--attention'],
    ['NIGHT', 'Gece', '--action'],
  ] as const) {
    level = next;
    await page.reload();
    await expect(badge).toHaveText(`Kapsama: ${text}`);
    await expect(badge).toHaveCSS('color', await token(ink));
    await expect(badge).toHaveCSS('border-top-color', await token(ink));
  }
});

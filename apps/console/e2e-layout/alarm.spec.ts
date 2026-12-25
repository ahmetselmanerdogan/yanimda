import { expect, type Page, test } from '@playwright/test';

import { detail, type Handler, item, open, passSound } from './mock';

/**
 * T-108 inceleme düzeltmeleri, konsolun tamamında ve sahte saatle: alarm sesleri (çalınan tonlar kaydedilir), sahipsiz
 * bırakma, çıkış denetimi, eski API'ye giden adım sonucu, kapanış özeti, hoparlör testi molası.
 */
const SOS_TONE = 988;
const DEADLINE_TONE = 440;
const AVAILABLE: Record<string, Handler> = {
  'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE' } }),
};
const step112 = (x: Record<string, unknown> = {}) => ({
  procedureVersion: 1,
  current: 1,
  steps: [
    {
      n: 1,
      kind: 'CALL_112',
      target: 'EMERGENCY',
      label: 'O-STEP-112',
      script: 'O-SCRIPT-112',
      timeoutSec: 0,
      required: true,
      ...x,
    },
  ],
});
const withState = (id: string, state: string, x: Record<string, unknown> = {}) => {
  const d = detail(id, x);
  return { ...d, event: { ...d.event, state } };
};

/** Ses donanımı yerine: çalınan tonların frekansları. */
const recordTones = (page: Page) =>
  page.addInitScript(() => {
    const tones: number[] = [];
    Object.assign(window, { tones });
    const gain = { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined };
    window.AudioContext = class {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = async () => undefined;
      createGain = () => ({ gain, connect: (x: unknown) => x });
      createOscillator() {
        const frequency = { value: 0 };
        return {
          frequency,
          connect: (x: unknown) => x,
          start: () => void tones.push(frequency.value),
          stop: () => undefined,
        };
      }
    } as unknown as typeof AudioContext;
  });
const takeTones = (page: Page) => page.evaluate(() => (window as unknown as { tones: number[] }).tones.splice(0));

/** Saat saniye saniye ilerler: aradaki her çizim gerçekten yapılsın (tek sıçramada tekrarlar birleşirdi). */
async function pass(page: Page, sec: number) {
  for (let i = 0; i < sec; i++) {
    await page.clock.runFor(1_000);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  }
}

test.beforeEach(async ({ page }) => {
  test.skip(test.info().project.name !== 'masaustu', 'bir kez yeter');
  await page.clock.install({ time: Date.now() });
  await recordTones(page);
});

test('görüşme sürerken 112 sınırı hemen duyulur; o çalarken gelen yeni SOS ayrı tonla sürer', async ({ page }) => {
  const deadline = { call112DeadlineAt: new Date(Date.now() + 20_000).toISOString() };
  const { push, errors } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      // Masa hattından 112 ile konuşuyor: tekrarlar 30 sn'de bir ve kısık.
      'GET /v1/events/e1': () => ({
        body: withState('e1', 'CONFIRMED_EMERGENCY', { chain: step112({ calledAt: new Date().toISOString() }) }),
      }),
    },
    [item('e1', { state: 'CONFIRMED_EMERGENCY', ...deadline })],
  );
  await passSound(page);
  await expect(page.locator('.step.current')).toBeVisible();
  await takeTones(page);
  await pass(page, 5);
  expect(await takeTones(page)).toEqual([]);

  await pass(page, 20);
  await expect(page.locator('.queue-row')).toHaveClass(/deadline-passed/);
  expect(await takeTones(page)).toContain(DEADLINE_TONE);

  push(item('e2', { state: 'OPERATOR_QUEUE', lockedBy: null, lockUntil: null }));
  await expect(page.locator('.queue-row')).toHaveCount(2);
  await expect.poll(() => takeTones(page)).toContain(SOS_TONE);
  await pass(page, 35);
  const later = await takeTones(page);
  expect(later).toContain(SOS_TONE);
  expect(later).toContain(DEADLINE_TONE);
  expect(errors).toEqual([]);
});

test('teyitli olay sahipsiz bırakılınca öteki konsolda çalar ve satır "Sahipsiz" der', async ({ page }) => {
  const held = item('e1', { state: 'CONFIRMED_EMERGENCY', lockedBy: 'op-2' });
  const { push, errors } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => {
        const d = withState('e1', 'CONFIRMED_EMERGENCY', { chain: step112() });
        return { body: { ...d, event: { ...d.event, operatorId: undefined } } };
      },
    },
    [held],
  );
  await passSound(page);
  await takeTones(page);
  await pass(page, 10);
  expect(await takeTones(page)).toEqual([]);

  push({ ...held, lockedBy: null, lockUntil: null });
  await expect(page.locator('.flash-text')).toHaveText('Sahipsiz kalan olay: SOS');
  await expect(page.locator('.queue-row')).toContainText('Sahipsiz');
  await expect(page.locator('.claim')).toContainText('Bu olay sahipsiz');
  await expect.poll(() => takeTones(page)).toContain(SOS_TONE);
  await pass(page, 8);
  expect(await takeTones(page)).toContain(SOS_TONE);
  expect(errors).toEqual([]);
});

test('112 süreci başlamış olay: devirde ve çıkışta sahipsiz kalacağı seçilmeden bırakılamaz', async ({ page }) => {
  const handed: unknown[] = [];
  const e1 = item('e1', { state: 'DISPATCH' });
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: withState('e1', 'DISPATCH', { chain: null }) }),
      'GET /v1/queue': () => ({ body: { items: [e1], total: 1 } }),
      'POST /v1/events/e1/handover': (b) => {
        handed.push(b);
        return { status: 204 };
      },
    },
    [e1],
  );
  await passSound(page);
  await page.getByRole('button', { name: /^Devret/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı devret' });
  await dlg.getByRole('textbox').fill('ambulans yolda');
  await expect(dlg.getByRole('button', { name: 'Devret' })).toBeDisabled();
  await expect(dlg).toContainText('Bu olay kuyruğa dönmez');
  await dlg.getByRole('combobox').selectOption({ label: 'Sahipsiz bırak' });
  await expect(dlg.getByRole('button', { name: 'Devret' })).toBeEnabled();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Çıkış' }).click();
  const out = page.getByRole('dialog', { name: 'Çıkış' });
  await out.getByRole('textbox').fill('vardiya bitti');
  await expect(out.getByRole('button', { name: 'Sahipsiz bırak ve çık' })).toBeDisabled();
  await out.getByRole('checkbox').check();
  await out.getByRole('button', { name: 'Sahipsiz bırak ve çık' }).click();
  await expect.poll(() => handed).toEqual([{ toOperatorId: null, note: 'vardiya bitti' }]);
});

test('yönetim panelinden de elde olay varken çıkılmaz', async ({ page }) => {
  await open(page, '/yonetim', { 'GET /v1/queue': () => ({ body: { items: [item('e1')], total: 1 } }) }, []);
  await page.getByRole('button', { name: 'Çıkış' }).click();
  await expect(page.getByRole('dialog', { name: 'Çıkış' })).toContainText('Deneme Kişisi');
  await expect(page.getByRole('button', { name: 'Giriş yap' })).toHaveCount(0);
});

test('eski API: yanında olmayan yakının "iyi"si teyit olarak gitmez; ulaşılamadı kapanışında özet uydurulmaz', async ({
  page,
}) => {
  let result: unknown;
  let closed: unknown;
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      'POST /v1/events/e1/chain/steps/1/result': (b) => {
        result = b;
        return { body: detail('e1') };
      },
      'POST /v1/events/e1/close': (b) => {
        closed = b;
        return { status: 204 };
      },
    },
    [item('e1')],
  );
  await passSound(page);
  await page.keyboard.press('1');
  await expect(page.getByRole('group', { name: 'Ulaşıldı. Kişinin durumu?' })).toBeVisible();
  await page.keyboard.press('h');
  await page.keyboard.press('1');
  await expect.poll(() => result).toEqual({ result: 'REACHED', withPerson: false });

  await page.getByRole('button', { name: /^Kapat/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı kapat' });
  await dlg.getByRole('radio', { name: 'Ulaşılamadı' }).check();
  await expect(dlg.getByLabel('Aileye özet')).toHaveValue('');
  await dlg.getByRole('button', { name: 'Kapat' }).click();
  await expect.poll(() => closed).toBeTruthy();
  expect(closed).not.toHaveProperty('familySummary');
});

test('istenen olay kuyruk kopyasında yok ama açık: "açık değil" denmez, gelince seçilir', async ({ page }) => {
  const { push } = await open(
    page,
    '/konsol?event=e2',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      'GET /v1/events/e2': () => ({ body: withState('e2', 'OPERATOR_QUEUE') }),
    },
    [item('e1')],
  );
  await passSound(page);
  await pass(page, 3);
  await expect(page.locator('.flash-text')).not.toHaveText('Bu olay artık açık değil.');
  push(item('e2', { state: 'OPERATOR_QUEUE', lockedBy: null }));
  await expect(page.locator('.queue-row[data-event-id="e2"]')).toHaveClass(/active/);
  await expect(page).toHaveURL(/\/konsol$/);
});

for (const last of [false, true])
  test(`hoparlör testi yapılmadı: 30 sn sonra ${last ? 'son müsait operatör Müsait kalır' : 'mola'}`, async ({
    page,
  }) => {
    const asked: unknown[] = [];
    await open(
      page,
      '/',
      {
        // Durum 30 sn'de bir yeniden okunur: sunucu gibi, molaya alınınca mola döner.
        'GET /v1/operators/me': () => ({
          body: { subject: 'op-1', status: asked.length && !last ? 'BREAK' : 'AVAILABLE' },
        }),
        'PUT /v1/operators/me/status': (b) => {
          asked.push(b);
          return last
            ? { status: 409, body: { status: 409, code: 'O-ERR-LAST-OPERATOR', detail: 'x' } }
            : { body: { subject: 'op-1', status: 'BREAK' } };
        },
      },
      [],
    );
    const mine = page.getByRole('group', { name: 'Durumum' });
    await expect(mine.getByRole('button', { name: 'Müsait' })).toHaveAttribute('aria-pressed', 'true');
    await pass(page, 20);
    expect(asked).toEqual([]);
    await pass(page, 12);
    await expect.poll(() => asked).toEqual([{ status: 'BREAK', reason: 'TECH' }]);
    await expect(mine.getByRole('button', { name: last ? 'Müsait' : 'Molada' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    if (!last) await expect(page.locator('.flash-text')).toContainText('molaya alındınız');
  });

import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

import { dashboard, detail, type Handler, item, NOW, open, passSound } from './mock';

/**
 * T-102 / T-104 / T-106 / T-108 bağlama: olayı olmayan alarm, kapanış gerekçesi, acil teyitli olayın kuyruğa dönüşü,
 * devir hedefleri, aileye ulaşmayan bildirim, 409 metinleri. Gerçek konsol, taklit API.
 */
const AVAILABLE: Record<string, Handler> = {
  'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE' } }),
};
const axe = async (page: Page) => {
  const r = await new AxeBuilder({ page }).analyze();
  expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? '')).map((v) => v.id)).toEqual([]);
};
const withEvent = (id: string, ev: Record<string, unknown>, x: Record<string, unknown> = {}) => {
  const d = detail(id, x);
  return { ...d, event: { ...d.event, ...ev } };
};

test.beforeEach(() => test.skip(test.info().project.name !== 'masaustu', 'bir kez yeter'));

test('olayı açılamamış alarm: amir kişiyi görür, olayı açar ve konsolda aranacak olaya gelir', async ({ page }) => {
  let manual: unknown;
  let acked = 0;
  const alert = { eventId: null, operatorId: null, at: NOW(), ackedAt: null, ackedBy: null };
  const { calls, push, errors } = await open(
    page,
    '/supervisor',
    {
      ...AVAILABLE,
      'GET /v1/supervisor/dashboard': () => ({ body: dashboard() }),
      'GET /v1/supervisor/alerts': () => ({
        body: [
          {
            ...alert,
            id: 'a1',
            code: 'O-ALARM-NO-EVENT',
            eventType: 'FALL',
            protectedPersonId: 'p1',
            personName: 'Deneme Kişisi',
          },
          { ...alert, id: 'a2', code: 'O-ALARM-NO-EVENT', eventType: 'SOS', protectedPersonId: 'p2', personName: null },
          { ...alert, id: 'a3', code: 'O-INBOUND-AMBIGUOUS-LOST', eventType: 'SYSTEM' },
          { ...alert, id: 'a4', code: 'O-ENROLL-LIMIT', eventType: 'SYSTEM' },
        ],
      }),
      'POST /v1/events/manual': (b) => {
        manual = b;
        return { status: 201, body: { eventId: 'e9' } };
      },
      'POST /v1/supervisor/alerts/a1/ack': () => {
        acked++;
        return { status: 204 };
      },
      'GET /v1/events/e9': () => ({ body: detail('e9') }),
      'GET /v1/telephony/inbound/missed': () => ({ body: { items: [{ id: 'm1', at: NOW(), waitedSec: 40 }] } }),
    },
    [],
  );
  const row = (n: number) => page.getByTestId('alerts').getByRole('listitem').nth(n);
  await expect(row(0)).toContainText('Kişi: Deneme Kişisi');
  await expect(row(1)).toContainText('Kişinin adı ve aranacak numaralar olay açılınca görünür.');
  await expect(row(0).getByRole('button', { name: 'Olayı aç' })).toHaveCount(0);
  expect(calls.filter((c) => c.includes('/protected-persons/'))).toEqual([]);
  await expect(row(3)).toHaveClass(/warn/);
  await axe(page);

  await row(2).getByRole('button', { name: 'Cevapsız aramalar' }).click();
  await expect(page.getByRole('dialog', { name: 'Cevapsız aramalar' })).toContainText('0:40 bekledi');
  await expect(page).toHaveURL(/\/konsol$/);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Amir panosu' }).click();
  await row(0).getByRole('button', { name: 'Olay aç ve ara' }).click();
  await expect
    .poll(() => manual)
    .toEqual({
      personId: 'p1',
      type: 'FALL',
      reason: 'Alarm geldi ama olay açılamadı; amir uyarısından açıldı',
    });
  await expect.poll(() => acked).toBe(1);
  await expect(page.getByTestId('alerts')).toHaveCount(0);
  push(item('e9', { type: 'FALL' }));
  await expect(page.locator('.queue-row[data-event-id="e9"]')).toHaveClass(/active/);
  await expect(page.locator('.step.current')).toBeVisible();
  expect(errors).toEqual([]);
});

test('kapanış gerekçesi: baştan zorunlu ve nedeni yazılı; sunucu isterse alan işaretlenir, pencere kapanmaz', async ({
  page,
}) => {
  const bodies: Record<string, unknown>[] = [];
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1') }),
      // Öncelik konsolun bildiğinden yüksek: gerekçeyi ilk sunucu ister.
      'GET /v1/events/e2': () => ({ body: withEvent('e2', { priority: 3, type: 'WATCH_OFF' }) }),
      'POST /v1/events/e2/close': (b) => {
        bodies.push(b as Record<string, unknown>);
        return (b as { note?: string }).note
          ? { status: 204 }
          : { status: 400, body: { status: 400, code: 'O-ERR-CLOSE-REASON', detail: 'x' } };
      },
    },
    [item('e1'), item('e2', { priority: 3, type: 'WATCH_OFF' })],
  );
  await passSound(page);
  await page.getByRole('button', { name: /^Kapat/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı kapat' });
  await dlg.getByRole('radio', { name: 'Yanlış alarm' }).check();
  const reason = dlg.getByLabel('Gerekçe (zorunlu): kişinin kendisiyle görüşülmedi');
  await expect(reason).toHaveAccessibleDescription(/İyi olduğunu nereden bildiğinizi yazın/);
  await expect(dlg.getByRole('button', { name: 'Kapat' })).toBeDisabled();
  // Sunucunun kabul ettiği özet seçilebilir ama görüşülmeden kendiliğinden seçilmez.
  await expect(dlg.getByLabel('Aileye özet')).toHaveValue('');
  await expect(dlg.getByLabel('Aileye özet').locator('option')).toHaveCount(2);
  await axe(page);
  await page.keyboard.press('Escape');

  await page.locator('.queue-row[data-event-id="e2"]').click();
  await page.getByRole('button', { name: /^Kapat/ }).click();
  await dlg.getByRole('radio', { name: 'Yanlış alarm' }).check();
  await dlg.getByRole('button', { name: 'Kapat' }).click();
  await expect(dlg.getByRole('alert')).toContainText('İyi olduğunu nereden bildiğinizi yazın.');
  await expect(reason).toHaveAttribute('aria-invalid', 'true');
  await expect(reason).toBeFocused();
  await expect(dlg.getByRole('button', { name: 'Kapat' })).toBeDisabled();
  await axe(page);
  await reason.fill('komşusu gördü, iyi');
  await dlg.getByRole('button', { name: 'Kapat' }).click();
  await expect(dlg).toHaveCount(0);
  expect(bodies.map((b) => b.note)).toEqual([undefined, 'komşusu gördü, iyi']);
});

test('acil teyitli olay: kuyruğun başına devredilir, satırda ve kartta yazar; hedefler yeni uçtan', async ({
  page,
}) => {
  let handed: unknown;
  let state: Record<string, unknown> = { state: 'CONFIRMED_EMERGENCY', operatorId: 'op-1' };
  const { calls, push, errors } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: withEvent('e1', state) }),
      'GET /v1/operators/available': () => ({
        body: {
          items: [{ subject: 'op-2', name: 'İkinci Operatör', openEvents: 0 }],
        },
      }),
      'POST /v1/events/e1/handover': (b) => {
        handed = b;
        return { status: 204 };
      },
    },
    // Yardım istediği için öne alınan olay da kuyruğun başında: "acil teyitli" denmemeli.
    [
      item('e1', { state: 'CONFIRMED_EMERGENCY', emergencyConfirmed: true }),
      item('e2', { state: 'OPERATOR_QUEUE', lockedBy: null, lockUntil: null, headOfQueue: true }),
      item('e3', { state: 'OPERATOR_QUEUE', lockedBy: null, lockUntil: null, headOfQueue: true }),
    ],
  );
  await passSound(page);
  await page.locator('.queue-row[data-event-id="e1"]').click();
  await page.getByRole('button', { name: /^Devret/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı devret' });
  await expect(dlg).toContainText('Acil teyitli olay kuyruğun en başına döner.');
  await expect(dlg.getByRole('option')).toHaveText(['Kuyruğa bırak', 'İkinci Operatör · 0 açık olay']);
  await axe(page);
  await dlg.getByRole('textbox').fill('vardiya bitti');
  await dlg.getByRole('button', { name: 'Devret' }).click();
  await expect.poll(() => handed).toEqual({ toOperatorId: null, note: 'vardiya bitti' });

  state = { state: 'OPERATOR_QUEUE', operatorId: undefined };
  push(
    item('e1', {
      state: 'OPERATOR_QUEUE',
      lockedBy: null,
      lockUntil: null,
      headOfQueue: true,
      emergencyConfirmed: true,
    }),
  );
  await expect(page.locator('.flash-text')).toHaveText('Acil teyitli olay kuyruğa döndü: SOS. Hemen üstlenin.');
  await expect(page.locator('.queue-row[data-event-id="e1"]')).toContainText('Acil teyitli');
  await expect(page.locator('.queue-row[data-event-id="e2"]')).not.toContainText('Acil teyitli');
  expect(calls).not.toContain('GET /v1/events/e3'); // hiç seçilmedi: satır için ayrıntı çekilmez
  await expect(page.getByTestId('emergency-waits')).toHaveText('ACİL TEYİTLİ: 112 henüz aranmadı');
  await axe(page);
  expect(errors).toEqual([]);
});

test('aileye ulaşmayan bildirim ve "yardım istedi" notu canlı gelir; geç teslimde kalkar', async ({ page }) => {
  let ev: Record<string, unknown> = { type: 'WATCH_OFF', priority: 3, familyUnreachableAt: null };
  const { calls, push } = await open(
    page,
    '/',
    { ...AVAILABLE, 'GET /v1/events/e1': () => ({ body: withEvent('e1', ev) }) },
    [item('e1', ev)],
  );
  await passSound(page);
  const note = page.getByTestId('event-note');
  await expect(page.locator('.step.current')).toBeVisible();
  await expect(note).toHaveCount(0);
  const change = (x: Record<string, unknown>, alarm?: string) => {
    ev = { ...ev, ...x };
    push(item('e1', ev), alarm);
  };
  change({ familyUnreachableAt: NOW() });
  await expect(note).toHaveText('Aileye bildirim ulaşmadı. Yakınları telefonla arayın.');
  change({ familyUnreachableAt: null });
  await expect(note).toHaveCount(0);

  change({ priority: 1, headOfQueue: true, notes: [{ code: 'O-NOTE-HELP-ASKED', at: NOW() }] }, 'HELP_ASKED');
  await expect(page.locator('.flash-text')).toHaveText('Kişi otomatik aramada yardım istedi: Saat takılı değil');
  await expect(note).toHaveText('Kişi otomatik aramada yardım istedi.');
  const n = calls.filter((c) => c === 'GET /v1/events/e1').length;
  await page.waitForTimeout(500);
  expect(calls.filter((c) => c === 'GET /v1/events/e1')).toHaveLength(n); // değişiklik yoksa yenileme de yok
});

test('hareketsizlikte ulaşılamadı: "112 arandı mı" sorulur; görüşüldüyse gerekçe istenmez', async ({ page }) => {
  let reached = false;
  let closed: unknown;
  const ev = { type: 'INACTIVITY', priority: 2 };
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: withEvent('e1', ev, { personReached: reached }) }),
      'POST /v1/events/e1/close': (b) => {
        closed = b;
        return { status: 204 };
      },
    },
    [item('e1', ev)],
  );
  await passSound(page);
  await expect(page.locator('.step.current')).toBeVisible();
  reached = true; // kişi bu arada kendisi aradı: pencere açılınca yeniden okunur
  await page.getByRole('button', { name: /^Kapat/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı kapat' });
  await dlg.getByRole('radio', { name: 'Yanlış alarm' }).check();
  await expect(dlg.getByLabel('Gerekçe (zorunlu): kişinin kendisiyle görüşülmedi')).toHaveCount(0);
  await expect(dlg.getByRole('button', { name: 'Kapat' })).toBeEnabled();
  await dlg.getByRole('radio', { name: 'Ulaşılamadı' }).check();
  await dlg.getByRole('checkbox', { name: /112 zincir dışında arandı/ }).check();
  await dlg.getByRole('button', { name: 'Kapat' }).click();
  await expect.poll(() => closed).toMatchObject({ outcome: 'UNREACHABLE', notified112: true });
});

test('iki teklif kaçıran operatör: bant ve çözümü; panoda işaret', async ({ page }) => {
  let silent = true;
  const { errors } = await open(
    page,
    '/',
    {
      'GET /v1/operators/me': () => ({ body: { subject: 'op-1', status: 'AVAILABLE', notResponding: silent } }),
      'PUT /v1/operators/me/status': () => {
        silent = false;
        return { body: { subject: 'op-1', status: 'AVAILABLE', statusAt: NOW() } };
      },
      'GET /v1/supervisor/dashboard': () => {
        const d = dashboard();
        return { body: { ...d, operators: d.operators.map((o, i) => ({ ...o, notResponding: i === 1 })) } };
      },
    },
    [],
  );
  await passSound(page);
  const banner = page.getByTestId('banner-not-responding');
  await expect(banner).toContainText('İki teklifi kaçırdınız; müsait sayılmıyorsunuz.');
  await axe(page);
  await banner.getByRole('button', { name: 'Müsait' }).click();
  await expect(banner).toHaveCount(0);

  await page.getByRole('button', { name: 'Amir panosu' }).click();
  const card = (id: string) => page.locator(`[data-testid="operator-card"][data-subject="${id}"]`);
  await expect(card('op-2')).toContainText('Yanıt vermiyor: iki teklif kaçırdı');
  await expect(card('op-1').getByTestId('not-responding')).toHaveCount(0);
  await axe(page);
  expect(errors).toEqual([]);
});

test('409: açık acil olay varken mola ve süren aramada "geri aç" ne yapılacağını söyler', async ({ page }) => {
  const refuse = (code: string) => ({ status: 409, body: { status: 409, code, detail: 'x' } });
  const chain = detail('e1').chain;
  const steps = [
    { ...chain.steps[0], n: 1, result: 'SKIPPED', reason: 'O-SKIP-OUT-OF-HOURS' },
    { ...chain.steps[0], n: 2 },
  ];
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: detail('e1', { chain: { ...chain, current: 2, steps } }) }),
      'PUT /v1/operators/me/status': () => refuse('O-ERR-OPEN-URGENT'),
      'POST /v1/events/e1/chain/steps/1/reopen': () => refuse('O-ERR-CALL-IN-PROGRESS'),
    },
    [item('e1')],
  );
  await passSound(page);
  await page.getByRole('group', { name: 'Durumum' }).getByRole('button', { name: 'Molada' }).click();
  const brk = page.getByRole('dialog', { name: 'Mola nedeni' });
  await brk.getByRole('radio').first().check();
  await brk.getByRole('button', { name: 'Molaya çık' }).click();
  const error = page.locator('.center > .error');
  await expect(error).toHaveText('Açık acil olay var. Önce devredin ya da kuyruğa bırakın.');

  await page.getByRole('button', { name: 'Adımı geri aç' }).click();
  const form = page.locator('form.reopen');
  await form.getByRole('textbox').fill('şimdi evde');
  await form.getByRole('button', { name: 'Adımı geri aç' }).click();
  await expect(error).toHaveText('Önce süren aramayı bitirin.');
});

test('numara birden çok kişide kayıtlı: geri aramada adaylar listelenir, seçilince olay açılır', async ({ page }) => {
  const searched: unknown[] = [];
  let manual: unknown;
  const { push, errors } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/telephony/inbound/missed': () => ({ body: { items: [{ id: 'm1', at: NOW(), waitedSec: 40 }] } }),
      'POST /v1/telephony/inbound/m1/callback': () => ({ status: 202 }),
      'POST /v1/operator/persons/search': (b) => {
        searched.push(b);
        const hit = (personId: string, name: string) => ({ personId, name, district: 'Deneme', phoneMasked: null });
        return { body: { items: [hit('p1', 'Birinci Kişi'), hit('p2', 'İkinci Kişi')] } };
      },
      'POST /v1/events/manual': (b) => {
        manual = b;
        return { status: 201, body: { eventId: 'e9' } };
      },
      'GET /v1/events/e9': () => ({ body: detail('e9') }),
    },
    [],
  );
  await passSound(page);
  await page.getByTestId('missed-calls').click();
  await page.getByRole('button', { name: 'Geri ara' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Kişi ara' }).click();
  const list = page.getByRole('group', { name: 'Numara bu kişilerde kayıtlı. Arayan hangisi?' });
  await expect(list.getByRole('button')).toHaveText(['Birinci Kişi · Deneme', 'İkinci Kişi · Deneme']);
  expect(searched).toContainEqual({ inboundId: 'm1' }); // `q` yok: aday listesi
  await axe(page);
  await list.getByRole('button', { name: /İkinci Kişi/ }).click();
  await expect(page.getByRole('textbox')).toHaveValue('Gelen arama; kişiyi arayan söyledi');
  await page.getByRole('button', { name: 'Olay aç' }).click();
  await expect
    .poll(() => manual)
    .toEqual({ personId: 'p2', type: 'SOS', reason: 'Gelen arama; kişiyi arayan söyledi' });
  push(item('e9'));
  await expect(page.locator('.queue-row[data-event-id="e9"]')).toHaveClass(/active/);
  expect(errors).toEqual([]);
});

test('T-113 yavaş ayrıntı yanıtı üstlenmenin sonucunu ezmez: hemen basılan Ctrl+1 kaybolmaz', async ({ page }) => {
  let state = 'OPERATOR_QUEUE';
  let gets = 0;
  let release = () => undefined as void;
  const slow = new Promise<void>((r) => (release = r));
  const view = () => ({ body: withEvent('e1', { state, operatorId: state === 'OPERATOR_QUEUE' ? null : 'op-1' }) });
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ ...view(), ...(state === 'OPERATOR_QUEUE' ? { hold: slow } : {}), n: ++gets }),
      'POST /v1/events/e1/claim': () => {
        state = 'OPERATOR_ASSIGNED';
        return view();
      },
    },
    [item('e1', { state: 'OPERATOR_QUEUE', lockedBy: null, lockUntil: null })],
  );
  await passSound(page);
  await page.locator('.queue-row').click();
  await expect.poll(() => gets).toBeGreaterThan(0);
  await page.locator('main').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Enter');
  await expect(page.locator('.state')).toHaveText('Üstlenildi');
  release();
  await page.waitForTimeout(500); // eski yanıt geldi
  await expect(page.locator('.state')).toHaveText('Üstlenildi');
  await page.keyboard.press('Control+1');
  await expect(page.getByRole('dialog', { name: "Doğrudan 112'ye aktar" })).toBeVisible();
});

test('T-113 kapanış: pencere açıkken gelen alarm ve sunucunun reddi seçimi siler; görülen kaynak sayısı gider', async ({
  page,
}) => {
  const bodies: Record<string, unknown>[] = [];
  let sources = ['s1'];
  const { push, errors } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: withEvent('e1', { sourceSignalIds: sources }) }),
      'POST /v1/events/e1/close': (b) => {
        const body = b as { seenSources?: number };
        bodies.push(body);
        if (bodies.length === 1) sources = [...sources, 's3']; // istek yoldayken gelen SOS
        return (body.seenSources ?? 0) < sources.length
          ? { status: 409, body: { status: 409, code: 'O-ERR-NEW-ALARM-SINCE', detail: 'x' } }
          : { status: 204 };
      },
    },
    [item('e1')],
  );
  await passSound(page);
  await expect(page.locator('.step.current')).toBeVisible();
  await page.getByRole('button', { name: /^Kapat/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı kapat' });
  const outcome = dlg.getByRole('radio', { name: 'Yanlış alarm' });
  const submit = dlg.getByRole('button', { name: 'Kapat' });
  const notice = dlg.getByTestId('close-new-alarm');
  await outcome.check();
  await dlg.locator('#close-note').fill('komşusu gördü');
  await expect(submit).toBeEnabled();
  await expect(notice).toHaveCount(0);

  // 1. Alarm canlı gelir: seçim silinir, yazılan not ve odak kalır (boşluk tuşu sonuç seçmesin).
  sources = ['s1', 's2'];
  push(item('e1', { repeatCount: 1 }), 'SOS');
  await expect(notice).toHaveText('Bu pencere açıkken yeni alarm geldi: SOS. Sonucu yeniden seçin.');
  await expect(outcome).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await expect(dlg.locator('#close-note')).toHaveValue('komşusu gördü');
  await expect(dlg.locator('#close-note')).toBeFocused();
  await expect(page.locator('.queue-row')).toContainText('Yinelenen alarm: 1');
  await axe(page);
  await page.waitForTimeout(300); // yenilenen ayrıntı da geldi

  // 2. Alarm istek yoldayken gelir, canlı mesaj ulaşmaz: sunucu reddeder, pencere açık kalır.
  await outcome.check();
  await submit.click();
  await expect(notice).toHaveText('Bu sırada yeni alarm geldi, olay kapatılmadı. Yeni alarma bakın, sonra kapatın.');
  await expect(outcome).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await page.waitForTimeout(300);

  // 3. Operatör yeniden karar verir.
  await outcome.check();
  await submit.click();
  await expect(dlg).toHaveCount(0);
  expect(bodies.map((b) => [b.outcome, b.seenSources, b.note])).toEqual([
    ['FALSE_ALARM', 2, 'komşusu gördü'],
    ['FALSE_ALARM', 3, 'komşusu gördü'],
  ]);
  expect(errors).toEqual([]);
});

test('T-113 kapanış: pencere açılırken ekranda olmayan alarm öğrenilir; başka olayın alarmı seçimi silmez', async ({
  page,
}) => {
  let sources = ['s1'];
  const { push } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: withEvent('e1', { sourceSignalIds: sources }) }),
    },
    [item('e1'), item('e2', { state: 'OPERATOR_QUEUE', lockedBy: null, lockUntil: null })],
  );
  await passSound(page);
  await page.locator('.queue-row[data-event-id="e1"]').click();
  await expect(page.locator('.step.current')).toBeVisible();
  sources = ['s1', 's2']; // canlı mesaj kayboldu
  await page.getByRole('button', { name: /^Kapat/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Olayı kapat' });
  await expect(dlg.getByTestId('close-new-alarm')).toHaveText(
    'Bu pencere açıkken olaya yeni sinyal eklendi. Sonucu yeniden seçin.',
  );
  const outcome = dlg.getByRole('radio', { name: 'Ulaşılamadı' });
  await outcome.check();
  push(item('e2', { state: 'OPERATOR_QUEUE', lockedBy: null, lockUntil: null, repeatCount: 1 }), 'SOS');
  await expect(page.locator('.queue-row[data-event-id="e2"]')).toContainText('Yinelenen alarm: 1');
  await expect(outcome).toBeChecked();
});

test('T-113 meşgul yakın: sıra 112deyken önerilir; tek basışta adım açılır ve aranır', async ({ page }) => {
  const one = detail('e1').chain.steps[0]!;
  const s112 = { ...one, n: 2, kind: 'CALL_112', target: 'EMERGENCY', label: 'O-STEP-112', script: 'O-SCRIPT-112' };
  let first: Record<string, unknown> = { ...one, result: 'BUSY', calledAt: NOW(), completedAt: NOW() };
  const body = () => {
    const d = withEvent('e1', { state: 'CONTACT_CHAIN' });
    return { ...d, chain: { ...d.chain, current: first.result ? 2 : 1, steps: [first, s112] } };
  };
  let reason: unknown;
  let refuse = true;
  const { calls } = await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: body() }),
      'POST /v1/events/e1/chain/steps/1/reopen': (b) => {
        if (refuse) return { status: 409, body: { status: 409, code: 'O-ERR-STEP-NOT-SKIPPED', detail: 'x' } };
        reason = b;
        first = { ...one, reopenedAt: NOW() };
        return { body: body() };
      },
      'POST /v1/events/e1/chain/steps/1/call': () => {
        first = { ...first, calledAt: NOW() };
        return { body: body() };
      },
    },
    [item('e1', { state: 'CONTACT_CHAIN' })],
  );
  await passSound(page);
  const band = page.getByTestId('retry-busy');
  await expect(band).toContainText("Hattı meşgul çıkan adım: 1. yakını ara. 112'den önce yeniden arayın.");
  await axe(page);
  // Eski sunucu meşgul adımı açmaz: neden yazar, hiçbir arama başlamaz, 112 adımı sırada kalır.
  await band.getByRole('button', { name: 'Yeniden ara' }).click();
  await expect(page.locator('.center > .error')).toBeVisible();
  expect(calls.filter((c) => c.endsWith('/call'))).toEqual([]);
  await expect(page.locator('.step.current')).toContainText("112'yi ara");

  refuse = false;
  await band.getByRole('button', { name: 'Yeniden ara' }).click();
  await expect(page.locator('.step.current')).toContainText('1. yakını ara');
  await expect(page.locator('.step.current .step-result')).toContainText('Aranıyor');
  await expect(band).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Yeniden ara' })).toHaveCount(0);
  expect(reason).toEqual({ reason: 'Meşguldü, yeniden arandı' });
  expect(calls.filter((c) => c.endsWith('/call'))).toHaveLength(1);
});

test('T-113 hastaneye ulaştı: sunucu önerince aileden "Hastanede" modunu iste', async ({ page }) => {
  let status = 'ON_SCENE';
  const view = () => ({
    eventId: 'e1',
    protectedPersonId: 'p1',
    status,
    notifiedAt: NOW(),
    notifiedBy: 'op-1',
    caseRef: null,
    etaMin: null,
    hospital: null,
    stages: { NOTIFIED: NOW(), ON_SCENE: NOW(), ...(status === 'AT_HOSPITAL' ? { AT_HOSPITAL: NOW() } : {}) },
    arrivalMin: 8,
    arrivalLate: false,
    open: true,
    checks: 0,
    timeline: [],
    hospitalModeSuggestion: status === 'AT_HOSPITAL' ? { kind: 'HOSPITAL', until: '2026-11-14T09:00:00.000Z' } : null,
  });
  await open(
    page,
    '/',
    {
      ...AVAILABLE,
      'GET /v1/events/e1': () => ({ body: withEvent('e1', { state: 'DISPATCH' }, { chain: null }) }),
      'GET /v1/events/e1/dispatch': () => ({ body: view() }),
      'POST /v1/events/e1/dispatch': (b) => {
        status = (b as { status: string }).status;
        return { body: view() };
      },
    },
    [item('e1', { state: 'DISPATCH' })],
  );
  await passSound(page);
  const tip = page.getByTestId('hospital-mode');
  const at = page.getByTestId('dispatch').getByRole('button', { name: 'Hastanede' });
  await expect(at).toBeVisible();
  await expect(tip).toHaveCount(0);
  await at.click();
  await expect(tip).toContainText('önerilen bitiş: 14 Kasım');
  await axe(page);
});

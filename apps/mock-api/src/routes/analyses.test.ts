import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { createApp } from '../app.js';
import { setProductSwitchForTests } from '../product-switches.js';
import { publicAnalysis } from './analyses.js';
import { MemoryBudgetStore } from '../discovery/budget.js';
import { DiscoveryService } from '../discovery/service.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { contextTemplate, discoveryTemplate, planTemplate } from '../discovery/templates.js';
import type { MailMessage } from '../services/mailer.js';
import { createConversationStore } from '../store/conversation-store.js';
import { createSubscriptionStore } from '../store/subscription-store.js';
import { createUserStore } from '../store/user-store.js';
import { UsageStore } from '../store/usage-store.js';
import { isCodeMail, rememberCodeMails, signupAndVerify } from '../testing/signup.js';

// Возможности «API» и «GitHub» живут в закрытых разделах (product-switches.ts); здесь проверяется
// механика «нужна настройка», поэтому разделы открыты для этого файла.
setProductSwitchForTests('developerApi', true);
setProductSwitchForTests('code', true);

type AnalysisView = ReturnType<typeof publicAnalysis>;

/** Ответ API анализа: анализ, список или ошибка с подробностями отказа. */
interface ApiBody {
  analysis: AnalysisView;
  /** GET: цена обновления анализа; continue: запущен ли повторный поиск. */
  rerun: unknown;
  analyses: Array<{ id: string }>;
  error: {
    code: string;
    message: string;
    details: {
      reason: string;
      paid: { model: string; typicalCredits: number; maxCredits: number };
    };
  };
}

interface OfferBody {
  free: { available: boolean; model?: string } | null;
  tier: unknown;
  paid?: unknown;
  deep?: unknown;
}

const TEXT = 'Веду интернет-магазин, отвечаю покупателям на однотипные вопросы каждый день.';

/** Шлюз на демо-шаблонах: те же ответы, что видит разработчик без ключей. */
const templateGateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    const stage = request.task?.id.split(':')[1];
    const input = request.messages[0]?.content ?? '';
    const text =
      stage === 'context'
        ? contextTemplate(input, 'ru')
        : stage === 'plan'
          ? planTemplate('ru')
          : discoveryTemplate('ru');
    callbacks.onDelta(text);
    callbacks.onDone({
      inputTokens: 1,
      outputTokens: 1,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: request.modelId, name: request.modelId },
      costUsd: 0.001,
      creditsUsd: 0,
    });
  },
};

async function start(discoveryEnabled = true, options: { now?: () => Date } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-analyses-'));
  const mails: MailMessage[] = [];
  const service = new DiscoveryService({
    ...(options.now ? { now: options.now } : {}),
    store: new MemoryDiscoveryStore(),
    budget: new MemoryBudgetStore(),
    gateway: templateGateway,
    userCapabilities: () => ({ hasPurchasedCredits: false, githubConnected: false }),
    freeDailyUsd: 5,
    budgetTimeZone: 'UTC',
  });
  const app = createApp({
    store: createConversationStore(join(dir, 'c.json')),
    userStore: createUserStore(join(dir, 'u.json')),
    subscriptionStore: createSubscriptionStore(join(dir, 's.json')),
    usageStore: new UsageStore(join(dir, 'usage.json')),
    discoveryEnabled,
    discovery: { service },
    mailer: {
      kind: 'smtp',
      async send(message) {
        if (isCodeMail(message)) mails.push(message);
      },
    },
  });
  const server: Server = app.listen(0);
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  rememberCodeMails(base, mails);
  return { base, service, close: () => server.close() };
}

const guestHeaders = (guestId: string, extra: Record<string, string> = {}) => ({
  'Content-Type': 'application/json',
  'X-Guest-Id': guestId,
  ...extra,
});

async function post(base: string, path: string, body: unknown, headers: Record<string, string>) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as ApiBody };
}

test('без DISCOVERY_ENABLED маршрутов анализа нет', async () => {
  const app = await start(false);
  try {
    const response = await fetch(`${app.base}/api/analyses`, {
      headers: guestHeaders('guest_flagoff123'),
    });
    assert.equal(response.status, 404);
  } finally {
    app.close();
  }
});

test('гость проходит анализ целиком; чужой гость видит 404; служебные поля не отдаются', async (t) => {
  setProductSwitchForTests('chat', true);
  t.after(() => setProductSwitchForTests('chat', false));
  const app = await start();
  try {
    const guest = 'guest_httpflow01';
    const offer = await fetch(`${app.base}/api/analyses/offer`, { headers: guestHeaders(guest) });
    const offered = (await offer.json()) as OfferBody;
    assert.equal(offered.free?.available, true);
    // Анализ v2 (B7): возможности ищет Sonnet; подпись — модель поиска.
    assert.equal(offered.free?.model, 'Claude Sonnet 5.5');
    // Анализ одного вида (B6): выбора «за кредиты» и «глубокий» больше нет.
    assert.equal(offered.tier, null);
    assert.equal(offered.paid, undefined);
    assert.equal(offered.deep, undefined);

    const created = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    assert.equal(created.status, 202);
    const id = created.json.analysis.id as string;
    assert.equal(created.json.analysis.status, 'analyzing');
    for (const hidden of ['ownerId', 'ipHash', 'idempotencyKey', 'version', 'ipLimited']) {
      assert.ok(!(hidden in created.json.analysis), `${hidden} не отдаётся`);
    }
    await app.service.whenIdle();

    const waiting = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    const asked = ((await waiting.json()) as ApiBody).analysis;
    assert.equal(asked.status, 'needs_answers');
    assert.equal(asked.stages.context?.model?.name, 'GPT-6 Luna');

    const stranger = await fetch(`${app.base}/api/analyses/${id}`, {
      headers: guestHeaders('guest_stranger01'),
    });
    assert.equal(stranger.status, 404);

    // Черновик ответов: сохраняется, переживает перезагрузку; чужому гостю — 404.
    const draft = await fetch(`${app.base}/api/analyses/${id}/answers`, {
      method: 'PUT',
      headers: guestHeaders(guest),
      body: JSON.stringify({ answers: { q1: { value: 'В табли' } } }),
    });
    assert.equal(draft.status, 200);
    const reloaded = await fetch(`${app.base}/api/analyses/${id}`, {
      headers: guestHeaders(guest),
    });
    assert.deepEqual(((await reloaded.json()) as ApiBody).analysis.answers, {
      q1: { value: 'В табли' },
    });
    const foreignDraft = await fetch(`${app.base}/api/analyses/${id}/answers`, {
      method: 'PUT',
      headers: guestHeaders('guest_stranger01'),
      body: JSON.stringify({ answers: { q1: { value: 'x' } } }),
    });
    assert.equal(foreignDraft.status, 404);

    const continued = await post(
      app.base,
      `/api/analyses/${id}/continue`,
      { answers: { q1: { value: 'В таблицах' } } },
      guestHeaders(guest),
    );
    assert.equal(continued.status, 202);
    await app.service.whenIdle();
    const done = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    const report = ((await done.json()) as ApiBody).analysis;
    assert.equal(report.status, 'ready');
    // Модель поиска возможностей — только администраторам (B7): гостю строки нет.
    assert.equal(report.showModel, false);
    assert.deepEqual(
      report.opportunities.map((item: { feasibilityStatus: string }) => item.feasibilityStatus),
      ['ready', 'needs_setup', 'not_supported'],
    );
    assert.deepEqual(report.cost, { chargedCredits: 0, sponsored: true });
    // Цена обновления при изменении ответов видна заранее; гостю — через вход.
    const rerunQuote = (
      (await (
        await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) })
      ).json()) as ApiBody
    ).rerun as { model: string; loginRequired: boolean } | null;
    assert.equal(rerunQuote?.model, 'Claude Sonnet 5.5');
    assert.equal(rerunQuote?.loginRequired, true);
    const same = await post(
      app.base,
      `/api/analyses/${id}/continue`,
      { answers: { q1: { value: 'В таблицах' } } },
      guestHeaders(guest),
    );
    assert.equal(same.status, 200);
    assert.equal(same.json.rerun, false);
    const changed = await post(
      app.base,
      `/api/analyses/${id}/continue`,
      { answers: { q1: { value: 'В CRM' } }, confirm: true },
      guestHeaders(guest),
    );
    assert.equal(changed.status, 401);
    assert.equal(changed.json.error.code, 'login_required');

    const list = await fetch(`${app.base}/api/analyses`, { headers: guestHeaders(guest) });
    assert.equal(((await list.json()) as ApiBody).analyses.length, 1);

    // Сохранить гостю нельзя; удалить своё — можно, чужое — 404.
    const save = await fetch(`${app.base}/api/analyses/${id}`, {
      method: 'PATCH',
      headers: guestHeaders(guest),
      body: JSON.stringify({ saved: true }),
    });
    assert.equal(save.status, 401);
    const foreignDelete = await fetch(`${app.base}/api/analyses/${id}`, {
      method: 'DELETE',
      headers: guestHeaders('guest_stranger01'),
    });
    assert.equal(foreignDelete.status, 404);
    const deleted = await fetch(`${app.base}/api/analyses/${id}`, {
      method: 'DELETE',
      headers: guestHeaders(guest),
    });
    assert.equal(deleted.status, 204);
    const gone = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    assert.equal(gone.status, 404);
  } finally {
    app.close();
  }
});

test('проверка запроса: гостевой id, длина текста, Idempotency-Key, частота', async () => {
  const app = await start();
  try {
    const noGuest = await post(
      app.base,
      '/api/analyses',
      { text: TEXT },
      { 'Content-Type': 'application/json' },
    );
    assert.equal(noGuest.status, 400);
    assert.equal(noGuest.json.error.code, 'invalid_guest_id');

    const guest = 'guest_validate01';
    const short = await post(app.base, '/api/analyses', { text: 'коротко' }, guestHeaders(guest));
    assert.equal(short.json.error.code, 'text_too_short');
    const long = await post(
      app.base,
      '/api/analyses',
      { text: 'а'.repeat(8001) },
      guestHeaders(guest),
    );
    assert.equal(long.status, 413);
    const badKey = await post(
      app.base,
      '/api/analyses',
      { text: TEXT },
      guestHeaders(guest, { 'Idempotency-Key': 'x' }),
    );
    assert.equal(badKey.json.error.code, 'invalid_idempotency_key');

    const key = { 'Idempotency-Key': 'net-retry-0001' };
    const first = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest, key));
    const repeat = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest, key));
    assert.equal(first.status, 202);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.analysis.id, first.json.analysis.id);

    // Третий запуск за минуту — отказ «дневной лимит», четвёртый — частота.
    const third = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    assert.equal(third.json.error.code, 'free_unavailable');
    assert.equal(third.json.error.details.reason, 'daily_limit');
    // Анализ одного вида (B6): вместо «за кредиты» — больше анализов на тарифе.
    assert.equal(third.json.error.details.paid, undefined);
    await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    const throttled = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    assert.equal(throttled.status, 429);

    // Режим из запроса не действует (B6): гость с 'paid' получает обычный бесплатный анализ.
    const paid = await post(
      app.base,
      '/api/analyses',
      { text: TEXT, mode: 'paid' },
      guestHeaders('guest_paidtry01'),
    );
    assert.equal(paid.status, 202);
    assert.equal(paid.json.analysis.mode, 'free');
    await app.service.whenIdle();
  } finally {
    app.close();
  }
});

test('после входа анализ, начатый гостем в этом браузере, переходит в аккаунт', async () => {
  const app = await start();
  try {
    const guest = 'guest_beforelogin';
    const created = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    const id = created.json.analysis.id as string;
    await app.service.whenIdle();

    const signup = await signupAndVerify(app.base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'analysis-owner@example.com',
        password: 'password123',
        name: 'Owner',
      }),
    });
    const { token } = (await signup.json()) as { token: string };
    const authed = (guestId: string) => ({
      Authorization: `Bearer ${token}`,
      'X-Guest-Id': guestId,
    });

    // С чужим гостевым id анализ не переносится.
    const foreign = await fetch(`${app.base}/api/analyses/${id}`, {
      headers: authed('guest_otherbrowser'),
    });
    assert.equal(foreign.status, 404);
    const claimed = await fetch(`${app.base}/api/analyses/${id}`, { headers: authed(guest) });
    assert.equal(claimed.status, 200);
    const view = ((await claimed.json()) as ApiBody).analysis;
    assert.equal(view.guest, false);
    const saved = await fetch(`${app.base}/api/analyses/${id}`, {
      method: 'PATCH',
      headers: { ...authed(guest), 'Content-Type': 'application/json' },
      body: JSON.stringify({ saved: true }),
    });
    assert.equal(saved.status, 200);
    const listed = await fetch(`${app.base}/api/analyses`, { headers: authed(guest) });
    const items = ((await listed.json()) as { analyses: Array<{ id: string; saved: boolean }> })
      .analyses;
    assert.deepEqual(
      items.map((item) => [item.id, item.saved]),
      [[id, true]],
    );
    // Гостевой id больше не владелец.
    const asGuest = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    assert.equal(asGuest.status, 404);
  } finally {
    app.close();
  }
});

test('после регистрации список анализов забирает все анализы гостя этого браузера', async () => {
  const app = await start();
  try {
    const guest = 'guest_listclaim0123456789ab';
    const first = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    await app.service.whenIdle();
    const signup = await signupAndVerify(app.base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'list-claim@example.com',
        password: 'password123',
        name: 'Owner',
      }),
    });
    const { token } = (await signup.json()) as { token: string };
    // Анализ не открывали после входа — список сам переносит его в аккаунт.
    const listed = await fetch(`${app.base}/api/analyses`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Guest-Id': guest },
    });
    const items = ((await listed.json()) as ApiBody).analyses;
    assert.deepEqual(
      items.map((item) => item.id),
      [first.json.analysis.id],
    );
    const asGuest = await fetch(`${app.base}/api/analyses`, { headers: guestHeaders(guest) });
    assert.deepEqual(((await asGuest.json()) as ApiBody).analyses, []);
  } finally {
    app.close();
  }
});

test('анализ гостя без входа истекает через 30 дней: не читается и не переносится', async () => {
  let clock = new Date('2026-11-01T10:00:00.000Z');
  const app = await start(true, { now: () => clock });
  try {
    const guest = 'guest_expiring0123456789abc';
    const created = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    const id = created.json.analysis.id as string;
    await app.service.whenIdle();
    const fresh = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    assert.equal(fresh.status, 200);

    clock = new Date('2026-12-02T10:00:00.000Z');
    const expired = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    assert.equal(expired.status, 404);
    const list = await fetch(`${app.base}/api/analyses`, { headers: guestHeaders(guest) });
    assert.deepEqual(((await list.json()) as ApiBody).analyses, []);

    const signup = await signupAndVerify(app.base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'late@example.com', password: 'password123', name: 'Late' }),
    });
    const { token } = (await signup.json()) as { token: string };
    const authed = { Authorization: `Bearer ${token}`, 'X-Guest-Id': guest };
    const late = await fetch(`${app.base}/api/analyses/${id}`, { headers: authed });
    assert.equal(late.status, 404, 'истёкший анализ гостя не переносится в аккаунт');
    // Стирание идёт попутно с запросами; принудительный проход ничего нового не находит.
    await app.service.purgeExpiredGuests(true);
    assert.equal(await app.service.purgeExpiredGuests(true), 0);
  } finally {
    app.close();
  }
});

test('перебор гостевых id: после 30 промахов с адреса чтение закрыто, свой опрос не мешает', async () => {
  const app = await start();
  try {
    const guest = 'guest_ownerpolling0123456789';
    const created = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    const id = created.json.analysis.id as string;
    await app.service.whenIdle();
    // Свой анализ можно опрашивать сколько угодно часто.
    for (let i = 0; i < 40; i += 1) {
      const own = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
      assert.equal(own.status, 200);
    }
    for (let i = 0; i < 30; i += 1) {
      const miss = await fetch(`${app.base}/api/analyses/${id}`, {
        headers: guestHeaders(`guest_guess${String(i).padStart(24, '0')}`),
      });
      assert.equal(miss.status, 404);
    }
    const blocked = await fetch(`${app.base}/api/analyses/${id}`, {
      headers: guestHeaders('guest_guessfinal000000000000'),
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
  } finally {
    app.close();
  }
});

test('план по HTTP: бесплатный краткий план, статус шага, чужой — 404', async (t) => {
  setProductSwitchForTests('chat', true);
  t.after(() => setProductSwitchForTests('chat', false));
  const app = await start();
  try {
    const guest = 'guest_planflow01';
    const created = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    const id = created.json.analysis.id;
    await app.service.whenIdle();
    await post(
      app.base,
      `/api/analyses/${id}/continue`,
      { answers: { q1: { value: 'В таблицах' } } },
      guestHeaders(guest),
    );
    await app.service.whenIdle();
    const view = (await (
      await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) })
    ).json()) as {
      analysis: { opportunities: Array<{ id: string; feasibilityStatus: string }> };
      plans: { offer: { free: { available: boolean; model?: string } }; items: unknown[] };
    };
    assert.equal(view.plans.offer.free.available, true);
    assert.equal(view.plans.offer.free.model, 'GPT-6 Luna');
    const ready = view.analysis.opportunities.find((item) => item.feasibilityStatus === 'ready')!;
    const unsupported = view.analysis.opportunities.find(
      (item) => item.feasibilityStatus === 'not_supported',
    )!;

    const refused = await post(
      app.base,
      `/api/analyses/${id}/opportunities/${unsupported.id}/plan`,
      {},
      guestHeaders(guest),
    );
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'opportunity_not_supported');

    const made = await fetch(`${app.base}/api/analyses/${id}/opportunities/${ready.id}/plan`, {
      method: 'POST',
      headers: guestHeaders(guest),
      body: '{}',
    });
    assert.equal(made.status, 202);
    const planId = ((await made.json()) as { plan: { id: string } }).plan.id;
    await app.service.whenIdle();

    const got = await fetch(`${app.base}/api/analyses/${id}/plans/${planId}`, {
      headers: guestHeaders(guest),
    });
    const body = (await got.json()) as {
      plan: {
        status: string;
        kind: string;
        steps: Array<{ id: string; status: string }>;
        cost: unknown;
      };
    };
    assert.equal(body.plan.status, 'ready');
    assert.equal(body.plan.kind, 'brief');
    assert.deepEqual(body.plan.cost, { chargedCredits: 0, sponsored: true });
    assert.ok(!('ownerId' in body.plan));

    const step = await fetch(`${app.base}/api/analyses/${id}/plans/${planId}/steps/s1`, {
      method: 'PATCH',
      headers: guestHeaders(guest),
      body: JSON.stringify({ status: 'in_progress' }),
    });
    assert.equal(step.status, 200);
    const bad = await fetch(`${app.base}/api/analyses/${id}/plans/${planId}/steps/s1`, {
      method: 'PATCH',
      headers: guestHeaders(guest),
      body: JSON.stringify({ status: 'finished' }),
    });
    assert.equal(bad.status, 400);
    const again = (await (
      await fetch(`${app.base}/api/analyses/${id}/plans/${planId}`, {
        headers: guestHeaders(guest),
      })
    ).json()) as typeof body;
    assert.equal(again.plan.steps[0].status, 'in_progress');

    for (const [path, who] of [
      [`/api/analyses/${id}/plans/${planId}`, 'guest_stranger01'],
      [`/api/analyses/other-analysis/plans/${planId}`, guest],
    ]) {
      const response = await fetch(`${app.base}${path}`, { headers: guestHeaders(who) });
      assert.equal(response.status, 404, path);
    }
    const foreignStep = await fetch(`${app.base}/api/analyses/${id}/plans/${planId}/steps/s1`, {
      method: 'PATCH',
      headers: guestHeaders('guest_stranger01'),
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(foreignStep.status, 404);
  } finally {
    app.close();
  }
});

test('чат закрыт: личный помощник в отчёте — «скоро», без рецепта и кнопки, помощник не назван недостающим', async () => {
  const app = await start();
  try {
    const guest = 'guest_nochat0001';
    const created = await post(app.base, '/api/analyses', { text: TEXT }, guestHeaders(guest));
    const id = created.json.analysis.id as string;
    await app.service.whenIdle();
    await post(
      app.base,
      `/api/analyses/${id}/continue`,
      { answers: { q1: { value: 'В таблицах' } } },
      guestHeaders(guest),
    );
    await app.service.whenIdle();
    const done = await fetch(`${app.base}/api/analyses/${id}`, { headers: guestHeaders(guest) });
    const report = ((await done.json()) as ApiBody).analysis;
    assert.equal(report.status, 'ready');
    const drafts = (
      report.opportunities as Array<{
        title: string;
        recipe: string | null;
        requires: string[];
        feasibilityStatus: string;
      }>
    ).find((item) => item.title === 'Черновики типовых текстов');
    assert.ok(drafts);
    assert.equal(drafts.recipe, null);
    // Пока чат закрыт, помощник не называется недостающим (анализ 28.11.2026): карточка — «скоро»,
    // без кнопки запуска, а в требованиях — тексты ИИ, а не личный помощник.
    assert.equal((drafts as unknown as { launch: string }).launch, 'soon');
    assert.ok(!drafts.requires.includes('personal_assistant'));
    assert.doesNotMatch(JSON.stringify(drafts), /Помощник вам и сотрудникам/);
    // Рецепта нет ни у одной возможности, кроме бота для клиентов.
    for (const item of report.opportunities as Array<{ recipe: string | null }>) {
      assert.ok(item.recipe === null || item.recipe === 'customer_bot', String(item.recipe));
    }
  } finally {
    await app.close();
  }
});

test('статус возможности: «сейчас» — только у доступной готовой автоматизации; команда — «с командой»', async () => {
  const { launchOf } = await import('./analyses.js');
  assert.equal(launchOf({ recipe: 'customer_bot', feasibilityStatus: 'ready' }, false), 'now');
  assert.equal(launchOf({ recipe: 'customer_bot', feasibilityStatus: 'ready' }, true), 'now');
  assert.equal(
    launchOf({ recipe: 'customer_bot', feasibilityStatus: 'not_supported' }, false),
    'soon',
  );
  assert.equal(launchOf({ recipe: null, feasibilityStatus: 'ready' }, false), 'soon');
  assert.equal(launchOf({ recipe: null, feasibilityStatus: 'needs_integration' }, true), 'team');
  // Личный помощник при закрытом чате недоступен — не «сейчас», даже в старом анализе.
  assert.equal(
    launchOf({ recipe: 'personal_assistant', feasibilityStatus: 'ready' }, false),
    'soon',
  );
});

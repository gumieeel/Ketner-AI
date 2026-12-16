import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { createApp } from '../app.js';
import { BuilderService, defaultConfig, draftTemplate } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import { memoryToolStores, STUDY_CONFIG, toolSolution } from '../testing/builder-fixtures.js';
import { MemoryBudgetStore } from '../discovery/budget.js';
import { DiscoveryService } from '../discovery/service.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { contextTemplate, discoveryTemplate } from '../discovery/templates.js';
import type { MailMessage } from '../services/mailer.js';
import { createConversationStore } from '../store/conversation-store.js';
import { createSubscriptionStore } from '../store/subscription-store.js';
import { createUserStore } from '../store/user-store.js';
import { UsageStore } from '../store/usage-store.js';
import { isCodeMail, rememberCodeMails, signupAndVerify } from '../testing/signup.js';
import { setProductSwitchForTests } from '../product-switches.js';

/** Шлюз на демо-шаблонах: этапы анализа, черновик, судья и ответы помощника. */
const templateGateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    const id = request.task?.id ?? '';
    const stage = id.split(':')[1];
    const input = request.messages[0]?.content ?? '';
    const text = id.includes(':draft:')
      ? draftTemplate('Черновики ответов', 'ru')
      : id.includes(':judge:')
        ? JSON.stringify({ criteria: [{ criterion: 'c', met: true, note: '' }], notes: '' })
        : request.assistant
          ? `Помощник отвечает: ${request.messages.at(-1)?.content}`
          : stage === 'context'
            ? contextTemplate(input, 'ru')
            : discoveryTemplate('ru');
    callbacks.onDelta(text);
    callbacks.onDone({
      inputTokens: 1,
      outputTokens: 1,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: {
        id: request.assistant ? 'ketner-pro' : request.modelId,
        name: request.modelId,
      },
      costUsd: 0.001,
      // Как в шлюзе: бесплатный (sponsored) вызов кредиты не списывает.
      creditsUsd: request.task?.billing === 'sponsored' ? 0 : 0.001,
    });
  },
};

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-solutions-'));
  const mails: MailMessage[] = [];
  const store = new MemoryDiscoveryStore();
  const budget = new MemoryBudgetStore();
  const builderStore = new MemoryBuilderStore();
  const tools = memoryToolStores(builderStore);
  const stores = () => ({ store, budget, builder: builderStore, ...tools });
  const discovery = new DiscoveryService({
    store,
    budget,
    gateway: templateGateway,
    userCapabilities: () => ({ hasPurchasedCredits: false, githubConnected: false }),
    freeDailyUsd: 5,
    budgetTimeZone: 'UTC',
  });
  const builder = new BuilderService({
    store: builderStore,
    discovery: store,
    gateway: templateGateway,
  });
  const app = createApp({
    store: createConversationStore(join(dir, 'c.json')),
    userStore: createUserStore(join(dir, 'u.json')),
    subscriptionStore: createSubscriptionStore(join(dir, 's.json')),
    usageStore: new UsageStore(join(dir, 'usage.json')),
    discoveryEnabled: true,
    discovery: { service: discovery, stores },
    builder,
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
  return { base, discovery, builder, builderStore, close: () => server.close() };
}

async function signup(base: string, email: string): Promise<string> {
  const response = await signupAndVerify(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name: 'User' }),
  });
  return ((await response.json()) as { token: string }).token;
}

test('Builder по HTTP: только после входа; помощник из возможности, тесты, включение, чат; чужой — 404', async (t) => {
  setProductSwitchForTests('chat', true);
  t.after(() => setProductSwitchForTests('chat', false));
  const app = await start();
  try {
    const anonymous = await fetch(`${app.base}/api/solutions`);
    assert.equal(anonymous.status, 401);

    const token = await signup(app.base, 'builder-owner@example.com');
    const auth = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Guest-Id': 'guest_builderown',
    };
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`${app.base}/api/solutions${path}`, { ...init, headers: auth });

    // Анализ этого пользователя с готовым отчётом.
    const created = await fetch(`${app.base}/api/analyses`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        text: 'Веду интернет-магазин, отвечаю покупателям на однотипные вопросы.',
      }),
    });
    const analysisId = ((await created.json()) as { analysis: { id: string } }).analysis.id;
    await app.discovery.whenIdle();
    await fetch(`${app.base}/api/analyses/${analysisId}/continue`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ answers: { q1: { value: 'В таблицах' } } }),
    });
    await app.discovery.whenIdle();
    const report = (await (
      await fetch(`${app.base}/api/analyses/${analysisId}`, { headers: auth })
    ).json()) as { analysis: { opportunities: Array<{ id: string; feasibilityStatus: string }> } };
    const opportunity = report.analysis.opportunities.find(
      (item) => item.feasibilityStatus === 'ready',
    )!;

    // Новый бесплатный пользователь проходит полный анализ и получает краткий план без кредитов.
    const free = (await (
      await fetch(`${app.base}/api/analyses/${analysisId}`, { headers: auth })
    ).json()) as {
      analysis: { status: string; cost: { chargedCredits: number; sponsored: boolean } };
    };
    assert.equal(free.analysis.status, 'ready');
    assert.deepEqual(free.analysis.cost, { chargedCredits: 0, sponsored: true });
    const brief = await fetch(
      `${app.base}/api/analyses/${analysisId}/opportunities/${opportunity.id}/plan`,
      { method: 'POST', headers: auth, body: '{}' },
    );
    assert.equal(brief.status, 202);
    const briefPlan = (await brief.json()) as {
      plan: { kind: string; cost: { sponsored: boolean } };
    };
    assert.equal(briefPlan.plan.kind, 'brief');
    assert.equal(briefPlan.plan.cost.sponsored, true);
    await app.discovery.whenIdle();

    const quote = (await (await call('/draft-quote')).json()) as { model: string };
    assert.equal(quote.model, 'MiMo-V2.6 Pro');
    const unconfirmed = await call('/from-opportunity', {
      method: 'POST',
      body: JSON.stringify({ analysisId, opportunityId: opportunity.id }),
    });
    assert.equal(unconfirmed.status, 409);
    const draft = await call('/from-opportunity', {
      method: 'POST',
      body: JSON.stringify({ analysisId, opportunityId: opportunity.id, confirm: true }),
    });
    assert.equal(draft.status, 201);
    const id = ((await draft.json()) as { solution: { id: string } }).solution.id;

    const view = (await (await call(`/${id}`)).json()) as {
      solution: Record<string, unknown>;
      cases: unknown[];
      readiness: { ready: boolean };
      testQuote: { maxCredits: number };
      autoCheck: unknown;
    };
    assert.equal(view.cases.length, 2);
    // Автопроверка — только у бота для клиентов.
    assert.equal(view.autoCheck, null);
    assert.equal(view.readiness.ready, false);
    assert.ok(view.testQuote.maxCredits > 0);
    assert.ok(!('ownerId' in view.solution));
    // Вид и шаблон решения — в ответе: по ним сайт выбирает интерфейс.
    assert.equal(view.solution.kind, 'assistant');
    assert.equal(view.solution.template, 'personal_assistant');
    const listed = (await (await call('')).json()) as { solutions: Array<Record<string, unknown>> };
    assert.equal(listed.solutions[0]?.kind, 'assistant');
    assert.equal(listed.solutions[0]?.template, 'personal_assistant');

    // Чат до включения недоступен.
    const early = await call(`/${id}/threads`, { method: 'POST' });
    assert.equal(early.status, 409);

    const run = await call(`/${id}/test-runs`, { method: 'POST', body: '{"confirm":true}' });
    assert.equal(run.status, 202);
    await app.builder.whenIdle();
    const activated = await call(`/${id}/activate`, { method: 'POST' });
    assert.equal(activated.status, 200);

    const thread = (await (await call(`/${id}/threads`, { method: 'POST' })).json()) as {
      thread: { id: string };
    };
    const reply = await call(`/${id}/threads/${thread.thread.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'Где мой заказ?' }),
    });
    const stream = await reply.text();
    assert.match(stream, /event: delta/);
    assert.match(stream, /Помощник отвечает: Где мой заказ\?/);
    assert.match(stream, /event: done/);

    // Просьба нарисовать — сервису изображений; без ключей он честно недоступен.
    const picture = await call(`/${id}/threads/${thread.thread.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'Нарисуй логотип магазина' }),
    });
    const pictureStream = await picture.text();
    assert.match(pictureStream, /event: (done|error)/);
    assert.doesNotMatch(pictureStream, /Помощник отвечает: Нарисуй/);

    const history = (await (await call(`/${id}/threads/${thread.thread.id}/messages`)).json()) as {
      messages: Array<{ role: string; model: { id: string } | null }>;
    };
    assert.deepEqual(
      history.messages.map((item) => item.role),
      ['user', 'assistant', 'user', 'assistant'],
    );
    assert.equal(history.messages[1].model?.id, 'ketner-pro');

    // Другой пользователь не видит помощника, его чат и не может его изменить.
    const otherToken = await signup(app.base, 'builder-stranger@example.com');
    const other = { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' };
    for (const [method, path] of [
      ['GET', `/${id}`],
      ['GET', `/${id}/threads/${thread.thread.id}/messages`],
      ['POST', `/${id}/activate`],
      ['DELETE', `/${id}`],
    ]) {
      const response = await fetch(`${app.base}/api/solutions${path}`, { method, headers: other });
      assert.equal(response.status, 404, `${method} ${path}`);
    }
    const foreignMessage = await fetch(
      `${app.base}/api/solutions/${id}/threads/${thread.thread.id}/messages`,
      { method: 'POST', headers: other, body: JSON.stringify({ content: 'Привет' }) },
    );
    assert.equal(foreignMessage.status, 404);
  } finally {
    app.close();
  }
});

test('материалы инструмента по HTTP: загрузка, дубль, просмотр, удаление; чужой — 404; действия помощника — 409', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'study-owner@example.com');
    const stranger = await signup(app.base, 'study-stranger@example.com');
    const headers = (token: string) => ({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    });
    const me = (await (
      await fetch(`${app.base}/api/auth/me`, { headers: headers(owner) })
    ).json()) as { user: { id: string } };
    // Шаблон пока недоступен для создания через API — инструмент кладётся прямо в хранилище.
    await app.builderStore.createSolution(
      toolSolution('study-1', me.user.id),
      {
        solutionId: 'study-1',
        number: 1,
        config: STUDY_CONFIG,
        createdAt: new Date().toISOString(),
      },
      [],
    );
    const call = (token: string, path: string, init: RequestInit = {}) =>
      fetch(`${app.base}/api/solutions/study-1${path}`, { ...init, headers: headers(token) });
    const document = {
      name: 'Биология.pdf',
      format: 'pdf',
      sizeBytes: 120_000,
      sections: [
        { label: 'Стр. 1', text: 'Клетка — основная единица живого.' },
        { label: 'Стр. 2', text: '' },
        { label: 'Стр. 3', text: 'Ядро хранит ДНК.' },
      ],
    };

    assert.equal((await fetch(`${app.base}/api/solutions/study-1/materials`)).status, 401);

    // Страница инструмента: вид, шаблон и его настройки, без кейсов и тестов помощника.
    const view = (await (await call(owner, '')).json()) as Record<string, unknown> & {
      solution: Record<string, unknown>;
    };
    assert.equal(view.solution.kind, 'tool');
    assert.equal(view.solution.template, 'study_assistant');
    assert.deepEqual(view.config, STUDY_CONFIG);
    assert.ok(!('cases' in view) && !('readiness' in view));

    const created = await call(owner, '/materials', {
      method: 'POST',
      body: JSON.stringify(document),
    });
    assert.equal(created.status, 201);
    const { material } = (await created.json()) as {
      material: { id: string; sections: Array<{ id: string; label: string }> } & Record<
        string,
        unknown
      >;
    };
    assert.deepEqual(
      material.sections.map((section) => [section.id, section.label]),
      [
        ['s1', 'Стр. 1'],
        ['s2', 'Стр. 3'],
      ],
    );
    assert.ok(!('ownerId' in material) && !('contentHash' in material));

    const duplicate = await call(owner, '/materials', {
      method: 'POST',
      body: JSON.stringify(document),
    });
    assert.equal(duplicate.status, 200);
    assert.equal(((await duplicate.json()) as { duplicate: boolean }).duplicate, true);

    // Неверное тело и скан без текста.
    const invalid = await call(owner, '/materials', {
      method: 'POST',
      body: JSON.stringify({ ...document, format: 'exe' }),
    });
    assert.equal(invalid.status, 400);
    const scan = await call(owner, '/materials', {
      method: 'POST',
      body: JSON.stringify({ ...document, sections: [{ label: '1', text: '  ' }] }),
    });
    assert.equal(scan.status, 422);
    assert.equal(
      ((await scan.json()) as { error: { code: string } }).error.code,
      'material_no_text',
    );

    // Тело больше 1 МБ, но в пределах 2 МБ принимается; больше 2 МБ — 413 до разбора.
    const near = 'ж'.repeat(190_000); // ≈ 380 КБ в UTF-8 — плюс экранирование
    const large = await call(owner, '/materials', {
      method: 'POST',
      body: JSON.stringify({
        ...document,
        sections: [
          { label: '1', text: near },
          { label: '2', text: '"\\'.repeat(5_000) },
        ],
      }),
    });
    assert.equal(large.status, 201);
    const huge = await call(owner, '/materials', {
      method: 'POST',
      body: JSON.stringify({
        ...document,
        sections: [{ label: '1', text: '\u0001'.repeat(400_000) }],
      }),
    });
    assert.equal(huge.status, 413);

    const list = (await (await call(owner, '/materials')).json()) as {
      materials: Array<{ id: string }>;
      usage: { count: number; maxCount: number };
    };
    assert.equal(list.materials.length, 2);
    assert.equal(list.usage.count, 2);
    assert.ok(!JSON.stringify(list).includes('Клетка'));

    const full = (await (await call(owner, `/materials/${material.id}`)).json()) as {
      material: { sections: Array<{ text: string }> };
    };
    assert.equal(full.material.sections[0]?.text, 'Клетка — основная единица живого.');

    // Чужой пользователь не видит ни инструмента, ни материалов.
    assert.equal((await call(stranger, '/materials')).status, 404);
    assert.equal((await call(stranger, `/materials/${material.id}`)).status, 404);
    assert.equal(
      (await call(stranger, '/materials', { method: 'POST', body: JSON.stringify(document) }))
        .status,
      404,
    );
    assert.equal(
      (await call(stranger, `/materials/${material.id}`, { method: 'DELETE' })).status,
      404,
    );

    // Действия помощника над инструментом — 409, а не чат или тесты.
    for (const [path, init] of [
      ['/config', { method: 'PUT', body: JSON.stringify({ config: defaultConfig('Чат', 'ru') }) }],
      [
        '/cases',
        { method: 'POST', body: JSON.stringify({ input: 'вопрос', criteria: ['ответ'] }) },
      ],
      ['/test-runs', { method: 'POST', body: JSON.stringify({ confirm: true }) }],
      ['/activate', { method: 'POST' }],
      ['/pause', { method: 'POST' }],
      ['/threads', { method: 'GET' }],
    ] as const) {
      const response = await call(owner, path, init);
      assert.equal(response.status, 409, path);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'wrong_solution_kind', path);
    }

    assert.equal(
      (await call(owner, `/materials/${material.id}`, { method: 'DELETE' })).status,
      204,
    );
    assert.equal((await call(owner, `/materials/${material.id}`)).status, 404);
  } finally {
    app.close();
  }
});

test('запуски инструмента по HTTP: цена, подтверждение, запуск, результат, история, ключ, чужой — 404', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'runs-owner@example.com');
    const stranger = await signup(app.base, 'runs-stranger@example.com');
    const headers = (token: string) => ({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    });
    const me = (await (
      await fetch(`${app.base}/api/auth/me`, { headers: headers(owner) })
    ).json()) as { user: { id: string } };
    await app.builderStore.createSolution(
      toolSolution('study-runs', me.user.id),
      {
        solutionId: 'study-runs',
        number: 1,
        config: STUDY_CONFIG,
        createdAt: new Date().toISOString(),
      },
      [],
    );
    const call = (token: string, path: string, init: RequestInit = {}) =>
      fetch(`${app.base}/api/solutions/study-runs${path}`, { ...init, headers: headers(token) });
    const uploaded = (await (
      await call(owner, '/materials', {
        method: 'POST',
        body: JSON.stringify({
          name: 'История.docx',
          format: 'docx',
          sizeBytes: 5000,
          sections: [
            { label: 'Часть 1', text: 'Реформы Петра I начались в 1700 году.' },
            { label: 'Часть 2', text: 'В 1703 году основан Санкт-Петербург.' },
          ],
        }),
      })
    ).json()) as { material: { id: string } };
    const input = { subject: 'История', materials: [{ id: uploaded.material.id }] };

    const quoted = await call(owner, '/runs/quote', {
      method: 'POST',
      body: JSON.stringify({ operation: 'table', input }),
    });
    assert.equal(quoted.status, 200);
    const { quote } = (await quoted.json()) as {
      quote: { maxCredits: number; typicalCredits: number; model: string; inputChars: number };
    };
    assert.ok(quote.maxCredits >= quote.typicalCredits && quote.maxCredits > 0);
    assert.equal(quote.model, 'MiMo-V2.6 Pro');

    // Без принятой цены — 409 с ценой, запуска нет.
    const unconfirmed = await call(owner, '/runs', {
      method: 'POST',
      body: JSON.stringify({
        operation: 'table',
        input,
        idempotencyKey: 'http-key-0001',
        acceptedMaxCredits: 0,
      }),
    });
    assert.equal(unconfirmed.status, 409);
    assert.equal(
      ((await unconfirmed.json()) as { error: { code: string } }).error.code,
      'confirmation_required',
    );
    // Неверное тело — 400.
    const malformed = await call(owner, '/runs', {
      method: 'POST',
      body: JSON.stringify({ operation: 'table', input, idempotencyKey: 'x' }),
    });
    assert.equal(malformed.status, 400);

    const body = JSON.stringify({
      operation: 'table',
      input,
      idempotencyKey: 'http-key-0002',
      acceptedMaxCredits: quote.maxCredits,
    });
    const started = await call(owner, '/runs', { method: 'POST', body });
    assert.equal(started.status, 202, await started.clone().text());
    const { run } = (await started.json()) as { run: { id: string; status: string } };
    assert.equal(run.status, 'queued');

    // Повтор с тем же ключом — тот же запуск.
    const repeated = await call(owner, '/runs', { method: 'POST', body });
    assert.equal(repeated.status, 200);
    const again = (await repeated.json()) as { run: { id: string }; duplicate: boolean };
    assert.equal(again.run.id, run.id);
    assert.equal(again.duplicate, true);

    // Результат: таблица со ссылками на части документа.
    let view: {
      status: string;
      result: { columns: string[]; rows: Array<{ cells: string[]; sources: string[] }> } | null;
      sources: Array<{ ref: string; label: string; materialName: string }>;
      chargedCredits: number;
    } & Record<string, unknown> = {
      status: 'queued',
      result: null,
      sources: [],
      chargedCredits: 0,
    };
    // Демо-режим шлюза (без ключа модели) имитирует поток с паузами — ждём до 15 секунд.
    for (let i = 0; i < 300 && view.status !== 'done' && view.status !== 'failed'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      view = ((await (await call(owner, `/runs/${run.id}`)).json()) as { run: typeof view }).run;
    }
    assert.equal(view.status, 'done', JSON.stringify(view));
    assert.equal(view.result?.columns.length, 2);
    assert.deepEqual(view.result?.rows[0]?.sources, ['S1']);
    assert.deepEqual(
      view.sources.map((source) => [source.ref, source.label, source.materialName]),
      [
        ['S1', 'Часть 1', 'История.docx'],
        ['S2', 'Часть 2', 'История.docx'],
      ],
    );
    for (const hidden of ['ownerId', 'claimToken', 'inputHash', 'idempotencyKey', 'costUsd']) {
      assert.ok(!(hidden in view), hidden);
    }

    const history = (await (await call(owner, '/runs')).json()) as {
      runs: Array<{ id: string; title: string | null; subject: string } & Record<string, unknown>>;
    };
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0]?.subject, 'История');
    assert.ok(!('result' in history.runs[0]!));

    // Чужой — 404 везде.
    assert.equal((await call(stranger, '/runs')).status, 404);
    assert.equal((await call(stranger, `/runs/${run.id}`)).status, 404);
    assert.equal(
      (
        await call(stranger, '/runs/quote', {
          method: 'POST',
          body: JSON.stringify({ operation: 'table', input }),
        })
      ).status,
      404,
    );
    assert.equal((await call(stranger, `/runs/${run.id}`, { method: 'DELETE' })).status, 404);

    assert.equal((await call(owner, `/runs/${run.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await call(owner, `/runs/${run.id}`)).status, 404);
  } finally {
    app.close();
  }
});

test('тест и проверка по HTTP: ключи скрыты до сдачи, проверка за кредиты с ценой, прогресс; чужой — 404', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'quiz-owner@example.com');
    const stranger = await signup(app.base, 'quiz-stranger@example.com');
    const headers = (token: string) => ({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    });
    const me = (await (
      await fetch(`${app.base}/api/auth/me`, { headers: headers(owner) })
    ).json()) as { user: { id: string } };
    await app.builderStore.createSolution(
      toolSolution('study-quiz', me.user.id),
      {
        solutionId: 'study-quiz',
        number: 1,
        config: STUDY_CONFIG,
        createdAt: new Date().toISOString(),
      },
      [],
    );
    const call = (token: string, path: string, init: RequestInit = {}) =>
      fetch(`${app.base}/api/solutions/study-quiz${path}`, { ...init, headers: headers(token) });
    const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
    const waitFor = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
      let value = await read();
      // Демо-режим шлюза имитирует поток с паузами — ждём до 15 секунд.
      for (let i = 0; i < 300 && !done(value); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        value = await read();
      }
      return value;
    };

    const uploaded = await json<{ material: { id: string } }>(
      await call(owner, '/materials', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Биология.pdf',
          format: 'pdf',
          sizeBytes: 9000,
          sections: [
            { label: 'Стр. 1', text: 'Клетка — основная единица строения всех живых организмов.' },
            { label: 'Стр. 2', text: 'Ядро хранит наследственную информацию в молекулах ДНК.' },
          ],
        }),
      }),
    );
    const input = {
      subject: 'Биология',
      materials: [{ id: uploaded.material.id }],
      count: 3,
      format: 'mixed',
    };
    const { quote } = await json<{ quote: { maxCredits: number } }>(
      await call(owner, '/runs/quote', {
        method: 'POST',
        body: JSON.stringify({ operation: 'quiz', input }),
      }),
    );
    const started = await call(owner, '/runs', {
      method: 'POST',
      body: JSON.stringify({
        operation: 'quiz',
        input,
        idempotencyKey: 'quiz-http-0001',
        acceptedMaxCredits: quote.maxCredits,
      }),
    });
    assert.equal(started.status, 202);
    const runId = (await json<{ run: { id: string } }>(started)).run.id;
    const run = await waitFor(
      async () =>
        (
          await json<{ run: { status: string; result: unknown } }>(
            await call(owner, `/runs/${runId}`),
          )
        ).run,
      (value) => value.status === 'done' || value.status === 'failed',
    );
    assert.equal(run.status, 'done', JSON.stringify(run));
    // Результат теста для сайта — без ключей.
    for (const secret of ['correctIndex', 'explanation', 'evidence', 'keyPoints']) {
      assert.ok(!JSON.stringify(run.result).includes(secret), secret);
    }

    // Служебная операция через общий API не запускается.
    const internal = await call(owner, '/runs/quote', {
      method: 'POST',
      body: JSON.stringify({ operation: 'grade', input: { attemptId: 'x' } }),
    });
    assert.equal(internal.status, 404);

    const created = await call(owner, `/runs/${runId}/attempts`, { method: 'POST', body: '{}' });
    assert.equal(created.status, 201);
    const attempt = (
      await json<{
        attempt: { id: string; questions: Array<{ id: string; type: string; options?: string[] }> };
      }>(created)
    ).attempt;
    assert.ok(!JSON.stringify(attempt).includes('correctIndex'));
    const [first, second, third] = attempt.questions;
    assert.equal(first?.type, 'choice');
    assert.equal(second?.type, 'open');

    const invalid = await call(owner, `/attempts/${attempt.id}/answers`, {
      method: 'PUT',
      body: JSON.stringify({ answers: { q99: { selected: 0 } } }),
    });
    assert.equal(invalid.status, 400);

    const submitted = await json<{
      attempt: {
        status: string;
        results: Array<{ verdict: string }>;
        questions: Array<{ correctIndex?: number }>;
      };
    }>(
      await call(owner, `/attempts/${attempt.id}/submit`, {
        method: 'POST',
        body: JSON.stringify({
          answers: {
            [first!.id]: { selected: 0 },
            [second!.id]: { text: 'Ядро хранит наследственную информацию в молекулах ДНК.' },
            [third!.id]: { selected: 1 },
          },
        }),
      }),
    );
    assert.equal(submitted.attempt.status, 'submitted');
    assert.deepEqual(
      submitted.attempt.results.map((item) => item.verdict),
      ['correct', 'pending', 'incorrect'],
    );
    assert.equal(submitted.attempt.questions[0]?.correctIndex, 0);

    // Проверка открытого ответа: без принятой цены — 409, с ценой — запуск.
    const gradeQuote = await json<{ quote: { maxCredits: number } }>(
      await call(owner, `/attempts/${attempt.id}/grade/quote`, { method: 'POST', body: '{}' }),
    );
    const noPrice = await call(owner, `/attempts/${attempt.id}/grade`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'grade-http-0001', acceptedMaxCredits: 0 }),
    });
    assert.equal(noPrice.status, 409);
    const grading = await call(owner, `/attempts/${attempt.id}/grade`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: 'grade-http-0002',
        acceptedMaxCredits: gradeQuote.quote.maxCredits,
      }),
    });
    assert.equal(grading.status, 202);
    const graded = await waitFor(
      async () =>
        (
          await json<{
            attempt: { status: string; results: Array<{ verdict: string }>; score: number };
          }>(await call(owner, `/attempts/${attempt.id}`))
        ).attempt,
      (value) => value.status === 'graded',
    );
    assert.equal(graded.status, 'graded');
    assert.equal(graded.results[1]?.verdict, 'correct');
    assert.equal(graded.score, 2);

    const progress = await json<{
      progress: {
        totals: { completed: number; answered: number };
        topics: unknown[];
        history: unknown[];
      };
    }>(await call(owner, '/progress'));
    assert.equal(progress.progress.totals.completed, 1);
    assert.equal(progress.progress.totals.answered, 3);
    assert.ok(progress.progress.topics.length > 0);
    assert.equal(progress.progress.history.length, 1);
    const listed = await json<{ attempts: Array<{ id: string }> }>(
      await call(owner, `/attempts?runId=${runId}`),
    );
    assert.deepEqual(
      listed.attempts.map((item) => item.id),
      [attempt.id],
    );

    // Чужой — 404 везде.
    for (const [path, init] of [
      [`/attempts/${attempt.id}`, {}],
      [`/attempts/${attempt.id}/submit`, { method: 'POST', body: '{}' }],
      [`/attempts/${attempt.id}/grade/quote`, { method: 'POST', body: '{}' }],
      [`/runs/${runId}/attempts`, { method: 'POST', body: '{}' }],
      ['/progress', {}],
      ['/attempts', {}],
    ] as const) {
      assert.equal((await call(stranger, path, init)).status, 404, path);
    }
  } finally {
    app.close();
  }
});

test('заготовка ниши по HTTP: каталог, создание без модели, запуск закрыт, пока есть метки', async () => {
  const app = await start();
  try {
    const token = await signup(app.base, 'starter-owner@example.com');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`${app.base}/api/solutions${path}`, { ...init, headers: auth });

    const anonymous = await fetch(`${app.base}/api/solutions/starters`);
    assert.equal(anonymous.status, 401);
    const catalog = (await (await call('/starters')).json()) as {
      starters: Array<{ id: string; label: string; booking: boolean }>;
    };
    assert.equal(catalog.starters.length, 6);
    assert.equal(catalog.starters[0]?.label, 'Салон красоты или барбершоп');

    for (const body of [{}, { starter: 'casino' }, { starter: 'beauty', admin: true }]) {
      const bad = await call('/from-starter', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(bad.status, 400, JSON.stringify(body));
    }

    const created = await call('/from-starter', {
      method: 'POST',
      body: JSON.stringify({ starter: 'beauty', name: 'Салон «Лиза»', timeZone: 'Asia/Tashkent' }),
    });
    assert.equal(created.status, 201);
    const { solution } = (await created.json()) as {
      solution: { id: string; kind: string; template: string; status: string; name: string };
    };
    assert.equal(solution.kind, 'assistant');
    assert.equal(solution.template, 'customer_bot');
    assert.equal(solution.status, 'draft');
    assert.equal(solution.name, 'Салон «Лиза»');
    // Метка заготовки — для анонимной воронки /admin (services/funnel-stats.ts).
    assert.equal((solution as unknown as { bot: { starter?: string } }).bot.starter, 'beauty');

    // Бот с приветствием; запись — выключена, с услугами ниши и поясом из браузера.
    const bot = (
      solution as unknown as {
        bot: {
          greeting: string;
          quickReplies: string[];
          worker: { enabled: boolean; timeZone: string; services: Array<{ key: string }> };
        };
      }
    ).bot;
    assert.match(bot.greeting, /^Здравствуйте!/);
    assert.ok(bot.quickReplies.length > 0);
    assert.equal(bot.worker.enabled, false);
    assert.equal(bot.worker.timeZone, 'Asia/Tashkent');
    assert.ok(bot.worker.services.some((item) => item.key === 'manicure'));
    const view = (await (await call(`/${solution.id}`)).json()) as {
      config: { knowledge: string; boundaries: { handoff: string[]; critical: string[] } };
      cases: unknown[];
      readiness: { ready: boolean; reason: string; placeholders: number };
    };
    assert.match(view.config.knowledge, /\[ЗАПОЛНИТЕ: цена\]/);
    assert.ok(view.config.boundaries.critical.length > 0);
    assert.equal(view.cases.length, 3);
    assert.equal(view.readiness.reason, 'placeholders');
    assert.ok(view.readiness.placeholders >= 3);

    const blocked = await call(`/${solution.id}/activate`, { method: 'POST' });
    assert.equal(blocked.status, 409);
    const refusal = (await blocked.json()) as {
      error: { code: string; details: { reason: string } };
    };
    assert.equal(refusal.error.code, 'not_ready');
    assert.equal(refusal.error.details.reason, 'placeholders');

    // Владелец вписал свои данные — дальше обычные правила (проверка на тест-кейсах).
    const full = (await (await call(`/${solution.id}`)).json()) as {
      config: Record<string, unknown>;
    };
    const saved = await call(`/${solution.id}/config`, {
      method: 'PUT',
      body: JSON.stringify({
        config: { ...full.config, knowledge: 'Женская стрижка — 6 000 ₸. Ежедневно 10:00–20:00.' },
      }),
    });
    assert.equal(saved.status, 200);
    const after = (await saved.json()) as { readiness: { reason: string } };
    assert.equal(after.readiness.reason, 'not_tested');
  } finally {
    app.close();
  }
});

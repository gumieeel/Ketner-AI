import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AnalysisView,
  Offer,
  PlanStepStatus,
  PlansSummary,
  PlanView,
  Question,
} from '@/features/discovery/api';
import { useAuth } from '@/features/auth/auth-store';
import { readDraft, saveDraft } from '@/features/discovery/draft';
import { setSiteFeatures } from '@/lib/features';
import { setProductSwitchesForTests } from '@/lib/product-switches';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const QUESTIONS: Question[] = [
  {
    id: 'q1',
    text: 'Где сейчас хранятся заказы?',
    reason: 'От этого зависят интеграции',
    optional: false,
    kind: 'text',
  },
  {
    id: 'q2',
    text: 'Как вы отвечаете покупателям?',
    reason: '',
    optional: true,
    kind: 'choice',
    options: ['Почта', 'Мессенджеры'],
  },
];

const stage = (status: 'pending' | 'running' | 'done' | 'failed', extra = {}) => ({
  status,
  model: status === 'done' ? { id: 'ketner-mini', name: 'GPT-6 Luna' } : null,
  attempts: status === 'pending' ? 0 : 1,
  error: null,
  startedAt: null,
  finishedAt: null,
  ...extra,
});

function analysis(patch: Partial<AnalysisView> = {}): AnalysisView {
  return {
    id: 'a1',
    status: 'needs_answers',
    mode: 'free',
    language: 'ru',
    guest: true,
    inputText: 'Веду интернет-магазин, отвечаю покупателям вручную.',
    context: { domain: 'Интернет-магазин', summary: '' },
    questions: QUESTIONS,
    answers: {},
    summary: null,
    coverage: null,
    source: null,
    saved: false,
    stages: { context: stage('done'), discovery: stage('pending') },
    opportunities: [],
    cost: { chargedCredits: 0, sponsored: true },
    createdAt: '2026-10-30T10:00:00.000Z',
    updatedAt: '2026-10-30T10:00:00.000Z',
    ...patch,
  };
}

const READY_PATCH: Partial<AnalysisView> = {
  status: 'ready',
  answers: { q1: { value: 'В таблице' }, q2: { skipped: true } },
  summary: 'Больше всего поможет ИИ в ответах покупателям.',
  stages: { context: stage('done'), discovery: stage('done') },
  opportunities: [
    {
      id: 'o1',
      position: 1,
      title: 'Черновики ответов',
      area: null,
      recipe: null,
      problem: 'Однотипные вопросы',
      solution: 'ИИ пишет черновик, вы проверяете',
      requires: ['text_generation'],
      otherRequirement: null,
      dataNeeded: ['Примеры прошлых ответов'],
      integrationsNeeded: [],
      effort: 'low',
      effortReason: 'Хватит чата',
      risks: ['Неточный ответ без проверки'],
      limitations: ['Не видит заказы'],
      successCriteria: ['Ответ готов за минуту'],
      firstStep: 'Соберите 10 частых вопросов',
      feasibilityStatus: 'ready',
      feasibility: {
        status: 'ready',
        blockers: [],
        available: [
          { capability: 'text_generation', label: 'Текст', hint: 'Есть в чате', status: 'ready' },
        ],
      },
      impact: {
        kind: 'estimate',
        hoursPerWeek: [2, 4],
        formula: '40 раз в неделю × 10 мин × 30–60% работы берёт на себя ИИ',
        inputs: [
          { label: 'Как часто', value: '40 раз в неделю', source: 'user' },
          { label: 'Время за раз', value: '10 мин', source: 'user' },
        ],
        assumptions: ['Время на настройку решения не учтено.'],
        benefit: 'Быстрее отвечать',
        note: 'Это прогноз, а не измеренный результат.',
      },
      priority: 0,
    },
    {
      id: 'o2',
      position: 0,
      title: 'Автоответы в почте',
      area: null,
      recipe: null,
      problem: 'Однотипные письма',
      solution: 'ИИ отвечает сам',
      requires: ['email'],
      otherRequirement: null,
      dataNeeded: [],
      integrationsNeeded: ['Почта'],
      effort: 'high',
      effortReason: '',
      risks: [],
      limitations: [],
      successCriteria: [],
      firstStep: 'Подключите почту',
      feasibilityStatus: 'not_supported',
      feasibility: {
        status: 'not_supported',
        blockers: [
          {
            capability: 'email',
            label: 'Работа с почтой',
            hint: 'Ketner не подключается к почте',
            status: 'not_supported',
          },
        ],
        available: [],
      },
      impact: {
        kind: 'qualitative',
        benefit: 'Меньше ручных ответов',
        missing: 'Чтобы оценить экономию времени, укажите, как часто вы делаете задачу.',
        note: 'Это прогноз, а не измеренный результат.',
      },
      priority: 1,
    },
  ],
};

function plan(patch: Partial<PlanView> = {}): PlanView {
  return {
    id: 'p1',
    analysisId: 'a1',
    opportunityId: 'o1',
    opportunityTitle: 'Черновики ответов',
    kind: 'brief',
    status: 'ready',
    summary: 'Начните с черновиков в чате.',
    steps: [
      {
        id: 's1',
        title: 'Соберите вопросы',
        description: 'Десять частых вопросов',
        dependsOn: [],
        doneWhen: 'Есть список',
        status: 'todo',
        updatedAt: null,
      },
      {
        id: 's2',
        title: 'Попробуйте в чате',
        description: '',
        dependsOn: ['s1'],
        doneWhen: 'Есть черновик',
        status: 'todo',
        updatedAt: null,
      },
      {
        id: 's3',
        title: 'Сравните время',
        description: '',
        dependsOn: ['s1', 's2'],
        doneWhen: '',
        status: 'todo',
        updatedAt: null,
      },
    ],
    risks: ['Ошибки в ответах'],
    successCriteria: ['Ответ за минуту'],
    model: { id: 'ketner-mini', name: 'GPT-6 Luna' },
    error: null,
    cost: { chargedCredits: 0, sponsored: true },
    createdAt: '2026-10-30T11:00:00.000Z',
    updatedAt: '2026-10-30T11:00:00.000Z',
    ...patch,
  };
}

const FREE_PLANS: PlansSummary = {
  offer: {
    free: { available: true, model: 'GPT-6 Luna' },
    paid: {
      model: 'MiMo-V2.6 Pro',
      typicalCredits: 5,
      maxCredits: 15,
      loginRequired: true,
      confirmationRequired: false,
    },
  },
  items: [],
};

const FREE_OFFER: Offer = {
  free: { available: true, model: 'GPT-6 Luna' },
  tier: null,
  loginRequired: true,
};

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  headers: Record<string, string>;
}

/** Фейковый сервер `/api/analyses`: состояние анализа меняется действиями, как на сервере. */
function installDiscoveryApi(options: {
  offer?: Offer;
  view?: AnalysisView | null;
  rerun?: unknown;
  retry?: unknown;
  createError?: { status: number; code: string; message: string; details?: unknown };
  plans?: PlansSummary | null;
  suggested?: unknown[];
  paidTier?: boolean;
}) {
  const calls: Call[] = [];
  const state: { view: AnalysisView | null; plan: PlanView | null } = {
    view: options.view ?? null,
    plan: null,
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({
      method,
      path: url.pathname,
      body,
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    const path = url.pathname.replace(/^\/api\/analyses/, '');
    if (url.pathname === '/api/scenarios/suggested') {
      return options.suggested
        ? json(200, { suggested: options.suggested })
        : json(503, { error: { code: 'feature_unavailable', message: 'Недоступно' } });
    }
    if (path === '/offer') return json(200, options.offer ?? FREE_OFFER);
    if (path === '' && method === 'GET') {
      const items = state.view
        ? [
            {
              id: state.view.id,
              status: state.view.status,
              mode: state.view.mode,
              title: state.view.context?.domain ?? state.view.inputText,
              excerpt: state.view.inputText,
              saved: state.view.saved,
              createdAt: state.view.createdAt,
              updatedAt: state.view.updatedAt,
            },
          ]
        : [];
      return json(200, { analyses: items });
    }
    if (path === '' && method === 'POST') {
      if (options.createError) {
        const { status, ...error } = options.createError;
        return json(status, { error });
      }
      state.view = analysis({ status: 'needs_answers' });
      return json(202, { analysis: state.view });
    }
    if (!state.view || path.split('/')[1] !== state.view.id) {
      return json(404, { error: { code: 'analysis_not_found', message: 'Не найден' } });
    }
    const view = state.view;
    if (path === `/${view.id}` && method === 'GET') {
      return json(200, {
        analysis: view,
        paidTier: options.paidTier ?? false,
        rerun: options.rerun ?? null,
        retry: options.retry ?? null,
        plans: options.plans
          ? {
              ...options.plans,
              items: state.plan
                ? [
                    {
                      id: state.plan.id,
                      opportunityId: state.plan.opportunityId,
                      kind: state.plan.kind,
                      status: state.plan.status,
                    },
                  ]
                : options.plans.items,
            }
          : null,
      });
    }
    if (path === `/${view.id}` && method === 'PATCH') {
      state.view = { ...view, saved: body?.saved === true };
      return json(200, { analysis: state.view });
    }
    if (path === `/${view.id}` && method === 'DELETE') {
      state.view = null;
      return new Response(null, { status: 204 });
    }
    const planMatch = path.match(/^\/[^/]+\/opportunities\/([^/]+)\/plan$/);
    if (planMatch && method === 'POST') {
      state.plan = plan({
        opportunityId: planMatch[1],
        kind: body?.confirm ? 'full' : 'brief',
      });
      return json(202, { plan: state.plan });
    }
    const planPath = path.match(/^\/[^/]+\/plans\/([^/]+)(\/steps\/([^/]+))?$/);
    if (planPath) {
      if (!state.plan || state.plan.id !== planPath[1]) {
        return json(404, { error: { code: 'plan_not_found', message: '' } });
      }
      if (planPath[3] && method === 'PATCH') {
        state.plan = {
          ...state.plan,
          steps: state.plan.steps.map((step) =>
            step.id === planPath[3] ? { ...step, status: body?.status as PlanStepStatus } : step,
          ),
        };
      }
      return json(200, { plan: state.plan, retry: null });
    }
    if (path.endsWith('/answers') && method === 'PUT') {
      state.view = { ...view, answers: body?.answers as AnalysisView['answers'] };
      return json(200, { analysis: state.view });
    }
    if (path.endsWith('/continue')) {
      state.view = { ...view, ...READY_PATCH, answers: body?.answers as AnalysisView['answers'] };
      return json(202, { analysis: state.view, rerun: true });
    }
    if (path.endsWith('/retry')) {
      state.view = { ...view, ...READY_PATCH };
      return json(202, { analysis: state.view });
    }
    return json(404, { error: { code: 'not_found', message: '' } });
  });
  return { calls, state };
}

describe('анализ задачи: начало, вопросы, результат', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('начало: описание, бесплатный анализ дня с моделью; запуск с ключом идемпотентности', async () => {
    saveDraft('Веду интернет-магазин, отвечаю покупателям вручную.');
    const api = installDiscoveryApi({});
    renderRoute('/analyses/new');

    expect(
      screen.getByRole('heading', { level: 1, name: 'Проверим, где ИИ поможет' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Веду интернет-магазин, отвечаю покупателям вручную.'),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        'Модель GPT-6 Luna. Один такой анализ в сутки, бесплатный лимит не расходуется.',
      ),
    ).toBeInTheDocument();
    // Анализ одного вида (B6): выбора «за кредиты» и «глубокий» нет.
    expect(screen.queryByText(/кредит/)).toBeNull();
    expect(screen.queryByText(/Глубокий|расширенный/i)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Войти и запустить' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Начать анализ' }));
    expect(await screen.findByRole('heading', { name: 'Пара уточнений' })).toBeInTheDocument();
    const create = api.calls.find(
      (call) => call.method === 'POST' && call.path === '/api/analyses',
    );
    expect(create?.body).toMatchObject({ text: expect.stringContaining('интернет-магазин') });
    expect(create?.body).not.toHaveProperty('mode');
    expect(create?.headers['Idempotency-Key']).toMatch(/^an_[A-Za-z0-9]{8,}/);
    expect(readDraft()).toBeNull();
  });

  it('бесплатный анализ недоступен: причина, время сброса; гостю — вход, аккаунту — тариф', async () => {
    saveDraft('Веду интернет-магазин, отвечаю покупателям вручную.');
    installDiscoveryApi({
      offer: {
        ...FREE_OFFER,
        free: {
          available: false,
          reason: 'budget_exhausted',
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      },
    });
    renderRoute('/analyses/new');
    expect(
      await screen.findByText('Лимит бесплатных анализов на сегодня исчерпан. Приходите завтра.'),
    ).toBeInTheDocument();
    expect(screen.getByText(/Новые станут доступны .*после \d\d:\d\d\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Начать анализ' })).toBeNull();
    expect(
      screen.getByRole('link', { name: 'Войдите — на тарифе анализов в сутки больше' }),
    ).toHaveAttribute('href', '/login?redirect=%2Fanalyses%2Fnew');
  });

  it('аккаунт без тарифа, бесплатный на сегодня использован: ссылка на тарифы', async () => {
    saveDraft('Веду интернет-магазин, отвечаю покупателям вручную.');
    installDiscoveryApi({
      offer: {
        free: {
          available: false,
          reason: 'daily_limit',
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        tier: null,
        loginRequired: false,
      },
    });
    renderRoute('/analyses/new');
    expect(
      await screen.findByRole('link', {
        name: 'Больше анализов в сутки и полный план — на тарифе',
      }),
    ).toHaveAttribute('href', '/pricing');
  });

  it('анализ по тарифу: сколько в сутки и сколько запущено; исчерпано — без кнопки', async () => {
    saveDraft('Веду интернет-магазин, отвечаю покупателям вручную.');
    const tier = {
      id: 'start' as const,
      name: 'Start',
      perDay: 3,
      usedToday: 1,
      model: 'Claude Sonnet 5.5',
    };
    const first = installDiscoveryApi({
      offer: { free: null, tier: { ...tier, available: true } },
    });
    const view = renderRoute('/analyses/new');
    expect(await screen.findByRole('heading', { name: 'Анализ по тарифу Start' })).toBeVisible();
    expect(
      screen.getByText(
        'Сегодня запущено 1 из 3. Возможности ищет модель Claude Sonnet 5.5, план — полный.',
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Начать анализ' }));
    await screen.findByRole('heading', { name: 'Пара уточнений' });
    const create = first.calls.find(
      (call) => call.method === 'POST' && call.path === '/api/analyses',
    );
    expect(create?.body).not.toHaveProperty('mode');
    expect(create?.body).not.toHaveProperty('confirm', true);
    view.unmount();

    saveDraft('Веду интернет-магазин, отвечаю покупателям вручную.');
    installDiscoveryApi({
      offer: {
        free: null,
        tier: {
          ...tier,
          usedToday: 3,
          available: false,
          reason: 'month',
          resetsAt: '2026-12-01T00:00:00.000Z',
        },
      },
    });
    renderRoute('/analyses/new');
    expect(
      await screen.findByText('На этот месяц анализы по тарифу закончились, обновятся 1-го.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Начать анализ' })).toBeNull();
  });

  it('вопросы по одному, как в разговоре: реплика, цель вопроса, прогресс; черновик на сервере', async () => {
    const api = installDiscoveryApi({
      view: analysis({
        context: {
          domain: 'Интернет-магазин',
          summary: '',
          intro: 'Понял. Давайте разберёмся, как сейчас поступают заявки.',
        },
      }),
    });
    const first = renderRoute('/analyses/a1');
    expect(
      await screen.findByText('Понял. Давайте разберёмся, как сейчас поступают заявки.'),
    ).toBeInTheDocument();
    expect(screen.getByText('0 из 2')).toBeInTheDocument();
    expect(
      screen.getByText('Вопрос 1 из 2, Зачем: От этого зависят интеграции'),
    ).toBeInTheDocument();
    // Второй вопрос ещё не показан: по одному за раз.
    expect(screen.queryByText('Как вы отвечаете покупателям?')).toBeNull();

    const field = screen.getByRole('textbox', { name: 'Где сейчас хранятся заказы?' });
    fireEvent.change(field, { target: { value: 'В Google Таблицах' } });
    fireEvent.click(screen.getByRole('button', { name: 'Дальше' }));

    expect(await screen.findByText('Вопрос 2 из 2')).toBeInTheDocument();
    expect(screen.getByText('1 из 2')).toBeInTheDocument();
    // Ответ остался в разговоре.
    expect(screen.getByText('В Google Таблицах')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Мессенджеры' }));
    expect(await screen.findByRole('button', { name: 'Показать результат' })).toBeInTheDocument();

    await waitFor(
      () =>
        expect(api.calls.filter((call) => call.method === 'PUT').at(-1)?.body).toEqual({
          answers: { q1: { value: 'В Google Таблицах' }, q2: { value: 'Мессенджеры' } },
        }),
      { timeout: 3000 },
    );
    // Модель не вызывалась: только черновик.
    expect(api.calls.some((call) => call.path.endsWith('/continue'))).toBe(false);

    // После перезагрузки разговор продолжается с того же места; ответ можно изменить.
    first.unmount();
    renderRoute('/analyses/a1');
    expect(await screen.findByRole('button', { name: 'Показать результат' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Изменить: Где сейчас хранятся заказы?' }));
    expect(screen.getByRole('textbox', { name: 'Где сейчас хранятся заказы?' })).toHaveValue(
      'В Google Таблицах',
    );
  });

  it('результат начинается с профиля бизнеса, проблем и объёма внедрения', async () => {
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        context: {
          domain: 'Интернет-магазин одежды',
          summary: 'Клиенты пишут в мессенджеры, заказы ведутся в таблице.',
          tools: [
            { text: 'WhatsApp', source: 'user' },
            { text: 'Google Таблицы', source: 'user' },
          ],
          recurringProcesses: [
            {
              title: 'Заказ',
              steps: ['Клиент пишет в WhatsApp', 'Менеджер отвечает', 'Заказ в таблицу'],
            },
          ],
        },
      }),
    });
    renderRoute('/analyses/a1');

    const profile = (await screen.findByRole('heading', { name: 'Ваш бизнес' })).closest(
      'section',
    )!;
    expect(within(profile).getByText('Интернет-магазин одежды')).toBeInTheDocument();
    expect(
      within(profile).getByText('Клиент пишет в WhatsApp → Менеджер отвечает → Заказ в таблицу'),
    ).toBeInTheDocument();
    expect(within(profile).getByText('Google Таблицы')).toBeInTheDocument();

    const problems = screen
      .getByRole('heading', { name: 'Что отнимает время' })
      .closest('section')!;
    expect(within(problems).getByText('Однотипные вопросы')).toBeInTheDocument();

    const scope = screen.getByRole('heading', { name: 'Объём внедрения' }).closest('section')!;
    expect(
      within(scope).getByText('Можно сделать сейчас: 1, Пока не поддерживается: 1'),
    ).toBeInTheDocument();
    // Сводка следует статусам: одна из двух возможностей не поддерживается — «всё можно
    // запустить» и «интеграции не нужны» было бы неправдой; недостающая интеграция названа.
    expect(
      within(scope).getByText('Для того, что можно сделать сейчас, внешние интеграции не нужны'),
    ).toBeInTheDocument();
    expect(within(scope).getByText('Пока нет в Ketner')).toBeInTheDocument();
    expect(within(scope).getByText('Почта')).toBeInTheDocument();
    expect(
      within(scope).getByText(
        'Можно запустить 1 из 2. Остальное ждёт интеграций, которых в Ketner пока нет.',
      ),
    ).toBeInTheDocument();
    expect(within(scope).queryByText(/всё можно запустить/)).toBeNull();
  });

  it('экран результата: итог, время анализа, экономия по числам, «Рекомендуем начать», остальное по кнопке', async () => {
    const [drafts, mail] = READY_PATCH.opportunities ?? [];
    const extra = (id: string, title: string, priority: number) => ({
      ...drafts!,
      id,
      title,
      priority,
      impact: { kind: 'qualitative' as const, benefit: 'польза', missing: '', note: '' },
    });
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        stages: {
          context: stage('done', {
            startedAt: '2026-11-06T10:00:00.000Z',
            finishedAt: '2026-11-06T10:00:40.000Z',
          }),
          discovery: stage('done', {
            startedAt: '2026-11-06T10:05:00.000Z',
            finishedAt: '2026-11-06T10:06:34.000Z',
          }),
        },
        opportunities: [drafts!, mail!, extra('o3', 'Третья', 3), extra('o4', 'Четвёртая', 4)],
      }),
    });
    renderRoute('/analyses/a1');

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Анализ завершён' }),
    ).toBeInTheDocument();
    // Время — только работа этапов (40 с + 94 с), без паузы на ответы.
    expect(screen.getByText('2 мин 14 сек')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Назад к анализам' })).toHaveAttribute(
      'href',
      '/analyses',
    );
    const summary = screen.getByRole('heading', { name: 'Краткое резюме' }).closest('section')!;
    expect(within(summary).getByText('Потенциальная экономия времени')).toBeInTheDocument();
    expect(within(summary).getByText('≈ 2–4 ч в неделю')).toBeInTheDocument();

    const featured = screen.getByText('Рекомендуем начать').closest('li')!;
    expect(within(featured).getByRole('heading', { name: 'Черновики ответов' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Четвёртая' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ещё возможности: 1' }));
    expect(screen.getByRole('heading', { name: 'Четвёртая' })).toBeVisible();

    const aside = screen.getByRole('complementary', { name: 'Что дальше' });
    expect(within(aside).getByRole('heading', { name: 'Ваш план внедрения' })).toBeVisible();
    expect(within(aside).getByRole('heading', { name: 'Сохранить анализ' })).toBeVisible();
    expect(within(aside).getByRole('link', { name: 'Войти и перейти к решениям' })).toHaveAttribute(
      'href',
      '/login?redirect=%2Fanalyses%2Fa1',
    );
  });

  it('пропуск: необязательный — «Пропустить», обязательный — «Не знаю»; результат по кнопке', async () => {
    const api = installDiscoveryApi({ view: analysis() });
    renderRoute('/analyses/a1');
    // Реплики модели нет — общая.
    expect(
      await screen.findByText(
        'Понял. Уточню пару деталей, чтобы рекомендации подошли именно вашему бизнесу.',
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Не знаю — пропустить' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Пропустить' }));
    expect(screen.getAllByText('Пропущено')).toHaveLength(2);
    expect(api.calls.some((call) => call.path.endsWith('/continue'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Показать результат' }));
    expect(await screen.findByRole('heading', { name: 'Возможности для вас' })).toBeInTheDocument();
    const sent = api.calls.find((call) => call.path.endsWith('/continue'));
    expect(sent?.body).toEqual({ answers: { q1: { skipped: true }, q2: { skipped: true } } });
  });

  it('анализ по плану: главная рекомендация с «Приступить к автоматизации», карта областей, сайт', async () => {
    const [draftsCard, mailCard] = READY_PATCH.opportunities ?? [];
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        source: { url: 'https://www.lisa.kz/', ok: true, title: 'Лиса' },
        coverage: [
          { area: 'clients', status: 'found', opportunities: 2, note: 'Вопросы покупателей' },
          { area: 'sales', status: 'unclear', opportunities: 0, note: '' },
          { area: 'content', status: 'not_relevant', opportunities: 0, note: 'Не ведёт соцсети' },
          { area: 'documents', status: 'unclear', opportunities: 0, note: '' },
          { area: 'routine', status: 'unclear', opportunities: 0, note: '' },
        ],
        opportunities: [
          { ...mailCard!, area: 'clients', recipe: null },
          { ...draftsCard!, area: 'clients', recipe: 'customer_bot' },
        ],
      }),
    });
    renderRoute('/analyses/a1');

    expect(await screen.findByText('Рекомендуем начать')).toBeInTheDocument();
    expect(screen.getByText('Прочитали сайт lisa.kz.')).toBeInTheDocument();
    const main = screen.getByText('Рекомендуем начать').closest('li')!;
    expect(within(main).getByRole('heading', { name: 'Черновики ответов' })).toBeInTheDocument();
    // Без служебной подписи «Готовая автоматизация: …»: область и честная метка.
    expect(within(main).getByText('Клиенты и переписка')).toBeInTheDocument();
    expect(within(main).queryByText(/Готовая автоматизация/)).not.toBeInTheDocument();
    expect(within(main).getByText('Запускается сейчас')).toBeVisible();
    const mail = screen.getByRole('heading', { name: 'Автоответы в почте' }).closest('li')!;
    expect(within(mail).getByText('Скоро')).toBeVisible();
    expect(screen.queryByText(/Статус реализуемости считает Ketner/)).not.toBeInTheDocument();
    // Гость: запуск автоматизации — после входа, с возвратом к отчёту.
    expect(
      within(main).getByRole('link', { name: 'Войти и приступить к автоматизации' }),
    ).toHaveAttribute('href', `/login?redirect=${encodeURIComponent('/analyses/a1')}`);

    const map = screen.getByRole('heading', { name: 'Что проверил анализ' }).closest('section')!;
    const areas = within(map).getAllByRole('listitem');
    expect(areas).toHaveLength(5);
    expect(within(areas[0]!).getByText('Нашли: 2')).toBeInTheDocument();
    expect(within(areas[2]!).getByText('Не относится')).toBeInTheDocument();
    expect(within(areas[1]!).getByText('Мало сведений')).toBeInTheDocument();

    // Остальные возможности — ниже, без пометки; у возможности без рецепта кнопки запуска нет.
    const others = screen.getByRole('heading', { name: 'Автоответы в почте' }).closest('li')!;
    expect(within(others).queryByText('Рекомендуем начать')).toBeNull();
    expect(within(others).queryByText(/приступить/i)).not.toBeInTheDocument();
  });

  it('учебный помощник в отчёте: создать сразу, бесплатно и без цены черновика; создаётся инструмент', async () => {
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'student@example.com', name: 'Student', plan: 'credits' } as never,
    });
    const [draftsCard, mailCard] = READY_PATCH.opportunities ?? [];
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        coverage: [
          { area: 'clients', status: 'unclear', opportunities: 0, note: '' },
          { area: 'sales', status: 'unclear', opportunities: 0, note: '' },
          { area: 'content', status: 'unclear', opportunities: 0, note: '' },
          { area: 'documents', status: 'found', opportunities: 2, note: 'Учебные материалы' },
          { area: 'routine', status: 'unclear', opportunities: 0, note: '' },
        ],
        opportunities: [
          {
            ...draftsCard!,
            title: 'Подготовка к экзамену',
            area: 'documents',
            recipe: 'study_assistant',
          },
          { ...mailCard!, area: 'documents', recipe: null },
        ],
      }),
    });
    const discoveryFetch = globalThis.fetch;
    const posted: Array<Record<string, unknown> | null> = [];
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/solutions') return reply(200, { solutions: [] });
      // Цена черновика помощника недоступна — учебному помощнику она и не нужна.
      if (path === '/api/solutions/draft-quote') {
        return reply(503, { error: { code: 'unavailable', message: '' } });
      }
      if (path === '/api/solutions/from-opportunity') {
        posted.push(init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null);
        return reply(201, {
          solution: { id: 's9', type: 'tool', kind: 'tool', template: 'study_assistant' },
        });
      }
      if (path.startsWith('/api/solutions/s9')) {
        return reply(404, { error: { code: 'solution_not_found', message: '' } });
      }
      return discoveryFetch(input, init);
    });
    renderRoute('/analyses/a1');

    const main = (await screen.findByText('Рекомендуем начать')).closest('li')!;
    expect(within(main).getByText('Документы и отчёты')).toBeInTheDocument();
    expect(within(main).getByText('Запускается сейчас')).toBeVisible();
    expect(within(main).getByText(/Создаётся бесплатно/)).toBeInTheDocument();
    expect(within(main).queryByText(/Модель подготовит настройки/)).not.toBeInTheDocument();
    const create = within(main).getByRole('button', { name: 'Создать учебного помощника' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ analysisId: 'a1', opportunityId: draftsCard!.id });
  });

  it('агент для клиентов в отчёте ведёт в мастер: новый — на шаг 1, черновик — на шаг 2, работающий — в кабинет', async () => {
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner', plan: 'credits' } as never,
    });
    const [draftsCard] = READY_PATCH.opportunities ?? [];
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        opportunities: [
          { ...draftsCard!, area: 'clients', recipe: 'customer_bot' },
          {
            ...draftsCard!,
            id: 'op-draft',
            title: 'Запись через бота',
            area: 'clients',
            recipe: 'customer_bot',
          },
          {
            ...draftsCard!,
            id: 'op-active',
            title: 'Ответы ночью',
            area: 'clients',
            recipe: 'customer_bot',
          },
        ],
      }),
    });
    const discoveryFetch = globalThis.fetch;
    const posted: string[] = [];
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/solutions') {
        return reply(200, {
          solutions: [
            {
              id: 's-draft',
              status: 'draft',
              source: { analysisId: 'a1', opportunityId: 'op-draft' },
            },
            {
              id: 's-live',
              status: 'active',
              source: { analysisId: 'a1', opportunityId: 'op-active' },
            },
          ],
        });
      }
      if (path === '/api/solutions/draft-quote') {
        return reply(503, { error: { code: 'unavailable', message: '' } });
      }
      if (path.startsWith('/api/solutions/')) posted.push(path);
      return discoveryFetch(input, init);
    });
    renderRoute('/analyses/a1');

    // Новая возможность: ссылка на шаг 1, модель не вызывается до «Создать» в мастере.
    const main = (await screen.findByText('Рекомендуем начать')).closest('li')!;
    expect(
      await within(main).findByRole('link', { name: 'Приступить к автоматизации' }),
    ).toHaveAttribute('href', `/solutions/new?analysis=a1&opportunity=${draftsCard!.id}`);
    expect(within(main).queryByRole('button', { name: /приступить/i })).toBeNull();
    expect(within(main).queryByText(/Модель подготовит настройки/)).not.toBeInTheDocument();

    // Остальные карточки: кнопка — под «Подробнее».
    const MORE = /Подробнее/;
    const draft = screen.getByRole('heading', { name: 'Запись через бота' }).closest('li')!;
    fireEvent.click(within(draft).getByRole('button', { name: MORE }));
    expect(await within(draft).findByRole('link', { name: 'Открыть помощника' })).toHaveAttribute(
      'href',
      '/solutions/s-draft/setup',
    );
    const live = screen.getByRole('heading', { name: 'Ответы ночью' }).closest('li')!;
    fireEvent.click(within(live).getByRole('button', { name: MORE }));
    expect(await within(live).findByRole('link', { name: 'Открыть помощника' })).toHaveAttribute(
      'href',
      '/solutions/s-live',
    );
    expect(posted).toEqual([]);
  });

  it('результат: возможности со статусом реализуемости, цена; правка ответов — только при изменении и с ценой', async () => {
    const api = installDiscoveryApi({
      view: analysis({ ...READY_PATCH, guest: false }),
      rerun: { model: 'GPT-6 Luna', typicalCredits: 2, maxCredits: 7, loginRequired: false },
    });
    renderRoute('/analyses/a1');

    expect(await screen.findByRole('heading', { name: 'Возможности для вас' })).toBeInTheDocument();
    expect(screen.getByText('Бесплатно')).toBeInTheDocument();
    expect(screen.getByText('Один анализ в день — без оплаты')).toBeInTheDocument();
    const cards = screen
      .getAllByRole('listitem')
      .filter((item) => within(item).queryByRole('heading'));
    expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual([
      'Черновики ответов',
      'Автоответы в почте',
    ]);
    // Готовой автоматизации нет ни у одной: обе «скоро», не «можно сделать сейчас».
    expect(within(cards[0]).getByText('Скоро')).toBeVisible();
    expect(within(cards[1]).getByText('Скоро')).toBeVisible();
    expect(within(cards[0]).getAllByText(/≈ 2–4 ч в неделю/)[0]).toBeVisible();
    // Модели — в «Подробнее», а не в статусе этапа.
    expect(screen.queryByText(/готово, GPT-6 Luna/)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Модели анализа: Разбор задачи — GPT-6 Luna; Поиск возможностей — GPT-6 Luna.',
      ),
    ).not.toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Изменить ответы' }));
    const update = screen.getByRole('button', { name: 'Обновить анализ' });
    expect(update).toBeDisabled();
    expect(screen.getByText('Ответы не изменились — анализ остаётся прежним.')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: /Где сейчас хранятся заказы/ }), {
      target: { value: 'В 1С' },
    });
    expect(
      screen.getByText(/с новыми ответами \(GPT-6 Luna\) входит в бесплатный лимит/),
    ).toBeInTheDocument();
    expect(update).toBeEnabled();
    fireEvent.click(update);
    await waitFor(() =>
      expect(api.calls.find((call) => call.path.endsWith('/continue'))?.body).toEqual({
        answers: { q1: { value: 'В 1С' }, q2: { skipped: true } },
        confirm: true,
      }),
    );
  });

  it('отчёт: с чего начать, все поля возможности, польза с формулой; неподдерживаемое честно названо', async () => {
    installDiscoveryApi({ view: analysis({ ...READY_PATCH, guest: false }) });
    renderRoute('/analyses/a1');
    await screen.findByRole('heading', { name: 'Возможности для вас' });

    // План внедрения — только то, что можно сделать: шаг неподдерживаемой возможности не предлагается.
    const start = screen.getByRole('heading', { name: 'Ваш план внедрения' }).closest('section')!;
    expect(within(start as HTMLElement).getByText('Соберите 10 частых вопросов')).toBeVisible();
    expect(within(start as HTMLElement).queryByText('Подключите почту')).toBeNull();

    const card = screen.getByRole('heading', { name: 'Черновики ответов' }).closest('li')!;
    const more = within(card).getByRole('button', { name: 'Подробнее' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    // Что нужно от владельца для запуска — на виду, а не в «Подробнее».
    expect(within(card).getByTestId('launch-needs')).toHaveTextContent(
      'Для запуска нужно от вас: Примеры прошлых ответов',
    );
    expect(within(card).getByText('Однотипные вопросы')).not.toBeVisible();
    fireEvent.click(more);
    expect(within(card).getByRole('button', { name: 'Свернуть' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    for (const text of [
      'Однотипные вопросы',
      'Сложность низкая. Хватит чата',
      'Неточный ответ без проверки',
      'Не видит заказы',
      'Ответ готов за минуту',
      '40 раз в неделю × 10 мин × 30–60% работы берёт на себя ИИ',
      'Время на настройку решения не учтено.',
    ]) {
      expect(within(card).getByText(text)).toBeVisible();
    }
    expect(within(card).getByText(/Как часто: 40 раз в неделю/)).toBeVisible();
    expect(within(card).getAllByText(/из вашего описания/)).toHaveLength(2);

    // Неподдерживаемое: что именно Ketner не умеет; кнопок создания решения нет нигде.
    const unsupported = screen.getByRole('heading', { name: 'Автоответы в почте' }).closest('li')!;
    expect(
      within(unsupported).getByText(/Ketner пока не умеет этого сам: Работа с почтой\./),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /Создать решение/ })).toBeNull();
  });

  it('«Что можно поручить ИИ сразу»: вошедшему и когда есть что; гостю не спрашиваем', async () => {
    const suggested = [{ id: 'o1', described: { name: 'Заявки <b>с сайта</b>' } }];
    const guest = installDiscoveryApi({ view: analysis(READY_PATCH), suggested });
    const first = renderRoute('/analyses/a1');
    await screen.findByRole('link', { name: 'Войти, чтобы сохранить' });
    expect(guest.calls.some((call) => call.path === '/api/scenarios/suggested')).toBe(false);
    first.unmount();

    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'a@example.com', name: 'A', plan: 'credits' } as never,
    });
    installDiscoveryApi({ view: analysis({ ...READY_PATCH, guest: false }), suggested });
    const second = renderRoute('/analyses/a1');
    const section = await screen.findByRole('region', { name: 'Что можно поручить ИИ сразу' });
    expect(within(section).getByText('Заявки <b>с сайта</b>')).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'Посмотреть шаги' })).toHaveAttribute(
      'href',
      '/scenarios/new?analysis=a1',
    );
    second.unmount();

    // Сценарии закрыты: отчёт прежний.
    installDiscoveryApi({ view: analysis({ ...READY_PATCH, guest: false }) });
    renderRoute('/analyses/a1');
    await screen.findByRole('button', { name: 'Сохранить анализ' });
    expect(screen.queryByRole('region', { name: 'Что можно поручить ИИ сразу' })).toBeNull();
  });

  it('разделы Ketner: причина, цена «от $10», кнопка раздела; закрыты — «Скоро» без кнопки; на тарифе — «уже входит»', async () => {
    const [draftsCard] = READY_PATCH.opportunities ?? [];
    const report = (launch: 'now' | 'soon', guest = false) =>
      analysis({
        ...READY_PATCH,
        guest,
        opportunities: [
          {
            ...draftsCard!,
            id: 'own-docs',
            title: 'КП и договор за минуту',
            area: 'documents',
            recipe: 'own_documents',
            section: { name: 'Документы', path: '/documents' },
            requires: ['own_documents'],
            launch,
            group: 'main',
            valueRank: 1,
            feasibilityStatus: launch === 'now' ? 'ready' : 'not_supported',
            feasibility: {
              status: launch === 'now' ? 'ready' : 'not_supported',
              available: [],
              blockers:
                launch === 'now'
                  ? []
                  : [
                      {
                        capability: 'own_documents',
                        label: 'Раздел Ketner «Документы»',
                        hint: 'Раздел готов и скоро откроется всем.',
                        status: 'not_supported',
                      },
                    ],
            },
          },
        ],
        ownServices: [
          {
            id: 'own_crm',
            path: '/customers',
            name: 'Клиенты и продажи',
            does: 'Загрузите клиентов из Excel.',
            reason: 'Записи у вас на бумаге.',
            launch,
          },
        ],
      });

    installDiscoveryApi({ view: report('now') });
    const open = renderRoute('/analyses/a1');
    const block = await screen.findByRole('region', { name: 'Что можно вести прямо в Ketner' });
    expect(block).toHaveTextContent('Все разделы входят в любой тариф, от $10 в месяц.');
    expect(block).toHaveTextContent('можно начать без тарифа');
    expect(within(block).getByRole('link', { name: 'Тарифы' })).toHaveAttribute('href', '/pricing');
    const crm = within(block).getByRole('listitem', { name: 'Клиенты и продажи' });
    expect(crm).toHaveTextContent('Записи у вас на бумаге.');
    expect(
      within(crm).getByRole('link', { name: 'Открыть раздел «Клиенты и продажи»' }),
    ).toHaveAttribute('href', '/customers');
    // Возможность от модели про раздел: та же кнопка и цена, помощника не создаём.
    const docs = screen.getByRole('heading', { name: 'КП и договор за минуту' }).closest('li')!;
    expect(within(docs).getByRole('link', { name: 'Открыть раздел «Документы»' })).toHaveAttribute(
      'href',
      '/documents',
    );
    expect(docs).toHaveTextContent('Раздел «Документы». Входит в любой тариф, от $10 в месяц.');
    expect(within(docs).getByText('Раздел Ketner')).toBeVisible();
    expect(within(docs).queryByText('Можно сделать самим в Ketner')).toBeNull();
    expect(within(docs).queryByRole('link', { name: /приступить/i })).toBeNull();
    open.unmount();

    // Гость: вход и тот же раздел.
    installDiscoveryApi({ view: report('now', true) });
    const guest = renderRoute('/analyses/a1');
    expect(
      await screen.findByRole('link', { name: 'Войти и открыть раздел «Клиенты и продажи»' }),
    ).toHaveAttribute('href', '/login?redirect=%2Fcustomers');
    guest.unmount();

    installDiscoveryApi({ view: report('soon') });
    const closed = renderRoute('/analyses/a1');
    const soon = await screen.findByRole('region', { name: 'Что можно вести прямо в Ketner' });
    expect(soon).toHaveTextContent('скоро откроются');
    expect(within(soon).getByText('Скоро')).toBeVisible();
    expect(within(soon).queryByRole('link', { name: /Открыть/ })).toBeNull();
    const later = screen.getByRole('heading', { name: 'КП и договор за минуту' }).closest('li')!;
    expect(later).toHaveTextContent('Готов и скоро откроется.');
    expect(later).not.toHaveTextContent('Ketner пока не умеет');
    expect(within(later).queryByText('Рекомендуем начать')).toBeNull();
    closed.unmount();

    installDiscoveryApi({ view: report('now'), paidTier: true });
    renderRoute('/analyses/a1');
    const paid = await screen.findByRole('region', { name: 'Что можно вести прямо в Ketner' });
    expect(paid).toHaveTextContent('Все разделы уже входят в ваш тариф.');
    expect(paid).not.toHaveTextContent('$10');
  });

  it('«Сохранить анализ»: в аккаунте — переключатель, гостю — вход', async () => {
    const api = installDiscoveryApi({ view: analysis({ ...READY_PATCH, guest: false }) });
    const first = renderRoute('/analyses/a1');
    const save = await screen.findByRole('button', { name: 'Сохранить анализ' });
    expect(save).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(save);
    expect(await screen.findByRole('button', { name: 'Сохранён' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(api.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ saved: true });
    first.unmount();

    installDiscoveryApi({ view: analysis(READY_PATCH) });
    renderRoute('/analyses/a1');
    expect(await screen.findByRole('link', { name: 'Войти, чтобы сохранить' })).toHaveAttribute(
      'href',
      '/login?redirect=%2Fanalyses%2Fa1',
    );
  });

  it('«Мои анализы»: сохранённые сверху, открыть и удалить с подтверждением', async () => {
    const api = installDiscoveryApi({ view: analysis({ ...READY_PATCH, saved: true }) });
    renderRoute('/analyses');
    expect(await screen.findByRole('heading', { level: 1, name: 'Мои анализы' })).toBeVisible();
    const saved = await screen.findByRole('heading', { level: 2, name: 'Сохранённые' });
    const link = within(saved.parentElement!).getByRole('link', { name: 'Интернет-магазин' });
    expect(link).toHaveAttribute('href', '/analyses/a1');
    expect(screen.getByText(/Готов,/)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Удалить: Интернет-магазин' }));
    const dialog = screen.getByRole('dialog', { name: 'Удалить анализ?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить' }));
    expect(await screen.findByText(/Анализов пока нет/)).toBeVisible();
    expect(
      api.calls.some((call) => call.method === 'DELETE' && call.path === '/api/analyses/a1'),
    ).toBe(true);
  });

  it('план: бесплатный краткий для одной возможности, у неподдерживаемой — нет; шаги со статусами', async () => {
    const api = installDiscoveryApi({ view: analysis(READY_PATCH), plans: FREE_PLANS });
    renderRoute('/analyses/a1');
    await screen.findByRole('heading', { name: 'Возможности для вас' });
    const supported = screen.getByRole('heading', { name: 'Черновики ответов' }).closest('li')!;
    const unsupported = screen.getByRole('heading', { name: 'Автоответы в почте' }).closest('li')!;
    expect(within(unsupported).queryByRole('button', { name: /план/i })).toBeNull();
    // «Создать помощника» у старого анализа — только пока открыт чат: помощник живёт в нём.
    expect(within(unsupported).queryByRole('link', { name: /помощника/ })).toBeNull();
    fireEvent.click(within(supported).getByRole('button', { name: 'Подробнее' }));
    expect(within(supported).queryByRole('link', { name: /помощника/ })).toBeNull();
    expect(
      within(supported).getByText('Бесплатно для одной возможности этого анализа'),
    ).toBeVisible();
    fireEvent.click(
      within(supported).getByRole('button', { name: 'Составить краткий план — бесплатно' }),
    );

    expect(
      await screen.findByRole('heading', { level: 1, name: 'План: Черновики ответов' }),
    ).toBeVisible();
    const create = api.calls.find((call) => call.path.endsWith('/opportunities/o1/plan'));
    expect(create?.body).toEqual({});
    expect(screen.getByText('Сделано 0 из 3')).toBeVisible();
    expect(screen.getByText('Краткий план, бесплатно, GPT-6 Luna')).toBeVisible();
    const third = screen.getByRole('heading', { name: /Сравните время/ }).closest('li')!;
    expect(within(third).getByText('1, 2')).toBeVisible();

    fireEvent.change(screen.getByRole('combobox', { name: 'Статус шага 1' }), {
      target: { value: 'done' },
    });
    expect(await screen.findByText('Сделано 1 из 3')).toBeVisible();
    await waitFor(() =>
      expect(api.calls.find((call) => call.method === 'PATCH')).toMatchObject({
        path: '/api/analyses/a1/plans/p1/steps/s1',
        body: { status: 'done' },
      }),
    );
    // Пропущенный шаг не считается в прогрессе.
    fireEvent.change(screen.getByRole('combobox', { name: 'Статус шага 3' }), {
      target: { value: 'skipped' },
    });
    expect(await screen.findByText('Сделано 1 из 2')).toBeVisible();
  });

  it('полный план: по тарифу — входит, без тарифа — ссылка на тарифы, гостю — вход', async () => {
    const paidPlans: PlansSummary = {
      offer: {
        free: { available: false, usedFor: 'o9' },
        paid: { ...FREE_PLANS.offer.paid, loginRequired: false, included: true },
      },
      items: [],
    };
    const api = installDiscoveryApi({
      view: analysis({ ...READY_PATCH, guest: false }),
      plans: paidPlans,
    });
    const first = renderRoute('/analyses/a1');
    await screen.findByRole('heading', { name: 'Возможности для вас' });
    const card = screen.getByRole('heading', { name: 'Черновики ответов' }).closest('li')!;
    expect(within(card).getByText('Входит в тариф.')).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: 'Составить полный план' }));
    await screen.findByRole('heading', { level: 1, name: 'План: Черновики ответов' });
    expect(api.calls.find((call) => call.path.endsWith('/plan'))?.body).toEqual({ confirm: true });
    first.unmount();

    // Без тарифа: краткий план использован — полный план на тарифе, цены в кредитах нет.
    const noTier = installDiscoveryApi({
      view: analysis({ ...READY_PATCH, guest: false }),
      plans: {
        ...paidPlans,
        offer: {
          ...paidPlans.offer,
          paid: { ...FREE_PLANS.offer.paid, loginRequired: false, tierRequired: true },
        },
      },
    });
    const second = renderRoute('/analyses/a1');
    await screen.findByRole('heading', { name: 'Возможности для вас' });
    const noTierCard = screen.getByRole('heading', { name: 'Черновики ответов' }).closest('li')!;
    expect(
      within(noTierCard).getByRole('link', { name: 'Полный план — на тарифе' }),
    ).toHaveAttribute('href', '/pricing');
    expect(within(noTierCard).queryByRole('button', { name: /план/ })).toBeNull();
    expect(noTier.calls.some((call) => call.path.endsWith('/plan'))).toBe(false);
    second.unmount();

    installDiscoveryApi({
      view: analysis(READY_PATCH),
      plans: { ...paidPlans, offer: { ...paidPlans.offer, paid: FREE_PLANS.offer.paid } },
    });
    renderRoute('/analyses/a1');
    await screen.findByRole('heading', { name: 'Возможности для вас' });
    expect(screen.getAllByRole('link', { name: 'Войти и составить план' })[0]).toHaveAttribute(
      'href',
      '/login?redirect=%2Fanalyses%2Fa1',
    );
  });

  it('составленный план открывается из отчёта', async () => {
    installDiscoveryApi({
      view: analysis(READY_PATCH),
      plans: {
        ...FREE_PLANS,
        items: [{ id: 'p7', opportunityId: 'o1', kind: 'brief', status: 'ready' }],
      },
    });
    renderRoute('/analyses/a1');
    // В карточке возможности и в «Вашем плане внедрения» справа.
    const links = await screen.findAllByRole('link', { name: 'Открыть план' });
    expect(links).toHaveLength(2);
    for (const link of links) expect(link).toHaveAttribute('href', '/analyses/a1/plans/p7');
  });

  it('гость меняет ответы после отчёта — вход, а не списание', async () => {
    installDiscoveryApi({
      view: analysis(READY_PATCH),
      rerun: { model: 'GPT-6 Luna', typicalCredits: 2, maxCredits: 7, loginRequired: true },
    });
    renderRoute('/analyses/a1');
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить ответы' }));
    expect(screen.getByRole('link', { name: 'Войти, чтобы обновить анализ' })).toHaveAttribute(
      'href',
      '/login?redirect=%2Fanalyses%2Fa1',
    );
    expect(screen.queryByRole('button', { name: 'Обновить анализ' })).toBeNull();
  });

  it('этап упал: причина и повтор; бесплатный повтор назван бесплатным', async () => {
    const api = installDiscoveryApi({
      view: analysis({
        status: 'failed',
        answers: { q1: { value: 'В таблице' } },
        stages: {
          context: stage('done'),
          discovery: stage('failed', {
            error: { code: 'provider_error', message: 'Модель временно недоступна.' },
          }),
        },
      }),
      retry: { stage: 'discovery', sponsored: true },
    });
    renderRoute('/analyses/a1');
    expect(
      await screen.findByRole('heading', { name: 'Этап «Поиск возможностей» не выполнен' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Модель временно недоступна.')).toBeInTheDocument();
    expect(screen.getByText('Повтор бесплатный.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить этап' }));
    expect(await screen.findByRole('heading', { name: 'Возможности для вас' })).toBeInTheDocument();
    expect(api.calls.some((call) => call.path.endsWith('/retry'))).toBe(true);
  });

  it('чужой или несуществующий анализ — «не найден» с выходом', async () => {
    installDiscoveryApi({ view: null });
    renderRoute('/analyses/zzz');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Анализ не найден' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Новый анализ' })).toHaveAttribute('href', '/');
  });

  it('без DISCOVERY_ENABLED страниц анализа нет', () => {
    setSiteFeatures(null);
    renderRoute('/analyses/a1');
    expect(screen.queryByRole('heading', { name: 'Анализ задачи' })).toBeNull();
  });
  it('чат открыт: личный помощник — главная рекомендация, у старого анализа — «Создать помощника»', async () => {
    setProductSwitchesForTests({ chat: true });
    try {
      const [draftsCard, mailCard] = READY_PATCH.opportunities ?? [];
      installDiscoveryApi({
        view: analysis({
          ...READY_PATCH,
          coverage: [
            { area: 'clients', status: 'found', opportunities: 2, note: '' },
            { area: 'sales', status: 'unclear', opportunities: 0, note: '' },
            { area: 'content', status: 'unclear', opportunities: 0, note: '' },
            { area: 'documents', status: 'unclear', opportunities: 0, note: '' },
            { area: 'routine', status: 'unclear', opportunities: 0, note: '' },
          ],
          opportunities: [
            { ...mailCard!, area: 'clients', recipe: null },
            { ...draftsCard!, area: 'clients', recipe: 'personal_assistant' },
          ],
        }),
      });
      renderRoute('/analyses/a1');
      const main = (await screen.findByText('Рекомендуем начать')).closest('li')!;
      expect(within(main).getByRole('heading', { name: 'Черновики ответов' })).toBeVisible();
      expect(within(main).getByText('Запускается сейчас')).toBeVisible();
    } finally {
      setProductSwitchesForTests({});
    }
  });

  it('чат закрыт: личный помощник из сохранённого отчёта не запускается и не рекомендуется', async () => {
    const [draftsCard, mailCard] = READY_PATCH.opportunities ?? [];
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        coverage: [
          { area: 'clients', status: 'found', opportunities: 2, note: '' },
          { area: 'sales', status: 'unclear', opportunities: 0, note: '' },
          { area: 'content', status: 'unclear', opportunities: 0, note: '' },
          { area: 'documents', status: 'unclear', opportunities: 0, note: '' },
          { area: 'routine', status: 'unclear', opportunities: 0, note: '' },
        ],
        opportunities: [
          { ...mailCard!, area: 'clients', recipe: null },
          { ...draftsCard!, area: 'clients', recipe: 'personal_assistant' },
        ],
      }),
    });
    renderRoute('/analyses/a1');
    const drafts = (await screen.findByRole('heading', { name: 'Черновики ответов' })).closest(
      'li',
    )!;
    expect(within(drafts).getByText('Скоро')).toBeVisible();
    expect(within(drafts).queryByText('Запускается сейчас')).not.toBeInTheDocument();
    expect(screen.queryByText(/приступить к автоматизации/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /помощника/ })).not.toBeInTheDocument();
  });
  it('вопрос о ключевом факте: без «Пропустить», подсказка ответить примерно; результат — после ответа', async () => {
    const api = installDiscoveryApi({
      view: analysis({
        questions: [
          {
            id: 'f_vol',
            text: 'Сколько обращений или заказов у вас примерно?',
            reason: 'От объёма зависит экономия.',
            optional: false,
            kind: 'choice',
            options: ['До 10 в день', '10–50 в день'],
            fact: 'volume',
          },
        ],
        // Пропуск из старого черновика ответом не считается.
        answers: { f_vol: { skipped: true } },
      }),
    });
    renderRoute('/analyses/a1');
    expect(
      await screen.findByText('Сколько обращений или заказов у вас примерно?'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /пропустить/i })).not.toBeInTheDocument();
    expect(screen.getByText(/ответьте примерно/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Показать результат' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '10–50 в день' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Показать результат' }));
    await waitFor(() =>
      expect(api.calls.find((call) => call.path.endsWith('/continue'))?.body).toEqual({
        answers: { f_vol: { value: '10–50 в день' } },
      }),
    );
  });
  it('сайт прочитан: число страниц и «Что мы увидели на вашем сайте» со ссылкой на страницу', async () => {
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        source: {
          url: 'https://www.lisa.kz/',
          ok: true,
          title: 'Лиса',
          pages: ['/', '/uslugi', '/kontakty'],
          review: [
            {
              rule: 'form_without_instant_reply',
              text: 'Заявки с формы ждут, пока им ответят вручную: мгновенного ответа на сайте нет.',
              page: '/kontakty',
            },
            {
              rule: 'no_hours',
              text: 'Часы работы не указаны: непонятно, когда ответят.',
              page: '/',
            },
          ],
        },
      }),
    });
    renderRoute('/analyses/a1');
    const section = (
      await screen.findByRole('heading', { name: 'Что мы увидели на вашем сайте' })
    ).closest('section')!;
    expect(within(section).getByText(/ждут, пока им ответят вручную/)).toBeVisible();
    expect(within(section).getByRole('link', { name: '/kontakty' })).toHaveAttribute(
      'href',
      'https://www.lisa.kz/kontakty',
    );
    expect(within(section).getByRole('link', { name: 'главная' })).toHaveAttribute(
      'href',
      'https://www.lisa.kz/',
    );
    expect(screen.getByText('Прочитали страниц сайта lisa.kz: 3.')).toBeInTheDocument();
  });

  it('старый анализ (одна главная, без разбора) — прежняя строка и без раздела', async () => {
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        source: { url: 'https://www.lisa.kz/', ok: true, title: 'Лиса' },
      }),
    });
    renderRoute('/analyses/a1');
    expect(await screen.findByText('Прочитали сайт lisa.kz.')).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'Что мы увидели на вашем сайте' }),
    ).not.toBeInTheDocument();
  });

  it('пилот анализа v2: строка с моделью поиска; «скоро» без кнопки запуска; не в пилоте строки нет', async () => {
    const [draftsCard, mailCard] = READY_PATCH.opportunities ?? [];
    const coverage = [
      { area: 'clients' as const, status: 'found' as const, opportunities: 2, note: '' },
      { area: 'sales' as const, status: 'unclear' as const, opportunities: 0, note: '' },
      { area: 'content' as const, status: 'unclear' as const, opportunities: 0, note: '' },
      { area: 'documents' as const, status: 'unclear' as const, opportunities: 0, note: '' },
      { area: 'routine' as const, status: 'unclear' as const, opportunities: 0, note: '' },
    ];
    const opportunities = [
      { ...draftsCard!, area: 'clients' as const, recipe: 'customer_bot' as const },
      {
        ...mailCard!,
        title: 'Заявки сразу в CRM',
        area: 'clients' as const,
        recipe: null,
        requires: ['crm' as const],
      },
    ];
    installDiscoveryApi({
      view: analysis({
        ...READY_PATCH,
        showModel: true,
        coverage,
        opportunities,
        stages: {
          context: stage('done'),
          discovery: stage('done', {
            model: { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
          }),
        },
      }),
    });
    const { unmount } = renderRoute('/analyses/a1');
    expect(
      await screen.findByText('Для администратора: возможности искала модель Claude Sonnet 5.5'),
    ).toBeVisible();
    const crm = screen.getByRole('heading', { name: 'Заявки сразу в CRM' }).closest('li')!;
    expect(within(crm).getByText('Скоро')).toBeVisible();
    expect(within(crm).queryByRole('button', { name: /создать|запустить|приступить/i })).toBeNull();
    expect(within(crm).queryByRole('link', { name: /создать|запустить|приступить/i })).toBeNull();
    unmount();

    installDiscoveryApi({ view: analysis({ ...READY_PATCH, coverage, opportunities }) });
    renderRoute('/analyses/a1');
    await screen.findByRole('heading', { name: 'Заявки сразу в CRM' });
    expect(screen.queryByTestId('discovery-model')).not.toBeInTheDocument();
  });
});

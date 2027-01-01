import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicAnalysis, launchOf } from '../routes/analyses.js';
import { skillsOpenTo } from '../skills/switch.js';
import { acceptedRecipe, recipesForPrompt } from './analysis-map.js';
import { CAPABILITIES, catalogForPrompt } from './capabilities.js';
import { assessFeasibility } from './feasibility.js';
import { launchNeeds } from './honesty.js';
import {
  OWN_SERVICE_IDS,
  OWN_SERVICES,
  OWN_SERVICES_IN_REPORT,
  fittingOwnServices,
  ownServiceOffers,
  withOwnAccess,
  withOwnService,
} from './own-services.js';
import { discoverySystemPrompt, planSystemPrompt } from './prompts.js';
import { contextOutputSchema } from './schemas.js';
import type { Analysis, Opportunity } from './types.js';

type Facts = Parameters<typeof fittingOwnServices>[0];

function facts(
  inputText: string,
  options: { profile?: Record<string, unknown>; tools?: string[]; answers?: string[] } = {},
): Facts {
  return {
    inputText,
    context: contextOutputSchema.parse({
      domain: 'd',
      summary: 's',
      tools: (options.tools ?? []).map((text) => ({ text, source: 'user' })),
      ...(options.profile ? { profile: options.profile } : {}),
    }),
    answers: Object.fromEntries(
      (options.answers ?? []).map((value, index) => [
        `q${index}`,
        { value, answeredAt: '2027-01-01T00:00:00.000Z' },
      ]),
    ) as Analysis['answers'],
  };
}

const ids = (value: Facts) => fittingOwnServices(value).map((fit) => fit.id);
const reasonOf = (value: Facts, id: string) =>
  fittingOwnServices(value).find((fit) => fit.id === id)?.reason.ru;

test('нет CRM и учёта: своя CRM и «Деньги», причина — где записи сейчас', () => {
  const notebook = facts('Салон красоты, клиенты пишут в WhatsApp, записываю в тетрадь.');
  assert.deepEqual(ids(notebook).slice(0, 2), ['own_crm', 'own_money']);
  assert.match(reasonOf(notebook, 'own_crm')!, /на бумаге/);

  assert.match(reasonOf(facts('Продаём окна, заявки ведём в Excel.'), 'own_crm')!, /в таблице/);
  assert.match(
    reasonOf(
      facts('Ремонт квартир, заявок много.', { answers: ['Нигде не записываем'] }),
      'own_crm',
    )!,
    /Записей вы не ведёте/,
  );
  assert.match(
    reasonOf(facts('Ремонт квартир, клиенты звонят.', { answers: ['В переписке'] }), 'own_crm')!,
    /в переписке/,
  );
  // Где записи, человек не сказал — так и пишем, а не придумываем.
  assert.match(reasonOf(facts('Кофейня, клиентам нужен ответ ночью.'), 'own_crm')!, /не назвали/);
});

test('CRM уже есть — свою не предлагаем; «CRM нет» и ответ «в таблицу или CRM» — предлагаем', () => {
  for (const text of [
    'Заявки клиентов падают в amoCRM.',
    'Клиенты записываются через YCLIENTS.',
    'Заказы ведём в Битрикс24.',
    'Клиентов ведём в нашей CRM.',
    'We keep clients in HubSpot.',
  ])
    assert.ok(!ids(facts(text)).includes('own_crm'), text);
  assert.ok(
    !ids(facts('Продаём мебель, клиенты пишут.', { tools: ['amoCRM'] })).includes('own_crm'),
  );
  assert.ok(
    !ids(facts('Продаём мебель, клиенты пишут.', { answers: ['В CRM'] })).includes('own_crm'),
  );
  for (const text of [
    'Клиентов много, CRM нет.',
    'Клиентов много, CRM-системы у нас пока нет.',
    'Работаем без CRM, клиенты пишут в директ.',
    'Клиенты пишут, CRM не используем.',
    'У нас нет никакой CRM, заказы теряются.',
    'Customers write to us, we have no CRM.',
  ])
    assert.ok(ids(facts(text)).includes('own_crm'), text);
  const option = facts('Продаём мебель, клиенты пишут.', {
    answers: ['Записываю в таблицу или CRM'],
  });
  assert.match(reasonOf(option, 'own_crm')!, /в таблице/);
  // Клиенты уже в 1С: вторую базу без повода не советуем.
  assert.ok(!ids(facts('Клиенты ведутся в 1С.')).includes('own_crm'));
  // «Интернет» не читается как «нет».
  assert.ok(!ids(facts('Клиенты из интернет CRM приходят сами.')).includes('own_crm'));
});

test('учёт: слова о деньгах; с 1С не предлагаем; похожие слова не считаются', () => {
  const money = (text: string) => ids(facts(text)).includes('own_money');
  assert.ok(money('Клиенты берут в долг, забываю кто не оплатил.'));
  assert.ok(money('Заказов много, расходы и прибыль не понимаю.'));
  assert.ok(money('Продаём торты, нужен учёт.'));
  assert.ok(money('Заказчикам делаю ремонт, кто сколько должен, не помню.'));
  assert.ok(!money('Учёт ведём в 1С, клиенты пишут в WhatsApp.'));
  for (const text of [
    'Клиенты пишут, бот должен отвечать.',
    'Клиенту отвечаем долго.',
    'Заявки доходят поздно, покупаем расходники для клиентов.',
    'Нужен учёт клиентов.',
  ])
    assert.ok(!money(text), text);
});

test('документы: слова о КП, счетах и договорах или работа с компаниями; «за счёт» — не документ', () => {
  const docs = (text: string, profile?: Record<string, unknown>) =>
    ids(facts(text, profile ? { profile } : {})).includes('own_documents');
  assert.ok(docs('Заказчикам делаю КП и договоры вручную.'));
  assert.ok(docs('Выставляем счета клиентам по часу.'));
  assert.ok(docs('Клиентам считаем смету в Word.'));
  assert.ok(docs('Ставим кондиционеры в офисы, клиенты звонят.', { businessModel: 'b2b' }));
  assert.match(
    reasonOf(facts('Мебель на заказ: по каждой заявке считаем цену вечерами.'), 'own_documents')!,
    /считаете цену/,
  );
  assert.ok(!docs('Растём за счёт постоянных клиентов.'));
  assert.ok(!docs('С клиентами договариваемся по телефону, делаем расчёт.'));
});

test('остатки и поручения: товар, склад, команда', () => {
  assert.ok(ids(facts('Магазин, клиенты спрашивают, что есть на складе.')).includes('own_stock'));
  assert.ok(
    ids(facts('Клиенты пишут весь день.', { profile: { industry: 'retail' } })).includes(
      'own_stock',
    ),
  );
  assert.ok(!ids(facts('Клиенты пишут, склад ведём в МойСклад.')).includes('own_stock'));
  assert.ok(!ids(facts('Репетитор, ученики и клиенты пишут.')).includes('own_stock'));
  assert.ok(ids(facts('Менеджеры часто забывают перезвонить клиенту.')).includes('own_staff'));
  assert.ok(
    ids(facts('Клиенты пишут весь день.', { profile: { teamSize: '6_20' } })).includes('own_staff'),
  );
});

test('бизнес виден и по отрасли, даже если о клиентах человек не сказал', () => {
  assert.ok(ids(facts('у меня магазин', { profile: { industry: 'retail' } })).includes('own_crm'));
  assert.deepEqual(ids(facts('учусь', { profile: { industry: 'education' } })), []);
});

test('не бизнес — разделов нет', () => {
  assert.deepEqual(ids(facts('Учусь на третьем курсе, готовлюсь к экзаменам по конспектам.')), []);
  assert.deepEqual(ids(facts('Хочу вести личные расходы в Excel.')), []);
});

const opportunity = (patch: Partial<Opportunity>): Opportunity => {
  const requires = patch.requires ?? ['text_generation'];
  const feasibility = assessFeasibility(
    requires,
    { hasPurchasedCredits: false, githubConnected: false },
    'ru',
  );
  return {
    id: 'o1',
    analysisId: 'a1',
    ownerId: 'u1',
    position: 0,
    title: 'Своя CRM',
    area: 'clients',
    recipe: null,
    problem: 'p',
    solution: 's',
    requires,
    otherRequirement: null,
    dataNeeded: [],
    integrationsNeeded: [],
    effort: 'low',
    effortReason: '',
    risks: [],
    limitations: [],
    successCriteria: [],
    firstStep: 'f',
    feasibilityStatus: feasibility.status,
    feasibility,
    impact: { kind: 'qualitative', benefit: 'b', missing: '', note: '' } as Opportunity['impact'],
    priority: 0,
    createdAt: '2027-01-01T00:00:00.000Z',
    ...patch,
  };
};

const analysis = (value: Facts): Analysis =>
  ({
    ...value,
    id: 'a1',
    ownerId: 'u1',
    guest: false,
    mode: 'free',
    status: 'ready',
    language: 'ru',
    questions: [],
    summary: 's',
    coverage: null,
    source: null,
    stages: {},
    saved: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  }) as unknown as Analysis;

test('список в отчёте: до трёх разделов вместе с предложенными моделью, без повторов', () => {
  const value = analysis(
    facts(
      'Магазин: заказы в тетради, клиенты в долг, счета и накладные вручную, склад, поручения.',
    ),
  );
  const all = ownServiceOffers(value, [], true);
  assert.equal(all.length, OWN_SERVICES_IN_REPORT);
  assert.deepEqual(
    all.map((item) => item.id),
    ['own_crm', 'own_money', 'own_documents'],
  );
  assert.ok(all.every((item) => item.launch === 'now' && item.path.startsWith('/') && item.reason));
  const rest = ownServiceOffers(value, [{ recipe: 'own_crm' }], false);
  assert.deepEqual(
    rest.map((item) => [item.id, item.launch]),
    [
      ['own_money', 'soon'],
      ['own_documents', 'soon'],
    ],
  );
  assert.deepEqual(ownServiceOffers({ ...value, status: 'discovering' } as Analysis, [], true), []);
});

test('модель назвала CRM у бизнеса без CRM — это своя CRM; своя CRM человека остаётся подключением', () => {
  const none = facts('Клиенты пишут, записываю в тетрадь.');
  const has = facts('Клиентов ведём в amoCRM.');
  const words = { title: 'База клиентов', solution: 'Клиенты и сделки в одном месте' };
  const item = {
    ...words,
    requires: ['crm', 'text_generation'] as Opportunity['requires'],
    recipe: null,
  };
  assert.deepEqual(withOwnService(item, none), {
    ...words,
    requires: ['text_generation', 'own_crm'],
    recipe: 'own_crm',
  });
  assert.equal(withOwnService(item, has), item);
  // В решении названа чужая программа — раздел Ketner под этот текст не подставляем.
  const foreign = { ...item, solution: 'Заявка становится сделкой в amoCRM' };
  assert.equal(withOwnService(foreign, none), foreign);
  // Рецепт без требования и лишний личный помощник.
  assert.deepEqual(
    withOwnService(
      {
        ...words,
        requires: ['personal_assistant'] as Opportunity['requires'],
        recipe: 'own_documents',
      },
      none,
    ),
    { ...words, requires: ['own_documents'], recipe: 'own_documents' },
  );
  // Нужно ещё что-то, кроме раздела, — сервер рецепт не ставит.
  const more = {
    ...words,
    requires: ['own_crm', 'follow_ups'] as Opportunity['requires'],
    recipe: null,
  };
  assert.equal(withOwnService(more, none), more);
  assert.equal(acceptedRecipe('own_crm', 'not_supported', ['own_crm', 'follow_ups']), null);
  assert.equal(acceptedRecipe('own_crm', 'ready', ['own_crm']), 'own_crm');
});

test('закрытый раздел — «скоро» без кнопки и плана, открытый — «сейчас» со ссылкой', () => {
  const item = opportunity({ recipe: 'own_crm', requires: ['own_crm', 'text_generation'] });
  const closed = withOwnAccess(item, false, 'ru');
  assert.equal(closed.feasibilityStatus, 'not_supported');
  assert.equal(closed.feasibility.blockers[0]!.capability, 'own_crm');
  assert.equal(launchOf(closed, true), 'soon', 'команда раздел не настраивает');
  assert.equal(launchOf(closed, false), 'soon');
  assert.equal(withOwnAccess(item, true, 'ru'), item);
  const other = opportunity({});
  assert.equal(withOwnAccess(other, false, 'ru'), other);

  const value = analysis(facts('Клиенты пишут, записываю в тетрадь.'));
  const open = publicAnalysis(value, [item], { ownServices: true });
  assert.equal(open.opportunities[0]!.launch, 'now');
  assert.deepEqual(open.opportunities[0]!.section, {
    name: 'Клиенты и продажи',
    path: '/customers',
  });
  assert.deepEqual(
    open.ownServices.map((service) => service.id),
    ['own_money'],
  );
  const shut = publicAnalysis(value, [item]);
  assert.equal(shut.opportunities[0]!.launch, 'soon');
  assert.equal(shut.opportunities[0]!.waitlist, null);
  assert.ok(shut.ownServices.every((service) => service.launch === 'soon'));
});

test('кому открыто: гостю — только когда умения включены всем', (t) => {
  const before = process.env.SKILLS;
  t.after(() => {
    if (before === undefined) delete process.env.SKILLS;
    else process.env.SKILLS = before;
  });
  process.env.SKILLS = 'pilot';
  assert.equal(skillsOpenTo({ guest: true, userId: 'guest' }), false);
  assert.equal(skillsOpenTo({ guest: false, userId: 'someone' }), false);
  process.env.SKILLS = 'on';
  assert.equal(skillsOpenTo({ guest: true, userId: 'guest' }), true);
  assert.equal(skillsOpenTo({ guest: false, userId: 'someone' }), true);
});

test('каталог, рецепты и промпт: разделы — рецепты анализа, без повтора в каталоге; правило плана', () => {
  for (const id of OWN_SERVICE_IDS) {
    assert.equal(CAPABILITIES[id].availability, 'available');
    for (const language of ['ru', 'en'] as const) {
      assert.ok(recipesForPrompt(language).includes(`- ${id}: `));
      assert.ok(!catalogForPrompt(language, { sections: false }).includes(id));
      assert.ok(launchNeeds({ dataNeeded: [], recipe: id, requires: [id] }, language).length > 0);
      for (const text of [OWN_SERVICES[id].does, OWN_SERVICES[id].name, OWN_SERVICES[id].forPrompt])
        assert.ok(text[language].trim());
    }
  }
  assert.match(planSystemPrompt('ru', 'full'), /"readySection"/);
  assert.match(planSystemPrompt('en', 'brief'), /"readySection"/);
  for (const variant of ['current', 'pilot'] as const) {
    assert.match(discoverySystemPrompt('ru', '', variant), /замену ей не предлагай/);
    assert.match(discoverySystemPrompt('en', '', variant), /do not offer to replace it/);
  }
});

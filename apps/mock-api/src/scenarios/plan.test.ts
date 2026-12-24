import assert from 'node:assert/strict';
import test from 'node:test';
import type { ScenarioSpec } from './format.js';
import {
  collectFields,
  conditionMet,
  fieldValue,
  nextStep,
  noticeHtml,
  type RunFields,
} from './plan.js';
import { STARTER_IDS, starterScenario } from './starters.js';

const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Заявки с сайта',
  event: { type: 'form.submitted' },
  steps: [
    {
      key: 'ask',
      do: 'ask',
      fields: [{ key: 'budget', label: 'Бюджет', type: 'money' }],
      giveUpAfterHours: 24,
    },
    {
      key: 'urgent',
      do: 'owner.notify',
      when: { field: 'ask.budget', is: 'greater', value: 100_000 },
      include: ['event.name', 'ask.budget'],
      urgent: true,
    },
    {
      key: 'row',
      do: 'sheet.append_row',
      values: [
        { column: 'Имя', value: '{event.name}' },
        { column: 'Вопрос', value: 'Спросил: {event.question}' },
        { column: 'Бюджет', value: '{ask.budget}' },
      ],
      approval: 'auto',
    },
    {
      key: 'deal',
      do: 'record.create_external',
      title: '{event.name}, {ask.budget}',
      amount: 'ask.budget',
      approval: 'auto',
    },
    { key: 'tell', do: 'owner.notify', include: ['event.name', 'ask.budget'] },
  ],
};
const known: RunFields = {
  'event.name': 'Айгерим',
  'event.question': 'цена?',
  'ask.budget': 150_000,
};

test('шаги по порядку, условие решает, что пропустить; в конце — готово', () => {
  const walk = (fields: RunFields) => {
    const keys: string[] = [];
    const skipped: string[] = [];
    let after: string | null = null;
    for (;;) {
      const next = nextStep(spec, after, fields);
      skipped.push(...next.skipped);
      if (next.kind === 'done') return { keys, skipped };
      keys.push((after = next.step.key));
    }
  };
  assert.deepEqual(walk(known), { keys: ['ask', 'urgent', 'row', 'deal', 'tell'], skipped: [] });
  assert.deepEqual(walk({ ...known, 'ask.budget': 100_000 }).skipped, ['urgent']);
  const { 'ask.budget': _unknown, ...silent } = known;
  assert.deepEqual(walk(silent), { keys: ['ask', 'row', 'deal', 'tell'], skipped: ['urgent'] });
});

test('неизвестное место остановки — ошибка, а не запуск с начала', () => {
  assert.throws(() => nextStep(spec, 'renamed', known), /no step renamed/);
});

test('строка таблицы: число без пробелов, неизвестное пусто, формула обезврежена', () => {
  const row = (fields: RunFields) => {
    const next = nextStep(spec, 'urgent', fields);
    assert.ok(next.kind === 'step' && next.step.do === 'sheet.append_row');
    return next.step;
  };
  assert.deepEqual(row(known).columns, ['Имя', 'Вопрос', 'Бюджет']);
  assert.deepEqual(row(known).cells, ['Айгерим', 'Спросил: цена?', 150000]);
  assert.deepEqual(row({}).cells, ['', 'Спросил:', '']);
  assert.equal(row({ 'event.name': '=HYPERLINK("x")' }).cells[0], `'=HYPERLINK("x")`);
  // Подстановка — один раз: чужая ссылка в имени остаётся текстом.
  assert.equal(row({ ...known, 'event.name': '{ask.budget}' }).cells[0], '{ask.budget}');
});

test('сделка: заголовок и сумма; ничего не узнали — имя сценария и без суммы', () => {
  const deal = (fields: RunFields) => {
    const next = nextStep(spec, 'row', fields);
    assert.ok(next.kind === 'step' && next.step.do === 'record.create_external');
    return next.step;
  };
  assert.equal(deal(known).title, 'Айгерим, 150 000');
  assert.equal(deal(known).amount, 150_000);
  assert.deepEqual(deal(known).lead, { name: 'Айгерим', contact: null, question: 'цена?' });
  const bare: ScenarioSpec = {
    ...spec,
    steps: [{ key: 'deal', do: 'record.create_external', title: '{event.name}', approval: 'auto' }],
  };
  const next = nextStep(bare, null, {});
  assert.ok(next.kind === 'step' && next.step.do === 'record.create_external');
  assert.deepEqual([next.step.title, next.step.amount], ['Заявки с сайта', null]);
});

test('уведомление: «не узнали» видно, чужая разметка экранирована', () => {
  const next = nextStep(spec, 'deal', { 'event.name': '<a href="x">Айгерим</a> <' });
  assert.ok(next.kind === 'step' && next.step.do === 'owner.notify');
  const html = noticeHtml('Заявки <b>', next.step);
  assert.doesNotMatch(html, /<a /);
  assert.match(html, /^<b>Заявки &#60;b&#62;<\/b>\n/);
  assert.match(html, /Имя: &#60;a href=/);
  assert.match(html, /Бюджет: не узнали$/);
  const long = Array.from({ length: 10 }, () => ({
    label: 'я'.repeat(60),
    value: 'я'.repeat(1_000),
  }));
  assert.ok(noticeHtml('я'.repeat(120), { urgent: true, lines: long }).length < 4_096);
  assert.match(noticeHtml('Leads', { urgent: true, lines: [] }, 'en'), /^<b>Urgent\. Leads<\/b>$/);
});

test('значение приводится к типу поля без догадок', () => {
  const money = (raw: unknown) => fieldValue({ type: 'money' }, raw);
  assert.equal(money('150 000'), 150_000);
  assert.equal(money('99,5'), 99.5);
  assert.equal(money(0), 0);
  for (const raw of ['150к', 'от 100 до 200', '1.500', '', '-5', -5, Number.NaN, null, {}]) {
    assert.equal(money(raw), null, String(raw));
  }
  const choice = { type: 'choice' as const, options: ['Стрижка', 'Окраска'] };
  assert.equal(fieldValue(choice, ' стрижка '), 'Стрижка');
  assert.equal(fieldValue(choice, 'маникюр'), null);
  assert.equal(fieldValue({ type: 'text' }, 'а\u0000\nб\u202e'), 'а б');
  assert.equal(fieldValue({ type: 'text' }, 'я'.repeat(5_000))?.toString().length, 1_000);
  assert.equal(fieldValue({ type: 'text' }, ['x']), null);
});

test('поля источника: только объявленные, чужие ключи и прототип не проходят', () => {
  assert.deepEqual(
    collectFields(spec, 'event', { name: 'Тимур', contact: '', admin: 'да', budget: 5 }),
    { 'event.name': 'Тимур' },
  );
  assert.deepEqual(collectFields(spec, 'ask', { budget: '200 000' }), { 'ask.budget': 200_000 });
  assert.deepEqual(collectFields(spec, 'event', Object.create({ name: 'x' })), {});
});

test('условия: неизвестное поле подходит только под «нет значения»', () => {
  const met = (
    is: 'equals' | 'not_equals' | 'greater' | 'less',
    value: string | number,
    field = 'a.b',
  ) => conditionMet({ field, is, value }, { 'a.b': 'Да', 'a.n': 5 });
  assert.ok(met('equals', 'да'));
  assert.ok(met('not_equals', 'нет'));
  assert.ok(met('greater', 4, 'a.n') && !met('greater', 5, 'a.n'));
  assert.ok(met('less', 6, 'a.n') && !met('less', 5, 'a.n'));
  for (const is of ['equals', 'not_equals', 'greater', 'less'] as const) {
    assert.equal(met(is, 1, 'a.unknown'), false, is);
  }
  assert.ok(conditionMet({ field: 'a.unknown', is: 'absent' }, {}));
  assert.ok(!conditionMet({ field: 'a.unknown', is: 'present' }, {}));
});

test('готовые сценарии проходят до конца, даже если ничего не узнали', () => {
  for (const id of STARTER_IDS) {
    for (const language of ['ru', 'en'] as const) {
      const starter = starterScenario(id, language);
      let after: string | null = null;
      for (let count = 0; ; count += 1) {
        assert.ok(count <= starter.steps.length, id);
        const next = nextStep(starter, after, {}, language);
        if (next.kind === 'done') break;
        after = next.step.key;
      }
    }
  }
});

test('сделка из разговора: контакт — тот, что клиент назвал сценарию', () => {
  const chat: ScenarioSpec = {
    schemaVersion: 1,
    name: 'Чат',
    event: { type: 'chat.started' },
    steps: [
      {
        key: 'ask',
        do: 'ask',
        fields: [
          { key: 'need', label: 'Что нужно', type: 'text' },
          { key: 'phone', label: 'Телефон', type: 'phone' },
        ],
        giveUpAfterHours: 24,
      },
      { key: 'deal', do: 'record.create_external', title: '{event.name}', approval: 'auto' },
    ],
  };
  const contact = (fields: RunFields) => {
    const next = nextStep(chat, 'ask', fields);
    assert.ok(next.kind === 'step' && next.step.do === 'record.create_external');
    return next.step.lead.contact;
  };
  assert.equal(
    contact({ 'ask.phone': '+7 700 000-00-00', 'ask.need': 'стрижка' }),
    '+7 700 000-00-00',
  );
  assert.equal(contact({ 'ask.need': 'стрижка' }), null);
});

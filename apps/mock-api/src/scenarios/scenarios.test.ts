import assert from 'node:assert/strict';
import test from 'node:test';
import { EVENTS, EVENT_TYPES } from './catalog.js';
import { describeScenario } from './describe.js';
import {
  parseScenario,
  requiredConnections,
  splitTemplate,
  stepApproval,
  type ScenarioSpec,
} from './format.js';
import { STARTER_IDS, starterScenario } from './starters.js';

/** Описание из docs/WORKFLOW.md, V3-0, пункт 3. */
const site = (): ScenarioSpec => starterScenario('site_leads');
type Loose = { steps: Array<Record<string, unknown>> } & Record<string, unknown>;
const loose = (spec: ScenarioSpec = site()) => structuredClone(spec) as unknown as Loose;

/** Коды замечаний без повторов; пустой список — сценарий принят. */
const codes = (input: unknown) => {
  const parsed = parseScenario(input);
  return parsed.ok ? [] : [...new Set(parsed.issues.map((issue) => issue.code))];
};
const withStep = (index: number, patch: Record<string, unknown>) => {
  const spec = loose();
  spec.steps[index] = { ...spec.steps[index], ...patch };
  return spec;
};

test('готовые сценарии проходят проверку на обоих языках', () => {
  for (const id of STARTER_IDS) {
    for (const language of ['ru', 'en'] as const) {
      const spec = starterScenario(id, language);
      assert.deepEqual(codes(spec), [], `${id} ${language}`);
      // Через JSON (база, ответ модели) — тот же сценарий.
      const again = parseScenario(JSON.parse(JSON.stringify(spec)));
      assert.ok(again.ok);
      assert.deepEqual(again.spec, spec);
    }
  }
});

test('незнакомое не принимается: шаги, события, лишние поля, пределы', () => {
  assert.deepEqual(codes(null), ['schema']);
  assert.deepEqual(codes({ ...loose(), event: { type: 'crm.deleted' } }), ['schema']);
  assert.deepEqual(codes({ ...loose(), webhookUrl: 'https://example.com' }), ['schema']);
  assert.deepEqual(codes(withStep(0, { do: 'http.request', url: 'https://example.com' })), [
    'schema',
  ]);
  assert.deepEqual(codes(withStep(0, { to: '+70000000000' })), ['schema'], 'получателя не задать');
  assert.deepEqual(codes(withStep(2, { spreadsheetId: 'x' })), ['schema'], 'таблицу не задать');
  assert.deepEqual(codes(withStep(0, { approval: 'never' })), ['schema']);
  assert.deepEqual(codes({ ...loose(), steps: [] }), ['schema']);
  const many = loose();
  many.steps = Array.from({ length: 13 }, (_, index) => ({
    key: `tell_${index}`,
    do: 'owner.notify',
    include: ['event.name'],
  }));
  assert.deepEqual(codes(many), ['schema']);
});

test('ссылки: только на объявленные поля и только на уже известные', () => {
  const value = (text: string) => withStep(2, { values: [{ column: 'Имя', value: text }] });
  assert.deepEqual(codes(value('{event.name} / {ask.budget}')), []);
  assert.deepEqual(codes(value('{event.password}')), ['unknown_field']);
  assert.deepEqual(codes(value('{event.constructor}')), ['unknown_field']);
  for (const broken of ['{event.name', 'event.name}', '{event}', '{{event.name}}', '{event.a.b}']) {
    assert.deepEqual(codes(value(broken)), ['bad_template'], broken);
  }
  const swapped = loose();
  [swapped.steps[1], swapped.steps[2]] = [swapped.steps[2]!, swapped.steps[1]!];
  assert.deepEqual(codes(swapped), ['field_not_ready']);
  // Шаг не может ссылаться на то, что сам только узнаёт.
  assert.deepEqual(codes(withStep(1, { when: { field: 'ask.budget', is: 'present' } })), [
    'field_not_ready',
  ]);
});

test('разбор текста с полями', () => {
  assert.deepEqual(splitTemplate('Заявка: {event.name}!'), [
    { kind: 'text', text: 'Заявка: ' },
    { kind: 'field', ref: 'event.name' },
    { kind: 'text', text: '!' },
  ]);
  assert.deepEqual(splitTemplate(''), []);
  assert.equal(splitTemplate('{ event.name }'), null);
});

test('ключи шагов: без повторов и без зарезервированного имени', () => {
  assert.deepEqual(codes(withStep(3, { key: 'row' })), ['duplicate_key']);
  assert.deepEqual(codes(withStep(3, { key: 'event' })), ['reserved_key']);
  const column = { column: 'Имя', value: '{event.name}' };
  assert.deepEqual(codes(withStep(2, { values: [column, { ...column, column: 'имя ' }] })), [
    'duplicate_column',
  ]);
});

test('условия: числа сравниваются с числами, выбор — со своими вариантами', () => {
  const when = (condition: unknown) => codes(withStep(3, { when: condition }));
  assert.deepEqual(when({ field: 'ask.budget', is: 'greater', value: 100_000 }), []);
  assert.deepEqual(when({ field: 'ask.budget', is: 'present' }), []);
  assert.deepEqual(when({ field: 'ask.budget', is: 'greater', value: 'много' }), ['bad_condition']);
  assert.deepEqual(when({ field: 'event.name', is: 'less', value: 5 }), ['bad_condition']);
  assert.deepEqual(when({ field: 'ask.budget', is: 'greater' }), ['schema']);
  assert.deepEqual(when({ field: 'ask.budget', is: 'present', value: 1 }), ['schema']);

  const steps = [
    { key: 'kind', do: 'decide', question: 'Срочно?', options: ['да', 'нет'] },
    {
      key: 'tell',
      do: 'owner.notify',
      include: ['event.name'],
      when: { field: 'kind.choice', is: 'equals', value: 'может быть' },
    },
  ];
  const mail = { schemaVersion: 1, name: 'Почта', event: { type: 'letter.received' }, steps };
  assert.deepEqual(codes(mail), ['bad_condition']);
});

test('шаг подходит событию: писать и спрашивать можно только там, где есть клиент', () => {
  const only = (event: unknown, step: Record<string, unknown>) =>
    codes({ schemaVersion: 1, name: 'Проба', event, steps: [step] });
  const daily = { type: 'time.scheduled', at: '19:00', days: [1] };
  const write = { key: 'say', do: 'message.send', write: 'Привет', approval: 'owner' };
  const book = { key: 'book', do: 'booking.create', approval: 'auto' };
  assert.deepEqual(only(daily, write), ['wrong_event']);
  assert.deepEqual(only({ type: 'letter.received' }, write), ['wrong_event']);
  assert.deepEqual(only({ type: 'booking.missed' }, write), []);
  assert.deepEqual(only(daily, book), ['wrong_event']);
  assert.deepEqual(only({ type: 'form.submitted' }, book), []);
  assert.deepEqual(
    only({ type: 'chat.started' }, { key: 'draft', do: 'reply.draft', write: 'Ответь' }),
    ['wrong_event'],
  );
  assert.deepEqual(
    only({ type: 'chat.started' }, { key: 'r', do: 'booking.reminder', approval: 'auto' }),
    ['wrong_event'],
  );
});

test('сценарий без действий и с секретом не принимается', () => {
  const idle = {
    schemaVersion: 1,
    name: 'Проба',
    event: { type: 'letter.received' },
    steps: [{ key: 'kind', do: 'decide', question: 'Срочно?', options: ['да', 'нет'] }],
  };
  assert.deepEqual(codes(idle), ['no_action']);
  assert.deepEqual(codes(withStep(0, { write: `Ключ sk-${'a1'.repeat(16)}` })), ['secret']);
});

test('сумма сделки — только число', () => {
  const deal = (amount: string) =>
    withStep(2, {
      do: 'record.create_external',
      values: undefined,
      title: 'Заявка: {event.name}',
      amount,
    });
  const clean = (amount: string) => JSON.parse(JSON.stringify(deal(amount))) as unknown;
  assert.deepEqual(codes(clean('ask.budget')), []);
  assert.deepEqual(codes(clean('ask.need')), ['field_type']);
});

test('согласие: без включения писать клиенту нельзя, «спрашивать» сильнее разрешения', () => {
  const [hello, ask, row, tell] = site().steps;
  assert.equal(stepApproval(hello!, { standing: true, event: 'chat.started' }), 'required');
  // На заявку с формы первым пишет сам владелец: отправка и есть согласие.
  assert.equal(stepApproval(hello!, { standing: true, event: 'form.submitted' }), 'none');
  const auto = { ...hello!, approval: 'auto' } as typeof hello;
  assert.equal(stepApproval(auto!, { standing: false, event: 'chat.started' }), 'required');
  assert.equal(stepApproval(auto!, { standing: true, event: 'chat.started' }), 'none');
  for (const event of ['booking.created', 'booking.upcoming', 'booking.missed'] as const) {
    assert.equal(stepApproval(auto!, { standing: true, event }), 'required', event);
  }
  assert.equal(stepApproval(ask!, { standing: false, event: 'chat.started' }), 'required');
  assert.equal(stepApproval(ask!, { standing: true, event: 'chat.started' }), 'none');
  assert.equal(
    stepApproval(row!, { standing: false, event: 'chat.started' }),
    'none',
    'низкий риск',
  );
  assert.equal(
    stepApproval({ ...row!, approval: 'owner' } as typeof row & object, {
      standing: true,
      event: 'chat.started',
    }),
    'required',
  );
  assert.equal(stepApproval(tell!, { standing: false, event: 'chat.started' }), 'none');
});

test('подключения: только нужные шагам, без повторов', () => {
  assert.deepEqual(requiredConnections(site()), [
    'site_form',
    'customer_chat',
    'google_sheet',
    'owner_notice',
  ]);
  assert.deepEqual(requiredConnections(starterScenario('day_summary')), ['owner_notice']);
  assert.deepEqual(requiredConnections(starterScenario('mail_leads')), [
    'mailbox',
    'google_sheet',
    'owner_notice',
  ]);
});

test('фразы для владельца', () => {
  assert.deepEqual(describeScenario(site()), {
    name: 'Заявки с сайта',
    event: 'Пришла заявка с формы сайта',
    steps: [
      {
        key: 'hello',
        kind: 'message.send',
        text: 'ИИ готовит ответ клиенту, отправляете вы одним нажатием: Поблагодари за заявку и ответь на вопрос по знаниям о бизнесе',
        asksOwner: false,
      },
      {
        key: 'ask',
        kind: 'ask',
        text: 'ИИ узнаёт у клиента: Что нужно, Бюджет. Если ответа нет 24 часа, идёт дальше',
        asksOwner: false,
      },
      {
        key: 'row',
        kind: 'sheet.append_row',
        text: 'Добавляет строку в Google Таблицу: Имя, Контакт, Вопрос, Что нужно, Бюджет',
        asksOwner: false,
      },
      {
        key: 'tell',
        kind: 'owner.notify',
        text: 'Сообщает вам: имя, контакт, Что нужно, Бюджет',
        asksOwner: false,
      },
    ],
  });
  const urgent = parseScenario(
    withStep(3, { urgent: true, when: { field: 'ask.budget', is: 'greater', value: 100_000 } }),
  );
  assert.ok(urgent.ok);
  assert.equal(
    describeScenario(urgent.spec).steps[3]!.text,
    'Если «Бюджет» больше 100000: срочно сообщает вам: имя, контакт, Что нужно, Бюджет',
  );
  assert.equal(describeScenario(starterScenario('day_summary')).event, 'Каждый день в 19:00');
  assert.equal(describeScenario(starterScenario('visit_reminder')).event, 'За 2 часа до визита');
});

test('фразы есть у каждого события и шага на обоих языках, без технических слов', () => {
  for (const language of ['ru', 'en'] as const) {
    for (const id of STARTER_IDS) {
      const text = JSON.stringify(describeScenario(starterScenario(id, language), language));
      assert.doesNotMatch(text, /undefined|event\.|webhook|вебхук|токен|промпт/i, `${id} ${text}`);
    }
    for (const type of EVENT_TYPES) {
      for (const [key, value] of Object.entries(EVENTS[type].fields)) {
        assert.ok(value.label[language], `${type}.${key}`);
      }
    }
  }
});

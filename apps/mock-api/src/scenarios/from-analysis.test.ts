import assert from 'node:assert/strict';
import test from 'node:test';
import { assessFeasibility } from '../discovery/feasibility.js';
import type { CapabilityId } from '../discovery/capabilities.js';
import type { FlowAction, FlowEvent } from '../discovery/flow-vocabulary.js';
import type { Opportunity } from '../discovery/types.js';
import { scenarioFromOpportunity, suggestedScenarios } from './from-analysis.js';

/** Возможность готового анализа → сценарий; модель не вызывается. */

const item = (
  event: FlowEvent | null,
  actions: FlowAction[],
  extra: Partial<Opportunity> & { requires?: CapabilityId[] } = {},
) =>
  ({
    id: 'o1',
    title: 'Заявки с сайта',
    priority: 1,
    feasibility: assessFeasibility(
      extra.requires ?? ['text_generation'],
      { hasPurchasedCredits: false, githubConnected: false },
      'ru',
    ),
    flow: { trigger: 'т', steps: ['ш'], result: 'р', event, actions },
    ...extra,
  }) as Opportunity;
const steps = (opportunity: Opportunity, crmOpen = false) =>
  scenarioFromOpportunity(opportunity, 'ru', crmOpen)?.steps.map((step) => step.do) ?? null;

test('форма: ответ, строка, уведомление; ответ — только с согласия владельца', () => {
  const site = item('form.submitted', [
    'reply.send_in_session',
    'lead.create',
    'sheet.append_row',
    'owner.notify',
  ]);
  assert.deepEqual(steps(site), ['message.send', 'sheet.append_row', 'owner.notify']);
  const hello = scenarioFromOpportunity(site, 'ru', false)!.steps[0]!;
  assert.ok(hello.do === 'message.send' && hello.approval === 'owner');
});

test('разговор: контакт узнаёт сам сценарий; без таблицы и CRM агент справится и так', () => {
  const chat = item('message.received', ['reply.send_in_session', 'sheet.append_row']);
  assert.deepEqual(steps(chat), ['ask', 'sheet.append_row']);
  assert.equal(
    steps(item('message.received', ['reply.send_in_session', 'lead.create', 'owner.notify'])),
    null,
  );
});

test('чего не умеем — не предлагаем', () => {
  for (const action of ['messenger.reply', 'calendar.book', 'message.followup'] as const) {
    assert.equal(steps(item('form.submitted', ['owner.notify', action])), null, action);
  }
  for (const event of ['schedule.daily', 'booking.created', null] as const) {
    assert.equal(steps(item(event, ['owner.notify'])), null, String(event));
  }
  assert.equal(steps(item('form.submitted', [])), null);
  assert.equal(steps({ ...item('form.submitted', ['owner.notify']), flow: null }), null);
  assert.equal(
    steps(item('form.submitted', ['owner.notify'], { requires: ['vision'] })),
    null,
    'нужен разбор картинок',
  );
});

test('сделка — только кому открыта amoCRM', () => {
  const crm = item('lead.created', ['crm.create_deal'], { requires: ['crm'] });
  assert.equal(steps(crm), null);
  assert.deepEqual(steps(crm, true), ['record.create_external']);
});

test('список: ценное первым, повторы по шагам один раз, не больше трёх; имя — одной строкой', () => {
  const actions: FlowAction[][] = [
    ['owner.notify'],
    ['owner.notify'],
    ['sheet.append_row'],
    ['reply.send_in_session'],
    ['sheet.append_row', 'owner.notify'],
  ];
  const all = actions.map((list, index) =>
    item('form.submitted', list, {
      id: `o${index}`,
      title: index === 4 ? 'Первая\n{event.name}' : `Возможность ${index}`,
      priority: index,
      valueRank: index === 4 ? 1 : null,
    }),
  );
  const found = suggestedScenarios(all, 'ru', false);
  assert.deepEqual(
    found.map((entry) => entry.opportunityId),
    ['o4', 'o0', 'o2'],
  );
  assert.equal(found[0]!.spec.name, 'Первая event.name');
});

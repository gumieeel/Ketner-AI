import assert from 'node:assert/strict';
import test from 'node:test';
import { templatesFromFlow } from '../builder/automations.js';
import { launchOf } from '../routes/analyses.js';
import { acceptedRecipe } from './analysis-map.js';
import { leadActionsIn, withLeadTemplates } from './lead-templates.js';
import type { DiscoveryOutput } from './schemas.js';

type Draft = DiscoveryOutput['opportunities'][number];

const card = (patch: Partial<Draft>): Draft =>
  ({
    title: 'Заказы из агента сразу в Google Таблицу',
    area: 'clients',
    recipe: null,
    problem: 'Заказы переносят вручную',
    solution:
      'Покупатель оформляет заказ у агента по ссылке, заявка записывается строкой в Google Таблицу, менеджер получает уведомление.',
    requires: ['customer_bot_page', 'spreadsheets_sync'],
    flow: {
      trigger: 'Покупатель пишет агенту',
      steps: ['агент уточняет товар и размер'],
      result: 'Заказ в таблице',
      event: 'message.received',
      actions: ['reply.send_in_session'],
    },
    ...patch,
  }) as Draft;

test('агент + «заявка → таблица / менеджер» в тексте: рецепт агента, шаги шаблонов — статус «сейчас»', () => {
  const mapped = withLeadTemplates(card({}));
  assert.equal(mapped.recipe, 'customer_bot');
  assert.deepEqual(mapped.flow?.actions, [
    'reply.send_in_session',
    'lead.create',
    'sheet.append_row',
    'owner.notify',
  ]);
  // Мастер включит оба шаблона по анализу; статус отчёта — «сейчас».
  assert.deepEqual(templatesFromFlow(mapped.flow), ['lead_to_sheet', 'lead_to_manager']);
  assert.equal(
    launchOf(
      {
        recipe: acceptedRecipe(mapped.recipe, 'needs_integration', mapped.requires),
        feasibilityStatus: 'needs_integration',
      },
      false,
    ),
    'now',
  );
});

test('английский текст и только уведомление владельцу — тоже готовая автоматизация', () => {
  const mapped = withLeadTemplates(
    card({
      title: 'Requests from the site agent',
      solution: 'The agent collects the request and the owner gets a notification by email.',
      requires: ['customer_bot_page', 'text_generation'],
      flow: null,
    }),
  );
  assert.equal(mapped.recipe, 'customer_bot');
  assert.equal(mapped.flow, null);
  assert.deepEqual(leadActionsIn({ ...mapped, flow: null }), ['owner.notify']);
});

test('не трогается: «скоро» в требованиях, нет агента, нет заявок, рецепт уже есть', () => {
  // Мессенджеры, CRM, календарь — карточка остаётся «скоро».
  for (const extra of ['messengers', 'crm', 'calendar_booking'] as const) {
    assert.equal(
      withLeadTemplates(card({ requires: ['customer_bot_page', 'spreadsheets_sync', extra] }))
        .recipe,
      null,
      extra,
    );
  }
  // Таблица без агента для клиентов.
  assert.equal(
    withLeadTemplates(card({ requires: ['spreadsheets_sync', 'document_text'] })).recipe,
    null,
  );
  // Агент без заявки, таблицы и уведомления.
  assert.equal(
    withLeadTemplates(
      card({
        title: 'Ответы о ценах',
        solution: 'Агент отвечает на вопросы о ценах и услугах.',
        requires: ['customer_bot_page', 'text_generation'],
        flow: null,
      }),
    ).recipe,
    null,
  );
  const existing = card({ recipe: 'customer_bot' });
  assert.equal(withLeadTemplates(existing), existing);
});

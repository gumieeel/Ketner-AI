/**
 * ИИ-агент для клиентов, который пишет заявки в Google Таблицу или сообщает о них владельцу, —
 * это готовая автоматизация (рецепт `customer_bot` + шаблоны `lead_to_sheet` / `lead_to_manager`
 * в builder/automations.ts), и запускается она сейчас. Модель не всегда прикладывает рецепт к такой
 * карточке (сравнение B5b, 29.11.2026: «Заявки из агента — в Google Таблицу» шла как «скоро»).
 * Сервер ставит рецепт и шаги процесса сам, если об этом говорит текст решения.
 *
 * Только когда всё остальное в требованиях Ketner умеет: мессенджеры, CRM, календарь и прочее
 * «скоро» оставляют карточку «скоро».
 */

import { CAPABILITIES } from './capabilities.js';
import type { FlowAction } from './flow-vocabulary.js';
import type { DiscoveryOutput } from './schemas.js';

type Draft = DiscoveryOutput['opportunities'][number];

/** Заявка или заказ, которые собирает агент. */
const LEAD = /заявк|заказ|лид(?:[^а-яё]|$)|обращени|\blead|\brequest|\border|\benquir|\binquir/i;
/** Запись строкой в таблицу (шаблон «заявка → таблица»). */
const SHEET = /таблиц|google[\s-]*sheet|spreadsheet|\bsheet\b/i;
/** Уведомление владельцу или менеджеру (шаблон «заявка → менеджер»). */
const NOTIFY =
  /уведомл|оповещ|сообща\S*\s+(?:владельц|менеджер|вам)|приходит\s+(?:владельц|менеджер|вам)|передаёт\s+(?:владельц|менеджер)|передает\s+(?:владельц|менеджер)|получает\s+(?:сообщени|уведомлени|письм)|notif|alert|(?:owner|manager)\s+(?:gets|receives)|to\s+the\s+(?:owner|manager)/i;

/** Шаги шаблонов заявки, которые называет текст карточки. */
export function leadActionsIn(item: Pick<Draft, 'title' | 'solution' | 'requires' | 'flow'>) {
  const text = [
    item.title,
    item.solution,
    ...(item.flow ? [item.flow.trigger, ...item.flow.steps, item.flow.result] : []),
  ].join(' ');
  if (!LEAD.test(text)) return [];
  const actions: FlowAction[] = [];
  if (SHEET.test(text) || item.requires.includes('spreadsheets_sync')) {
    actions.push('sheet.append_row');
  }
  if (NOTIFY.test(text)) actions.push('owner.notify');
  return actions;
}

/**
 * Карточка агента для клиентов со строкой «заявка → таблица / менеджер» — рецепт `customer_bot` и
 * шаги шаблонов в `flow.actions`. Иначе карточка возвращается без изменений.
 */
export function withLeadTemplates(item: Draft): Draft {
  if (item.recipe || !item.requires.includes('customer_bot_page')) return item;
  if (item.requires.some((id) => CAPABILITIES[id].availability === 'unavailable')) return item;
  const actions = leadActionsIn(item);
  if (actions.length === 0) return item;
  const flow = item.flow
    ? {
        ...item.flow,
        event: item.flow.event ?? 'lead.created',
        actions: [...new Set<FlowAction>([...item.flow.actions, 'lead.create', ...actions])],
      }
    : null;
  return { ...item, recipe: 'customer_bot', flow };
}

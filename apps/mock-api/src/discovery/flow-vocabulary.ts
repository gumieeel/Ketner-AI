/**
 * Словарь шагов «Как будет работать» (docs/ANALYSIS_V2.md, 3.2 и 3.4): события и действия, общие с
 * автоматизациями конструктора (builder/automations.ts). Модель пишет `flow.event` и `flow.actions`
 * из этих списков; по ним мастер включает подходящие шаблоны.
 *
 * Действия «скоро» (`crm.create_deal`, `calendar.book`, `message.followup`, `messenger.reply`) в
 * словаре есть, чтобы модель называла шаг честно, но шаблонов для них пока нет.
 */

export const FLOW_EVENTS = [
  'lead.created',
  'message.received',
  'schedule.daily',
  'form.submitted',
  'booking.created',
] as const;
export type FlowEvent = (typeof FLOW_EVENTS)[number];

export const FLOW_ACTIONS = [
  'reply.send_in_session',
  'lead.create',
  'owner.notify',
  'sheet.append_row',
  'crm.create_deal',
  'calendar.book',
  'message.followup',
  'messenger.reply',
] as const;
export type FlowAction = (typeof FLOW_ACTIONS)[number];

export function isFlowEvent(value: unknown): value is FlowEvent {
  return typeof value === 'string' && (FLOW_EVENTS as readonly string[]).includes(value);
}

export function isFlowAction(value: unknown): value is FlowAction {
  return typeof value === 'string' && (FLOW_ACTIONS as readonly string[]).includes(value);
}

/**
 * Сценарии из готового анализа (docs/CORE_V3.md, разделы 1.3 и 10.2, V3-9). Модель не вызывается:
 * анализ уже назвал событие и действия словами из закрытого словаря (discovery/flow-vocabulary.ts),
 * здесь они переводятся в формат сценария.
 *
 * Предлагаем только то, что сценарий выполнит целиком. Есть в возможности шаг, которого у нас нет
 * (ответ в чужом мессенджере, запись в календарь), — не предлагаем: владелец ждал бы его зря.
 */

import type { CapabilityId } from '../discovery/capabilities.js';
import type { FlowEvent } from '../discovery/flow-vocabulary.js';
import type { Opportunity } from '../discovery/types.js';
import type { Language } from '../types.js';
import { parseScenario, type ScenarioSpec, type ScenarioStep } from './format.js';

/** Столько предлагает экран (раздел 1.3). */
export const SUGGESTED_MAX = 3;

const NAME_MAX = 120;

/** Каталог считает CRM недоступной всем; кому она открыта, решает `crmOpen`. */
const DECIDED_HERE: ReadonlySet<CapabilityId> = new Set<CapabilityId>(['crm']);

const EVENT: Partial<Record<FlowEvent, 'form.submitted' | 'chat.started' | 'lead.created'>> = {
  'form.submitted': 'form.submitted',
  'message.received': 'chat.started',
  'lead.created': 'lead.created',
};

type Source = Pick<Opportunity, 'title' | 'feasibility' | 'flow'>;

export function scenarioFromOpportunity(
  { title, feasibility, flow }: Source,
  language: Language,
  crmOpen: boolean,
): ScenarioSpec | null {
  const event = flow?.event ? EVENT[flow.event] : undefined;
  if (!flow || !event) return null;
  const missing = feasibility.blockers.some(
    (item) => item.status === 'not_supported' && !DECIDED_HERE.has(item.capability),
  );
  if (missing) return null;

  const t = (ru: string, en: string) => (language === 'en' ? en : ru);
  const actions = new Set(flow.actions);
  const form = event === 'form.submitted';
  const row = actions.has('sheet.append_row');
  const deal = actions.has('crm.create_deal');
  if (deal && !crmOpen) return null;
  for (const action of ['messenger.reply', 'calendar.book', 'message.followup'] as const) {
    if (actions.has(action)) return null;
  }
  // Ответить в чате и передать заявку владельцу агент умеет и без сценария.
  if (!form && !row && !deal) return null;

  // В начале разговора контакта ещё нет: его узнаёт сам сценарий.
  const asks = event === 'chat.started';
  const contact = asks ? 'ask.contact' : 'event.contact';
  const need = asks ? 'ask.need' : 'event.question';
  const steps: ScenarioStep[] = [];
  if (form && actions.has('reply.send_in_session')) {
    steps.push({
      key: 'hello',
      do: 'message.send',
      write: t(
        'Поблагодари за заявку и ответь на вопрос по знаниям о бизнесе',
        'Thank them for the request and answer the question from the business knowledge',
      ),
      approval: 'owner',
    });
  }
  if (asks) {
    steps.push({
      key: 'ask',
      do: 'ask',
      fields: [
        { key: 'need', label: t('Что нужно', 'What they need'), type: 'text' },
        { key: 'contact', label: t('Телефон', 'Phone'), type: 'phone' },
      ],
      giveUpAfterHours: 24,
    });
  }
  if (row) {
    steps.push({
      key: 'row',
      do: 'sheet.append_row',
      values: [
        { column: t('Имя', 'Name'), value: '{event.name}' },
        { column: t('Контакт', 'Contact'), value: `{${contact}}` },
        { column: t('Вопрос', 'Question'), value: `{${need}}` },
      ],
      approval: 'auto',
    });
  }
  if (deal) {
    steps.push({
      key: 'deal',
      do: 'record.create_external',
      title: t('Заявка: {event.name}', 'Request: {event.name}'),
      note: `{${need}}`,
      approval: 'auto',
    });
  }
  if (actions.has('owner.notify')) {
    steps.push({ key: 'tell', do: 'owner.notify', include: ['event.name', contact, need] });
  }
  // Название возможности писала модель: одна строка, без скобок полей.
  const name = title
    .replace(/[\p{Cc}\u2028\u2029{}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  const parsed = parseScenario({ schemaVersion: 1, name, event: { type: event }, steps });
  return parsed.ok ? parsed.spec : null;
}

/** Лучшее для этого бизнеса — первым; одинаковые по шагам — один раз. */
export function suggestedScenarios(
  opportunities: readonly Opportunity[],
  language: Language,
  crmOpen: boolean,
): Array<{ opportunityId: string; spec: ScenarioSpec }> {
  const seen = new Set<string>();
  return [...opportunities]
    .sort((a, b) => (a.valueRank ?? 99) - (b.valueRank ?? 99) || a.priority - b.priority)
    .flatMap((item) => {
      const spec = scenarioFromOpportunity(item, language, crmOpen);
      if (!spec) return [];
      const same = JSON.stringify([spec.event, spec.steps]);
      if (seen.has(same)) return [];
      seen.add(same);
      return [{ opportunityId: item.id, spec }];
    })
    .slice(0, SUGGESTED_MAX);
}

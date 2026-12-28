/**
 * Сценарий словами для владельца (docs/CORE_V3.md, разделы 2.2 и 3.1). Фразы собирает код из самого
 * сценария, а не модель: человек читает ровно то, что будет выполнено. Простой текст: экранирование
 * для HTML и Telegram — на стороне показа.
 */

import type { Language } from '../types.js';
import {
  isReadyReply,
  scenarioFields,
  splitTemplate,
  stepApproval,
  type KnownField,
  type ScenarioCondition,
  type ScenarioEvent,
  type ScenarioSpec,
  type ScenarioStep,
} from './format.js';

export interface DescribedStep {
  key: string;
  /** Вид шага из словаря (`ask`, `sheet.append_row`…). */
  kind: ScenarioStep['do'];
  text: string;
  /** Спросит ли сценарий владельца перед этим шагом после включения. */
  asksOwner: boolean;
}

export interface DescribedScenario {
  name: string;
  event: string;
  steps: DescribedStep[];
}

const DAYS = {
  ru: ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'],
  en: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
} as const;

/** «1 час», «2 часа», «5 часов». */
function hours(count: number, language: Language): string {
  if (language === 'en') return count === 1 ? '1 hour' : `${count} hours`;
  const tens = count % 100;
  const ones = count % 10;
  if (tens >= 11 && tens <= 14) return `${count} часов`;
  if (ones === 1) return `${count} час`;
  return ones >= 2 && ones <= 4 ? `${count} часа` : `${count} часов`;
}

function describeEvent(event: ScenarioEvent, language: Language): string {
  const ru = language === 'ru';
  switch (event.type) {
    case 'form.submitted':
      return ru ? 'Пришла заявка с формы сайта' : 'A site form is submitted';
    case 'chat.started':
      return ru ? 'Клиент написал первое сообщение' : 'A customer writes for the first time';
    case 'lead.created':
      return ru ? 'Клиент оставил заявку в разговоре' : 'A customer leaves a request in a chat';
    case 'letter.received':
      return ru ? 'Пришло письмо от клиента' : 'A customer email arrives';
    case 'booking.created':
      return ru ? 'Клиент записался' : 'A customer books a visit';
    case 'booking.missed':
      return ru ? 'Клиент не пришёл на запись' : 'A customer misses a visit';
    case 'booking.upcoming': {
      const before = hours(event.hoursBefore, language);
      return ru ? `За ${before} до визита` : `${before} before a visit`;
    }
    case 'time.scheduled': {
      if (event.days.length === 7) {
        return ru ? `Каждый день в ${event.at}` : `Every day at ${event.at}`;
      }
      const days = [...event.days]
        .sort((a, b) => a - b)
        .map((day) => DAYS[language][day - 1])
        .join(', ');
      return ru ? `По дням: ${days} в ${event.at}` : `On ${days} at ${event.at}`;
    }
  }
}

function describeCondition(
  condition: ScenarioCondition,
  name: (ref: string) => string,
  language: Language,
): string {
  const what = `«${name(condition.field)}»`;
  const value = String(condition.value ?? '');
  const phrases = {
    ru: {
      equals: `Если ${what} — ${value}`,
      not_equals: `Если ${what} — не ${value}`,
      greater: `Если ${what} больше ${value}`,
      less: `Если ${what} меньше ${value}`,
      present: `Если известно ${what}`,
      absent: `Если неизвестно ${what}`,
    },
    en: {
      equals: `If ${what} is ${value}`,
      not_equals: `If ${what} is not ${value}`,
      greater: `If ${what} is over ${value}`,
      less: `If ${what} is under ${value}`,
      present: `If ${what} is known`,
      absent: `If ${what} is unknown`,
    },
  };
  return phrases[language][condition.is];
}

function describeAction(
  step: ScenarioStep,
  event: ScenarioEvent,
  name: (ref: string) => string,
  language: Language,
): string {
  const ru = language === 'ru';
  const list = (items: readonly string[]) => items.join(', ');
  const filled = (template: string) =>
    (splitTemplate(template) ?? [])
      .map((part) => (part.kind === 'text' ? part.text : `[${name(part.ref)}]`))
      .join('');
  switch (step.do) {
    case 'message.send':
      if (isReadyReply(step, event.type)) {
        return ru
          ? `ИИ готовит ответ клиенту, отправляете вы одним нажатием: ${step.write}`
          : `AI prepares a reply to the customer, you send it in one tap: ${step.write}`;
      }
      return ru ? `ИИ пишет клиенту: ${step.write}` : `AI writes to the customer: ${step.write}`;
    case 'ask': {
      const labels = list(step.fields.map((item) => item.label));
      const wait = hours(step.giveUpAfterHours, language);
      return ru
        ? `ИИ узнаёт у клиента: ${labels}. Если ответа нет ${wait}, идёт дальше`
        : `AI asks the customer for: ${labels}. Moves on after ${wait} without an answer`;
    }
    case 'extract': {
      const labels = list(step.fields.map((item) => item.label));
      return ru
        ? `ИИ находит в поле «${name(step.from)}»: ${labels}`
        : `AI finds in “${name(step.from)}”: ${labels}`;
    }
    case 'decide':
      return ru
        ? `ИИ решает: ${step.question} (${step.options.join(' / ')})`
        : `AI decides: ${step.question} (${step.options.join(' / ')})`;
    case 'booking.create':
      return ru
        ? 'ИИ записывает клиента на свободное время'
        : 'AI books the customer into a free slot';
    case 'booking.reminder':
      return ru ? 'Напоминает клиенту о визите' : 'Reminds the customer about the visit';
    case 'sheet.append_row': {
      const columns = list(step.values.map((item) => item.column));
      return ru
        ? `Добавляет строку в Google Таблицу: ${columns}`
        : `Adds a row to the Google Sheet: ${columns}`;
    }
    case 'record.create_external': {
      const amount = step.amount ? `, ${ru ? 'сумма' : 'amount'} — [${name(step.amount)}]` : '';
      return ru
        ? `Создаёт сделку в CRM: ${filled(step.title)}${amount}`
        : `Creates a CRM deal: ${filled(step.title)}${amount}`;
    }
    case 'reply.draft':
      return ru
        ? `ИИ готовит черновик ответа, отправляете вы: ${step.write}`
        : `AI drafts a reply, you send it: ${step.write}`;
    case 'owner.notify': {
      const labels = list(step.include.map(name));
      if (step.urgent)
        return ru ? `Срочно сообщает вам: ${labels}` : `Urgently tells you: ${labels}`;
      return ru ? `Сообщает вам: ${labels}` : `Tells you: ${labels}`;
    }
  }
}

const lowerFirst = (value: string) => value.charAt(0).toLowerCase() + value.slice(1);

export function describeScenario(spec: ScenarioSpec, language: Language = 'ru'): DescribedScenario {
  const known: Map<string, KnownField> = scenarioFields(spec, language);
  const name = (ref: string) => known.get(ref)?.label ?? ref;
  return {
    name: spec.name,
    event: describeEvent(spec.event, language),
    steps: spec.steps.map((step) => {
      const action = describeAction(step, spec.event, name, language);
      // «ИИ» остаётся заглавным, остальное после условия — со строчной.
      const text = step.when
        ? `${describeCondition(step.when, name, language)}: ${/^(ИИ|AI) /.test(action) ? action : lowerFirst(action)}`
        : action;
      const approval = stepApproval(step, { standing: true, event: spec.event.type });
      return { key: step.key, kind: step.do, text, asksOwner: approval !== 'none' };
    }),
  };
}

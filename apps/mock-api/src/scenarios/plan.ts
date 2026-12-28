/**
 * Что делать дальше (docs/CORE_V3.md, раздел 2.4): по сценарию, пройденному шагу и известным полям —
 * следующий шаг с готовыми значениями. Чистый код: ни базы, ни модели, ни отправки.
 *
 * Значения полей приходят от клиента или из ответа модели, поэтому:
 * - `fieldValue` приводит их к типу поля; не вышло — поле неизвестно, а не «как-нибудь»;
 * - подставляются они один раз: `{event.contact}` внутри имени клиента останется текстом;
 * - ячейка таблицы не станет формулой, а сообщение владельцу — разметкой.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import { neutralizeFormula } from '../google/sheets.js';
import { clip } from '../mail/letter-text.js';
import type { Language } from '../types.js';
import type { FieldType } from './catalog.js';
import {
  isReadyReply,
  isVisitEvent,
  scenarioFields,
  splitTemplate,
  type KnownField,
  type ScenarioCondition,
  type ScenarioSpec,
  type ScenarioStep,
  type VisitEvent,
} from './format.js';

export const VALUE_CHARS = 1_000;
const CELL_CHARS = 2_000;
/** Десять таких строк помещаются в одно сообщение Telegram (4096 знаков). */
const NOTICE_CHARS = 300;

export type FieldValue = string | number;
/** Известные поля запуска по ссылке: `event.name`, `ask.budget`. Нет ключа — не узнали. */
export type RunFields = Readonly<Record<string, FieldValue>>;

/** Символы, которыми прячут или переворачивают текст. */
const INVISIBLE = /[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu;

/** Одна строка без управляющих символов. */
const oneLine = (value: string, max: number) =>
  clip(
    value
      .replace(INVISIBLE, '')
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim(),
    max,
  );

/** Число без догадок: «150 000», «99,5», «1.5». «150к», «от 100 до 200», «1.500» — не число. */
function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const grouped = /^\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?$/u.test(text);
  const plain = /^\d+(?:[.,]\d{1,2})?$/u.test(text);
  if (!grouped && !plain) return null;
  return Number(text.replace(/[ \u00a0\u202f]/gu, '').replace(',', '.'));
}

/** Значение поля нужного типа; `null` — неизвестно. */
export function fieldValue(
  field: { type: FieldType; options?: readonly string[] },
  raw: unknown,
): FieldValue | null {
  if (field.type === 'number' || field.type === 'money') {
    const number = toNumber(raw);
    return number === null || (field.type === 'money' && number < 0) ? null : number;
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = oneLine(String(raw), VALUE_CHARS);
  if (!text) return null;
  if (field.type === 'choice') {
    const same = (option: string) => option.toLowerCase() === text.toLowerCase();
    return field.options?.find(same) ?? null;
  }
  return text;
}

/** Поля источника (события или шага) в виде `источник.поле`; лишнее и непонятное отброшено. */
export function collectFields(
  spec: ScenarioSpec,
  source: string,
  raw: Readonly<Record<string, unknown>>,
): Record<string, FieldValue> {
  const found: Record<string, FieldValue> = {};
  for (const [ref, field] of scenarioFields(spec)) {
    const [from, key] = ref.split('.') as [string, string];
    if (from !== source || !Object.hasOwn(raw, key)) continue;
    const value = fieldValue(field, raw[key]);
    if (value !== null) found[ref] = value;
  }
  return found;
}

const valueOf = (fields: RunFields, ref: string): FieldValue | undefined =>
  Object.hasOwn(fields, ref) ? fields[ref] : undefined;

/**
 * Выполнено ли условие. Поле не узнали — верно только «нет значения»: на догадке «бюджет, наверное,
 * не больше» сценарий ничего не делает.
 */
export function conditionMet(condition: ScenarioCondition, fields: RunFields): boolean {
  const value = valueOf(fields, condition.field);
  if (condition.is === 'absent') return value === undefined;
  if (value === undefined) return false;
  const expected = condition.value;
  const same =
    typeof value === 'number' || typeof expected === 'number'
      ? value === expected
      : value.toLowerCase() === String(expected).toLowerCase();
  switch (condition.is) {
    case 'present':
      return true;
    case 'equals':
      return same;
    case 'not_equals':
      return !same;
    case 'greater':
      return typeof value === 'number' && typeof expected === 'number' && value > expected;
    case 'less':
      return typeof value === 'number' && typeof expected === 'number' && value < expected;
  }
}

/** Значение для человека: «150 000», «150,000». */
function shown(value: FieldValue, language: Language): string {
  if (typeof value === 'string') return value;
  return value
    .toLocaleString(language === 'en' ? 'en-US' : 'ru-RU', { maximumFractionDigits: 2 })
    .replace(/[\u00a0\u202f]/gu, ' ');
}

/** Текст с полями; неизвестное поле — пустое место. */
function fill(template: string, fields: RunFields, show: (value: FieldValue) => string): string {
  return (splitTemplate(template) ?? [])
    .map((part) => {
      if (part.kind === 'text') return part.text;
      const value = valueOf(fields, part.ref);
      return value === undefined ? '' : show(value);
    })
    .join('');
}

export interface NoticeLine {
  label: string;
  /** `null` — не узнали: владелец видит это прямо. */
  value: string | null;
}

/** Что известно о человеке, который оставил заявку. */
export interface LeadFields {
  name: string | null;
  contact: string | null;
  question: string | null;
}

/** Визит, о котором пишем клиенту. */
export interface VisitFacts {
  event: VisitEvent;
  service: string | null;
  startsAt: string | null;
}

/** Шаг с готовыми значениями: исполнителю остаётся только выполнить. */
export type PlannedStep =
  | { do: 'sheet.append_row'; key: string; columns: string[]; cells: FieldValue[] }
  | {
      do: 'record.create_external';
      key: string;
      title: string;
      amount: number | null;
      note: string | null;
      lead: LeadFields;
      /** Воронка и этап; у сценария их нет — первый этап главной воронки. */
      place?: { pipeline: number; stage: string };
    }
  | { do: 'owner.notify'; key: string; urgent: boolean; lines: NoticeLine[] }
  /** Готовый ответ на заявку: отправляет владелец (`isReadyReply`). */
  | { do: 'lead.reply'; key: string; write: string; lead: LeadFields; visit?: VisitFacts }
  /** Сообщение о визите: одобряет владелец, отправляет Ketner (visit-message.ts). */
  | { do: 'visit.message'; key: string; write: string; lead: LeadFields; visit: VisitFacts }
  | { do: 'extract'; key: string; step: ScenarioStep & { do: 'extract' }; text: string | null }
  /** `facts` — всё, что уже известно. */
  | { do: 'decide'; key: string; step: ScenarioStep & { do: 'decide' }; facts: NoticeLine[] }
  | { do: 'ask'; key: string; step: ScenarioStep & { do: 'ask' } }
  | {
      do: 'message.send' | 'booking.create' | 'booking.reminder' | 'reply.draft';
      key: string;
      step: ScenarioStep;
    };

function plan(
  spec: ScenarioSpec,
  step: ScenarioStep,
  fields: RunFields,
  known: ReadonlyMap<string, KnownField>,
  language: Language,
): PlannedStep {
  const { key } = step;
  const show = (value: FieldValue) => shown(value, language);
  const text = (ref: string) => {
    const value = valueOf(fields, ref);
    return value === undefined ? null : String(value);
  };
  // В разговоре контакта сначала нет: его узнаёт шаг «узнать у клиента».
  const asked = [...known].find(
    ([ref, field]) =>
      !ref.startsWith('event.') && ['phone', 'email'].includes(field.type) && text(ref),
  );
  const lead: LeadFields = {
    name: text('event.name'),
    contact: text('event.contact') ?? (asked ? text(asked[0]) : null),
    question: text('event.question'),
  };
  if (step.do === 'message.send' && isReadyReply(step, spec.event.type)) {
    return { do: 'lead.reply', key, write: step.write, lead };
  }
  if (step.do === 'message.send' && isVisitEvent(spec.event.type)) {
    const visit: VisitFacts = {
      event: spec.event.type,
      service: text('event.service'),
      startsAt: text('event.starts_at'),
    };
    return { do: 'visit.message', key, write: step.write, lead, visit };
  }
  switch (step.do) {
    case 'sheet.append_row':
      return {
        do: step.do,
        key,
        columns: step.values.map((item) => item.column),
        cells: step.values.map((item) => {
          const [only, ...rest] = splitTemplate(item.value) ?? [];
          const value =
            only?.kind === 'field' && rest.length === 0 ? valueOf(fields, only.ref) : undefined;
          // Числовое поле — числом: по нему в таблице считают.
          if (typeof value === 'number') return value;
          return neutralizeFormula(oneLine(fill(item.value, fields, String), CELL_CHARS));
        }),
      };
    case 'record.create_external': {
      const amount = step.amount === undefined ? undefined : valueOf(fields, step.amount);
      return {
        do: step.do,
        key,
        // Ни одно поле заголовка не узнали — сделка всё равно должна иметь имя.
        title: oneLine(fill(step.title, fields, show), 200) || spec.name,
        amount: typeof amount === 'number' ? amount : null,
        note:
          step.note === undefined ? null : oneLine(fill(step.note, fields, show), 2_000) || null,
        lead,
      };
    }
    case 'owner.notify':
      return {
        do: step.do,
        key,
        urgent: step.urgent === true,
        lines: step.include.map((ref) => {
          const value = valueOf(fields, ref);
          return {
            label: known.get(ref)?.label ?? ref,
            value: value === undefined ? null : show(value),
          };
        }),
      };
    case 'extract': {
      const source = valueOf(fields, step.from);
      return { do: step.do, key, step, text: source === undefined ? null : String(source) };
    }
    case 'decide':
      return {
        do: step.do,
        key,
        step,
        facts: [...known].flatMap(([ref, { label }]) => {
          const value = valueOf(fields, ref);
          return value === undefined ? [] : [{ label, value: show(value) }];
        }),
      };
    case 'ask':
      return { do: step.do, key, step };
    default:
      return { do: step.do, key, step };
  }
}

export type NextStep =
  { kind: 'step'; step: PlannedStep; skipped: string[] } | { kind: 'done'; skipped: string[] };

/**
 * Следующий шаг после `after` (`null` — с начала). `skipped` — шаги, чьё условие не выполнено.
 * Неизвестный `after` — ошибка: начать сначала значило бы сделать всё второй раз.
 */
export function nextStep(
  spec: ScenarioSpec,
  after: string | null,
  fields: RunFields,
  language: Language = 'ru',
): NextStep {
  const position = after === null ? -1 : spec.steps.findIndex((step) => step.key === after);
  if (after !== null && position === -1) throw new Error(`scenario has no step ${after}`);
  const known = scenarioFields(spec, language);
  const skipped: string[] = [];
  for (const step of spec.steps.slice(position + 1)) {
    if (step.when && !conditionMet(step.when, fields)) {
      skipped.push(step.key);
      continue;
    }
    return { kind: 'step', step: plan(spec, step, fields, known, language), skipped };
  }
  return { kind: 'done', skipped };
}

/** Уведомление владельцу для Telegram: всё, что пришло снаружи, экранировано. */
export function noticeHtml(
  scenarioName: string,
  notice: { urgent: boolean; lines: readonly NoticeLine[] },
  language: Language = 'ru',
): string {
  const ru = language === 'ru';
  const urgent = notice.urgent ? (ru ? 'Срочно. ' : 'Urgent. ') : '';
  const lines = notice.lines.map(({ label, value }) => {
    const name = label.charAt(0).toUpperCase() + label.slice(1);
    return `${escapeHtml(name)}: ${escapeHtml(clip(value ?? (ru ? 'не узнали' : 'unknown'), NOTICE_CHARS))}`;
  });
  return [`<b>${urgent}${escapeHtml(scenarioName)}</b>`, ...lines].join('\n');
}

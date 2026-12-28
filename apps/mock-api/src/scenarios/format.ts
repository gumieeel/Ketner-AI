/**
 * Формат сценария (docs/CORE_V3.md, раздел 2.2): событие и короткий список шагов из закрытого
 * словаря. Собирает его ИИ по словам владельца, проверяет — этот код. В сценарии нет кода, адресов,
 * токенов и id чужих таблиц; незнакомый шаг, действие или поле — сценарий не принимается.
 *
 * Значения полей приходят от клиентов, поэтому подставляет их только код (`splitTemplate`), и только
 * по ссылкам на объявленные поля.
 */

import { z } from 'zod';
import { boundedText, duplicateKeys, requiredText, type SpecIssue } from '../platform/common.js';
import {
  approvalRequirement,
  type ActionId,
  type ApprovalPolicy,
  type ApprovalRequirement,
} from '../platform/risk.js';
import { containsSecret } from '../platform/secrets.js';
import {
  CONNECTION_IDS,
  EVENTS,
  FIELD_TYPES,
  type ConnectionId,
  type EventType,
  type FieldType,
} from './catalog.js';

export const SCENARIO_LIMITS = { steps: 12, columns: 15, fields: 6, bytes: 32_768 } as const;

/** Имя источника полей события: шаг так называться не может. */
const EVENT_SOURCE = 'event';

const stepKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
/** Ссылка на поле: `event.name`, `ask.budget`. */
const fieldRef = z.string().regex(/^[a-z][a-z0-9_]{0,39}\.[a-z][a-z0-9_]{0,39}$/);

/** Однострочное название: идёт в заголовки таблицы и в сообщения владельцу. */
const label = (max: number) =>
  requiredText(max).refine(
    (value) => !/[\p{Cc}\u2028\u2029{}]/u.test(value),
    'must be one line without braces',
  );

export const scenarioFieldSchema = z
  .strictObject({
    key: fieldKey,
    label: label(60),
    type: z.enum(FIELD_TYPES),
    options: z.array(label(60)).min(2).max(8).optional(),
  })
  .refine((value) => (value.type === 'choice') === (value.options !== undefined), {
    message: 'options are required for choice fields and only for them',
    path: ['options'],
  });
export type ScenarioField = z.infer<typeof scenarioFieldSchema>;

/** Условие шага: одно сравнение по уже известному полю. */
export const conditionSchema = z
  .strictObject({
    field: fieldRef,
    is: z.enum(['equals', 'not_equals', 'greater', 'less', 'present', 'absent']),
    value: z.union([label(120), z.number().finite()]).optional(),
  })
  .refine((value) => ['present', 'absent'].includes(value.is) === (value.value === undefined), {
    message: 'value is required for comparisons and only for them',
    path: ['value'],
  });
export type ScenarioCondition = z.infer<typeof conditionSchema>;

/**
 * Согласие на действие: `auto` — выполнять самому, `owner` — каждый раз спрашивать. Это желание
 * владельца; хватает ли его, решает риск действия (`stepApproval`).
 */
const approval = z.enum(['auto', 'owner']);
const base = { key: stepKey, when: conditionSchema.optional() };
const fields = z.array(scenarioFieldSchema).min(1).max(SCENARIO_LIMITS.fields);

const messageStep = z.strictObject({
  ...base,
  do: z.literal('message.send'),
  /** Что написать — указание для ИИ, а не готовый текст. */
  write: requiredText(500),
  approval,
});
const askStep = z.strictObject({
  ...base,
  do: z.literal('ask'),
  fields,
  giveUpAfterHours: z.number().int().min(1).max(72),
});
const extractStep = z.strictObject({ ...base, do: z.literal('extract'), from: fieldRef, fields });
const decideStep = z.strictObject({
  ...base,
  do: z.literal('decide'),
  question: requiredText(300),
  options: z.array(label(60)).min(2).max(6),
});
const bookStep = z.strictObject({ ...base, do: z.literal('booking.create'), approval });
const remindStep = z.strictObject({ ...base, do: z.literal('booking.reminder'), approval });
const sheetStep = z.strictObject({
  ...base,
  do: z.literal('sheet.append_row'),
  /** Колонки по порядку: значение — текст с полями `{event.name}`. */
  values: z
    .array(z.strictObject({ column: label(60), value: requiredText(300) }))
    .min(1)
    .max(SCENARIO_LIMITS.columns),
  approval,
});
const dealStep = z.strictObject({
  ...base,
  do: z.literal('record.create_external'),
  title: requiredText(200),
  amount: fieldRef.optional(),
  note: boundedText(1000).optional(),
  approval,
});
const draftStep = z.strictObject({
  ...base,
  do: z.literal('reply.draft'),
  write: requiredText(500),
});
const notifyStep = z.strictObject({
  ...base,
  do: z.literal('owner.notify'),
  include: z.array(fieldRef).min(1).max(10),
  urgent: z.boolean().optional(),
});

export const stepSchema = z.discriminatedUnion('do', [
  messageStep,
  askStep,
  extractStep,
  decideStep,
  bookStep,
  remindStep,
  sheetStep,
  dealStep,
  draftStep,
  notifyStep,
]);
export type ScenarioStep = z.infer<typeof stepSchema>;
export type StepKind = ScenarioStep['do'];

const simpleEvent = <T extends EventType>(type: T) => z.strictObject({ type: z.literal(type) });

export const eventSchema = z.discriminatedUnion('type', [
  simpleEvent('form.submitted'),
  simpleEvent('chat.started'),
  simpleEvent('lead.created'),
  simpleEvent('letter.received'),
  simpleEvent('booking.created'),
  simpleEvent('booking.missed'),
  z.strictObject({
    type: z.literal('booking.upcoming'),
    hoursBefore: z.number().int().min(2).max(72),
  }),
  z.strictObject({
    type: z.literal('time.scheduled'),
    /** Время по часовому поясу владельца. */
    at: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
    /** 1 — понедельник, 7 — воскресенье. */
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, 'days must not repeat'),
  }),
]);
export type ScenarioEvent = z.infer<typeof eventSchema>;

export const scenarioSpecSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: label(120),
  event: eventSchema,
  steps: z.array(stepSchema).min(1).max(SCENARIO_LIMITS.steps),
});
export type ScenarioSpec = z.infer<typeof scenarioSpecSchema>;

/** Действие словаря `platform/risk.ts`, которое выполняет шаг; `null` — ИИ только разбирает текст. */
export const STEP_ACTIONS: Readonly<Record<StepKind, ActionId | null>> = {
  'message.send': 'message.send',
  ask: 'message.send',
  extract: null,
  decide: null,
  'booking.create': 'booking.create',
  'booking.reminder': 'booking.reminder',
  'sheet.append_row': 'sheet.append_row',
  'record.create_external': 'record.create_external',
  'reply.draft': 'reply.draft',
  'owner.notify': 'owner.notify',
};

/** Шаги, у которых есть результат для бизнеса: без них сценарий ничего не делает. */
const isAiOnly = (step: ScenarioStep) => STEP_ACTIONS[step.do] === null;

export type TemplatePart = { kind: 'text'; text: string } | { kind: 'field'; ref: string };

/** Разбор текста с полями; `null` — лишняя или незакрытая скобка, неверная ссылка. */
export function splitTemplate(template: string): TemplatePart[] | null {
  const parts: TemplatePart[] = [];
  let rest = template;
  while (rest) {
    const open = rest.search(/[{}]/);
    if (open === -1) {
      parts.push({ kind: 'text', text: rest });
      break;
    }
    const match = /^\{([^{}]*)\}/.exec(rest.slice(open));
    if (!match || !fieldRef.safeParse(match[1]).success) return null;
    if (open > 0) parts.push({ kind: 'text', text: rest.slice(0, open) });
    parts.push({ kind: 'field', ref: match[1]! });
    rest = rest.slice(open + match[0].length);
  }
  return parts;
}

export interface KnownField {
  type: FieldType;
  label: string;
  options?: readonly string[];
}

/** Поля, которые даёт шаг следующим за ним. */
function producedFields(step: ScenarioStep): Array<[string, KnownField]> {
  if (step.do === 'ask' || step.do === 'extract') {
    return step.fields.map((item) => [
      `${step.key}.${item.key}`,
      { type: item.type, label: item.label, ...(item.options ? { options: item.options } : {}) },
    ]);
  }
  if (step.do === 'decide') {
    return [
      [`${step.key}.choice`, { type: 'choice', label: step.question, options: step.options }],
    ];
  }
  return [];
}

/** Все поля сценария с названиями на языке владельца. */
export function scenarioFields(
  spec: ScenarioSpec,
  language: 'ru' | 'en' = 'ru',
): Map<string, KnownField> {
  const known = new Map<string, KnownField>();
  for (const [key, value] of Object.entries(EVENTS[spec.event.type].fields)) {
    known.set(`${EVENT_SOURCE}.${key}`, { type: value.type, label: value.label[language] });
  }
  for (const step of spec.steps) {
    for (const [ref, value] of producedFields(step)) known.set(ref, value);
  }
  return known;
}

/** Ссылки шага на поля: путь в сценарии и сама ссылка. `null` — текст с полями не разобрался. */
function stepRefs(step: ScenarioStep): Array<{ path: string; ref: string | null }> {
  const refs: Array<{ path: string; ref: string | null }> = [];
  const template = (path: string, value: string) => {
    const parts = splitTemplate(value);
    if (!parts) refs.push({ path, ref: null });
    else for (const part of parts) if (part.kind === 'field') refs.push({ path, ref: part.ref });
  };
  if (step.when) refs.push({ path: 'when.field', ref: step.when.field });
  switch (step.do) {
    case 'extract':
      refs.push({ path: 'from', ref: step.from });
      break;
    case 'sheet.append_row':
      step.values.forEach((item, index) => template(`values.${index}.value`, item.value));
      break;
    case 'record.create_external':
      template('title', step.title);
      if (step.note !== undefined) template('note', step.note);
      if (step.amount !== undefined) refs.push({ path: 'amount', ref: step.amount });
      break;
    case 'owner.notify':
      step.include.forEach((ref, index) => refs.push({ path: `include.${index}`, ref }));
      break;
  }
  return refs;
}

const NUMERIC: readonly FieldType[] = ['number', 'money'];

function conditionProblem(condition: ScenarioCondition, known: KnownField): string | null {
  const { is, value } = condition;
  const numeric = NUMERIC.includes(known.type);
  if (is === 'greater' || is === 'less') {
    if (!numeric) return `${condition.field} is not a number`;
    return typeof value === 'number' ? null : 'compare with a number';
  }
  if (is === 'present' || is === 'absent') return null;
  if (numeric !== (typeof value === 'number')) return `wrong value type for ${condition.field}`;
  if (known.options && !known.options.includes(String(value))) {
    return `${String(value)} is not among the options of ${condition.field}`;
  }
  return null;
}

/** Подходит ли шаг к событию; `null` — подходит. */
function eventProblem(step: ScenarioStep, event: EventType): string | null {
  const { conversation, customer } = EVENTS[event];
  switch (step.do) {
    case 'ask':
    case 'booking.create':
      return conversation ? null : `${step.do} needs a conversation with the customer`;
    case 'message.send':
      // Письму отвечает черновик (`reply.draft`): отправки писем в первой версии нет.
      return customer && event !== 'letter.received' ? null : `${step.do} has nobody to write to`;
    case 'reply.draft':
      return event === 'letter.received' ? null : 'reply.draft answers a letter';
    case 'booking.reminder':
      return event === 'booking.upcoming' ? null : 'booking.reminder needs an upcoming booking';
    default:
      return null;
  }
}

/** Проверки, которые схема выразить не может: ссылки, порядок, соответствие события и шагов. */
export function checkScenario(spec: ScenarioSpec): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const add = (code: string, path: string, message: string) => issues.push({ code, path, message });

  if (Buffer.byteLength(JSON.stringify(spec), 'utf8') > SCENARIO_LIMITS.bytes) {
    add('too_large', '', `larger than ${SCENARIO_LIMITS.bytes} bytes`);
  }
  if (containsSecret(spec)) add('secret', '', 'looks like it contains a password or a token');
  const repeated = duplicateKeys(spec.steps);
  if (repeated.length > 0) {
    add('duplicate_key', 'steps', `step keys repeat: ${repeated.join(', ')}`);
  }
  if (spec.steps.every(isAiOnly)) add('no_action', 'steps', 'the scenario does nothing');

  const all = scenarioFields(spec);
  const known = new Map([...all].filter(([ref]) => ref.startsWith(`${EVENT_SOURCE}.`)));
  spec.steps.forEach((step, index) => {
    const path = `steps.${index}`;
    if (step.key === EVENT_SOURCE) add('reserved_key', `${path}.key`, 'the key is reserved');
    const mismatch = eventProblem(step, spec.event.type);
    if (mismatch) add('wrong_event', path, mismatch);

    for (const { path: at, ref } of stepRefs(step)) {
      if (ref === null) add('bad_template', `${path}.${at}`, 'use {source.field}');
      else if (!known.has(ref)) {
        const later = all.has(ref);
        add(
          later ? 'field_not_ready' : 'unknown_field',
          `${path}.${at}`,
          later
            ? `${ref} is not known at this step yet`
            : `unknown field: ${ref}, known: ${[...known.keys()].join(', ')}`,
        );
      }
    }
    const compared = step.when && known.get(step.when.field);
    const problem = step.when && compared ? conditionProblem(step.when, compared) : null;
    if (problem) add('bad_condition', `${path}.when`, problem);

    if (step.do === 'record.create_external' && step.amount) {
      const amount = known.get(step.amount);
      if (amount && !NUMERIC.includes(amount.type)) {
        add('field_type', `${path}.amount`, `${step.amount} is not a number`);
      }
    }
    if (step.do === 'sheet.append_row') {
      const names = step.values.map((item) => item.column.trim().toLowerCase());
      if (new Set(names).size !== names.length) {
        add('duplicate_column', `${path}.values`, 'columns repeat');
      }
    }
    if (step.do === 'ask' || step.do === 'extract') {
      const names = duplicateKeys(step.fields);
      if (names.length > 0) {
        add('duplicate_key', `${path}.fields`, `field keys repeat: ${names.join(', ')}`);
      }
    }
    for (const [ref, value] of producedFields(step)) known.set(ref, value);
  });
  return issues;
}

export type ParsedScenario = { ok: true; spec: ScenarioSpec } | { ok: false; issues: SpecIssue[] };

/** Единственный вход для сценария из ответа модели, запроса или базы. */
export function parseScenario(input: unknown): ParsedScenario {
  const parsed = scenarioSpecSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: 'schema',
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    };
  }
  const issues = checkScenario(parsed.data);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, spec: parsed.data };
}

/**
 * Нужно ли спросить владельца перед шагом. Риск считает `platform/risk.ts`: `auto` помогает только
 * там, где заранее выданное разрешение допустимо; `owner` спрашивает всегда.
 *
 * `standing` — действительно ли разрешение выдано (сценарий включён именно этой версией). Вопросы
 * клиенту (`ask`) — ответы в разговоре, на который владелец согласился, включив сценарий.
 */
export function stepApproval(
  step: ScenarioStep,
  options: { standing: boolean; event: EventType },
): ApprovalRequirement {
  // Отправляет сам владелец — это и есть его согласие.
  if (isReadyReply(step, options.event)) return 'none';
  const action = STEP_ACTIONS[step.do];
  if (action === null) return 'none';
  // Слова о визите пишет ИИ, а читает клиент: владелец одобряет их всегда, что бы ни стояло в шаге.
  const always = isVisitMessage(step, options.event);
  const wish = always ? 'owner' : 'approval' in step ? step.approval : 'auto';
  const policy: ApprovalPolicy = {
    alwaysApprove: wish === 'owner' ? [action] : [],
    standingPermissions: wish === 'auto' && options.standing ? [action] : [],
  };
  return approvalRequirement(action, policy);
}

/**
 * Написать первым на номер из формы бот не может (docs/CORE_V3.md, раздел 7): сообщение клиенту
 * становится готовым ответом, который отправляет владелец.
 */
export const isReadyReply = (step: Pick<ScenarioStep, 'do'>, event: EventType): boolean =>
  step.do === 'message.send' && event === 'form.submitted';

export const VISIT_EVENTS = ['booking.created', 'booking.upcoming', 'booking.missed'] as const;
export type VisitEvent = (typeof VISIT_EVENTS)[number];

export const isVisitEvent = (event: EventType): event is VisitEvent =>
  (VISIT_EVENTS as readonly EventType[]).includes(event);

/** Сообщение о визите: пишет ИИ, одобряет владелец (scenarios/visit-message.ts). */
export const isVisitMessage = (step: Pick<ScenarioStep, 'do'>, event: EventType): boolean =>
  step.do === 'message.send' && isVisitEvent(event);

const EVENT_CONNECTIONS: Readonly<Record<EventType, ConnectionId | null>> = {
  'form.submitted': 'site_form',
  'chat.started': 'customer_chat',
  'lead.created': 'customer_chat',
  'letter.received': 'mailbox',
  'time.scheduled': null,
  'booking.created': 'booking',
  'booking.upcoming': 'booking',
  'booking.missed': 'booking',
};

const STEP_CONNECTIONS: Readonly<Record<StepKind, ConnectionId | null>> = {
  'message.send': 'customer_chat',
  ask: 'customer_chat',
  extract: null,
  decide: null,
  'booking.create': 'booking',
  'booking.reminder': 'customer_chat',
  'sheet.append_row': 'google_sheet',
  'record.create_external': 'crm',
  'reply.draft': 'mailbox',
  'owner.notify': 'owner_notice',
};

/** Что подключить для этого сценария, в постоянном порядке. */
export function requiredConnections(spec: ScenarioSpec): ConnectionId[] {
  const needed = new Set([
    EVENT_CONNECTIONS[spec.event.type],
    ...spec.steps.map((step) =>
      isReadyReply(step, spec.event.type) || isVisitMessage(step, spec.event.type)
        ? 'owner_notice'
        : STEP_CONNECTIONS[step.do],
    ),
  ]);
  return CONNECTION_IDS.filter((id) => needed.has(id));
}

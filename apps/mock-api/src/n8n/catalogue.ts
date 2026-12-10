/**
 * Каталог шаблонов n8n (docs/N8N_TEMPLATES.md, 6.2). Каждый шаблон — одобренный JSON процесса в
 * `templates/` и описание здесь: подключение, поля владельца со схемой, сборка тела запуска.
 *
 * Тело запуска собирает Ketner, а не n8n: значения заявки и полей идут в n8n как данные JSON и
 * выражения n8n их не вычисляют (`{{ $env… }}` из сообщения посетителя доходит до Notion текстом —
 * это проверяет контрактный тест). Шаблон только пересылает готовое тело в API сервиса.
 */
import type { BotLead } from '../builder/types.js';
import type { TemplateRules } from './template.js';
// Статический импорт, а не чтение файла: tsc кладёт JSON в dist рядом с кодом, и собранный сервер
// находит шаблон (чтение по import.meta.url падало на Render с ENOENT — tsc не копирует файлы,
// которые никто не импортирует).
import leadToNotionV1 from './templates/lead_to_notion.v1.json' with { type: 'json' };
import leadToGoogleCalendarV1 from './templates/lead_to_google_calendar.v1.json' with { type: 'json' };
import leadToGmailConfirmationV1 from './templates/lead_to_gmail_confirmation.v1.json' with { type: 'json' };
import leadToAmocrmV1 from './templates/lead_to_amocrm.v1.json' with { type: 'json' };
import { CALENDAR_ID } from './google-calendar-api.js';
import {
  GMAIL_VARIANTS,
  SIGNATURE_MAX,
  oneLine,
  type GmailOwnerFields,
  type GmailVariant,
} from './gmail-message.js';

export type N8nProvider = 'notion' | 'slack' | 'trello' | 'google' | 'amocrm';

export interface N8nTemplateSpec extends TemplateRules {
  id: string;
  version: number;
  provider: N8nProvider;
  /** Действие для platform/risk.ts. */
  action: 'record.create_external' | 'calendar.create_event' | 'message.send';
}

export const LEAD_TO_NOTION: N8nTemplateSpec = {
  id: 'lead_to_notion',
  version: 1,
  provider: 'notion',
  credentialType: 'notionApi',
  allowedUrls: ['https://api.notion.com/v1/pages'],
  action: 'record.create_external',
};

/**
 * «Заявка → Google Календарь» (docs/N8N_GOOGLE_TEMPLATES.md, 3): событие «связаться с клиентом» в
 * календаре «Заявки Ketner», который Ketner создал при включении. Без участников: LOW, без одобрения.
 */
export const LEAD_TO_GOOGLE_CALENDAR: N8nTemplateSpec = {
  id: 'lead_to_google_calendar',
  version: 1,
  provider: 'google',
  credentialType: 'googleOAuth2Api',
  allowedUrls: ['https://www.googleapis.com/calendar/v3/calendars/'],
  action: 'calendar.create_event',
};

/**
 * «Подтверждение клиенту из Gmail» (docs/N8N_GOOGLE_TEMPLATES.md, 4): письмо клиенту от имени
 * владельца. `message.send` — MEDIUM: разрешено одобрением текста владельцем при включении
 * (`template_approval:<id>`, SQL 0019). Письмо целиком собирает Ketner, n8n пересылает `raw`.
 */
export const LEAD_TO_GMAIL_CONFIRMATION: N8nTemplateSpec = {
  id: 'lead_to_gmail_confirmation',
  version: 1,
  provider: 'google',
  credentialType: 'googleOAuth2Api',
  allowedUrls: ['https://gmail.googleapis.com/gmail/v1/users/me/messages/send'],
  action: 'message.send',
};

/**
 * «Заявка → amoCRM» (docs/N8N_AMOCRM.md, 4): сделка с контактом и примечание в аккаунте владельца.
 * Адрес аккаунта у каждого свой: шаблон собирает его из `host` в теле запуска. `host` Ketner берёт
 * только из своего подключения (проверен при OAuth), а учётные данные в n8n разрешают запросы
 * только на этот адрес (`allowedDomains`) — поэтому в списке адресов одна схема.
 */
export const LEAD_TO_AMOCRM: N8nTemplateSpec = {
  id: 'lead_to_amocrm',
  version: 1,
  provider: 'amocrm',
  credentialType: 'httpHeaderAuth',
  allowedUrls: ['https://'],
  action: 'record.create_external',
};

export const N8N_TEMPLATES: readonly N8nTemplateSpec[] = [
  LEAD_TO_NOTION,
  LEAD_TO_GOOGLE_CALENDAR,
  LEAD_TO_GMAIL_CONFIRMATION,
  LEAD_TO_AMOCRM,
];

/** Одобренные JSON процессов: ключ — `<id>.v<версия>`, как имя файла в `templates/`. */
const DEFINITIONS: Readonly<Record<string, unknown>> = {
  'lead_to_notion.v1': leadToNotionV1,
  'lead_to_google_calendar.v1': leadToGoogleCalendarV1,
  'lead_to_gmail_confirmation.v1': leadToGmailConfirmationV1,
  'lead_to_amocrm.v1': leadToAmocrmV1,
};

/** Одобренный JSON процесса из репозитория; каждый вызов — своя копия. */
export function loadTemplateDefinition(spec: N8nTemplateSpec): unknown {
  const definition = DEFINITIONS[`${spec.id}.v${spec.version}`];
  if (definition === undefined) {
    throw new Error(`Нет JSON шаблона n8n ${spec.id}.v${spec.version}`);
  }
  return structuredClone(definition);
}

/** Поля владельца для «Заявка → Notion»: база и названия её свойств. */
export interface NotionLeadFields {
  /** id базы Notion (из списка баз, к которым владелец дал доступ). */
  databaseId: string;
  /** Свойство-заголовок базы (тип title): имя посетителя. */
  titleProperty: string;
  /** Свойство «ID заявки» (тип text): по нему Ketner сверяет неясный исход (N8N_TEMPLATES, 4.4). */
  leadIdProperty: string;
  /** Необязательные свойства типа text. */
  contactProperty?: string;
  questionProperty?: string;
  agentProperty?: string;
  /** Необязательное свойство типа url: ссылка на заявку в кабинете. */
  linkProperty?: string;
}

export class TemplateFieldsError extends Error {
  constructor(
    readonly code: 'fields_invalid',
    readonly field: string,
  ) {
    super(`Поле шаблона не по схеме: ${field}`);
    this.name = 'TemplateFieldsError';
  }
}

const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const REQUIRED: readonly (keyof NotionLeadFields)[] = [
  'databaseId',
  'titleProperty',
  'leadIdProperty',
];
const OPTIONAL: readonly (keyof NotionLeadFields)[] = [
  'contactProperty',
  'questionProperty',
  'agentProperty',
  'linkProperty',
];

/**
 * Поля владельца строго по схеме: лишние ключи, не строки, пустые и слишком длинные значения,
 * управляющие символы и повтор одного свойства — отказ. Текст вида `{{ … }}` здесь допустим: он
 * остаётся данными и никогда не попадает в определение процесса.
 */
export function parseNotionLeadFields(input: unknown): NotionLeadFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(REQUIRED as string[]).includes(key) && !(OPTIONAL as string[]).includes(key)) {
      throw new TemplateFieldsError('fields_invalid', key);
    }
  }
  const out: Record<string, string> = {};
  for (const key of [...REQUIRED, ...OPTIONAL]) {
    const value = record[key];
    if (value === undefined && OPTIONAL.includes(key)) continue;
    if (typeof value !== 'string') throw new TemplateFieldsError('fields_invalid', key);
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 100 || CONTROL.test(trimmed)) {
      throw new TemplateFieldsError('fields_invalid', key);
    }
    if (key === 'databaseId' && !NOTION_ID.test(trimmed)) {
      throw new TemplateFieldsError('fields_invalid', key);
    }
    out[key] = trimmed;
  }
  const properties = Object.entries(out)
    .filter(([key]) => key !== 'databaseId')
    .map(([, name]) => name);
  if (new Set(properties).size !== properties.length) {
    throw new TemplateFieldsError('fields_invalid', 'duplicate_property');
  }
  return out as unknown as NotionLeadFields;
}

/** Предел Notion на один текстовый объект. */
const NOTION_TEXT_MAX = 2000;

function text(value: string): { rich_text: { text: { content: string } }[] } {
  return { rich_text: [{ text: { content: value.slice(0, NOTION_TEXT_MAX) } }] };
}

export interface NotionLeadContext {
  agentName: string;
  /** Ссылка на заявку в кабинете; без неё свойство-ссылка не заполняется. */
  leadUrl: string | null;
}

/**
 * Тело `POST /v1/pages` для заявки. Только поля заявки, которые владелец выбрал; без данных
 * разговора и без чего-либо из Ketner сверх этого.
 */
export function buildNotionLeadPage(
  lead: Pick<BotLead, 'id' | 'name' | 'contact' | 'question'>,
  fields: NotionLeadFields,
  context: NotionLeadContext,
): { parent: { database_id: string }; properties: Record<string, unknown> } {
  const title = lead.name.trim() || lead.contact.trim() || 'Заявка';
  const properties: Record<string, unknown> = {
    [fields.titleProperty]: { title: [{ text: { content: title.slice(0, NOTION_TEXT_MAX) } }] },
    [fields.leadIdProperty]: text(lead.id),
  };
  if (fields.contactProperty) properties[fields.contactProperty] = text(lead.contact);
  if (fields.questionProperty) properties[fields.questionProperty] = text(lead.question);
  if (fields.agentProperty) properties[fields.agentProperty] = text(context.agentName);
  if (fields.linkProperty && context.leadUrl) {
    properties[fields.linkProperty] = { url: context.leadUrl };
  }
  return { parent: { database_id: fields.databaseId }, properties };
}

// --- «Заявка → Google Календарь» ---------------------------------------------------------------

export type TemplateLanguage = 'ru' | 'en';

/** Через сколько минут после заявки событие: сразу, 15/30 мин, 1/2/4 ч, 1/2 дня. */
export const CALENDAR_DELAYS_MINUTES = [0, 15, 30, 60, 120, 240, 1440, 2880] as const;
/** Длительность события, минуты. */
export const CALENDAR_DURATIONS_MINUTES = [15, 30, 45, 60] as const;

export type CalendarDurationMinutes = (typeof CALENDAR_DURATIONS_MINUTES)[number];

/** Что выбирает владелец: через сколько минут после заявки событие и его длительность. */
export interface GoogleCalendarOwnerFields {
  /** Из `CALENDAR_DELAYS_MINUTES`; у копий, включённых до списка, — прежние 1–48 ч. */
  delayMinutes: number;
  durationMinutes: CalendarDurationMinutes;
}

/** Поля шаблона у агента: выбор владельца, календарь, который создал Ketner, и язык текстов. */
export interface GoogleCalendarLeadFields extends GoogleCalendarOwnerFields {
  calendarId: string;
  language: TemplateLanguage;
}

export const CALENDAR_DEFAULTS: GoogleCalendarOwnerFields = {
  delayMinutes: 120,
  durationMinutes: 30,
};

function wholeNumber(value: unknown): number | null {
  const number = typeof value === 'string' && /^[0-9]{1,4}$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isInteger(number) ? number : null;
}

function oneOf<T extends number>(list: readonly T[], value: number | null): value is T {
  return value !== null && (list as readonly number[]).includes(value);
}

function calendarDuration(value: unknown): CalendarDurationMinutes {
  const duration = value === undefined ? CALENDAR_DEFAULTS.durationMinutes : wholeNumber(value);
  if (!oneOf(CALENDAR_DURATIONS_MINUTES, duration)) {
    throw new TemplateFieldsError('fields_invalid', 'durationMinutes');
  }
  return duration;
}

/** Выбор владельца строго по схеме: лишние ключи и значения вне списка — отказ. */
export function parseGoogleCalendarOwnerFields(input: unknown): GoogleCalendarOwnerFields {
  if (input === undefined || input === null) return { ...CALENDAR_DEFAULTS };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'delayMinutes' && key !== 'durationMinutes') {
      throw new TemplateFieldsError('fields_invalid', key);
    }
  }
  const delayMinutes =
    record.delayMinutes === undefined
      ? CALENDAR_DEFAULTS.delayMinutes
      : wholeNumber(record.delayMinutes);
  if (!oneOf(CALENDAR_DELAYS_MINUTES, delayMinutes)) {
    throw new TemplateFieldsError('fields_invalid', 'delayMinutes');
  }
  return { delayMinutes, durationMinutes: calendarDuration(record.durationMinutes) };
}

/** Поля для хранения в `automation_deployments.fields` (строки). */
export function storedGoogleCalendarFields(
  fields: GoogleCalendarLeadFields,
): Record<string, string> {
  return {
    calendarId: fields.calendarId,
    delayMinutes: String(fields.delayMinutes),
    durationMinutes: String(fields.durationMinutes),
    language: fields.language,
  };
}

/**
 * Сохранённое смещение. Копии, включённые до списка в минутах, хранят `delayHours` (1–48, целое):
 * они работают как прежде, пока владелец не сохранит поля заново.
 */
function storedDelayMinutes(record: Record<string, unknown>): number {
  if (record.delayMinutes !== undefined) {
    if (record.delayHours !== undefined) throw new TemplateFieldsError('fields_invalid', '*');
    const minutes = wholeNumber(record.delayMinutes);
    if (!oneOf(CALENDAR_DELAYS_MINUTES, minutes)) {
      throw new TemplateFieldsError('fields_invalid', 'delayMinutes');
    }
    return minutes;
  }
  if (record.delayHours === undefined) return CALENDAR_DEFAULTS.delayMinutes;
  const hours = wholeNumber(record.delayHours);
  if (hours === null || hours < 1 || hours > 48) {
    throw new TemplateFieldsError('fields_invalid', 'delayHours');
  }
  return hours * 60;
}

/** Сохранённые поля шаблона: id календаря — только той формы, что выдаёт Google. */
export function parseGoogleCalendarFields(input: unknown): GoogleCalendarLeadFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const { calendarId, language, ...owner } = input as Record<string, unknown>;
  if (typeof calendarId !== 'string' || !CALENDAR_ID.test(calendarId)) {
    throw new TemplateFieldsError('fields_invalid', 'calendarId');
  }
  if (language !== 'ru' && language !== 'en') {
    throw new TemplateFieldsError('fields_invalid', 'language');
  }
  for (const key of Object.keys(owner)) {
    if (key !== 'delayMinutes' && key !== 'delayHours' && key !== 'durationMinutes') {
      throw new TemplateFieldsError('fields_invalid', key);
    }
  }
  return {
    delayMinutes: storedDelayMinutes(owner),
    durationMinutes: calendarDuration(owner.durationMinutes),
    calendarId,
    language,
  };
}

/** Название календаря, который Ketner создаёт для заявок. */
export function leadCalendarName(language: TemplateLanguage): string {
  return language === 'en' ? 'Ketner requests' : 'Заявки Ketner';
}

export interface CalendarLeadContext {
  agentName: string;
  leadUrl: string;
  /** Часовой пояс владельца (IANA) для показа времени; без него — UTC. */
  timeZone: string | null;
}

const SUMMARY_MAX = 200;
const DESCRIPTION_MAX = 4000;

/**
 * Тело `POST /calendars/{id}/events` для заявки: «связаться с клиентом» через N минут после заявки.
 * Без участников и конференции (никому, кроме владельца, ничего не уходит), напоминания — по
 * умолчанию календаря; id заявки — в `extendedProperties.private` для сверки.
 */
export function buildCalendarLeadEvent(
  lead: Pick<BotLead, 'id' | 'name' | 'contact' | 'question' | 'createdAt'>,
  fields: GoogleCalendarLeadFields,
  context: CalendarLeadContext,
): { calendarId: string; event: Record<string, unknown> } {
  const en = fields.language === 'en';
  const who = [lead.name.trim(), lead.contact.trim()].filter(Boolean).join(' — ');
  const summary = `${en ? 'Contact' : 'Связаться:'} ${who || (en ? 'client' : 'клиент')}`;
  const description = [
    lead.question.trim(),
    '',
    `${en ? 'Agent' : 'Агент'}: ${context.agentName}`,
    `${en ? 'Request' : 'Заявка'}: ${context.leadUrl}`,
  ]
    .join('\n')
    .trim();
  const created = Date.parse(lead.createdAt);
  const start = new Date(
    (Number.isNaN(created) ? Date.now() : created) + fields.delayMinutes * 60_000,
  );
  const end = new Date(start.getTime() + fields.durationMinutes * 60_000);
  const zone = context.timeZone ? { timeZone: context.timeZone } : {};
  return {
    calendarId: fields.calendarId,
    event: {
      summary: summary.slice(0, SUMMARY_MAX),
      description: description.slice(0, DESCRIPTION_MAX),
      start: { dateTime: start.toISOString(), ...zone },
      end: { dateTime: end.toISOString(), ...zone },
      reminders: { useDefault: true },
      extendedProperties: { private: { ketnerLeadId: lead.id } },
    },
  };
}

// --- «Подтверждение клиенту из Gmail» ---------------------------------------------------------

/** Поля шаблона у агента: выбор владельца, язык письма и когда владелец одобрил этот текст. */
export interface GmailLeadFields extends GmailOwnerFields {
  language: TemplateLanguage;
  /** Время одобрения (ISO): заявки до него письма не получают. */
  approvedAt: string;
}

export const GMAIL_DEFAULTS: GmailOwnerFields = { variant: 'short', signature: '' };

/** Выбор владельца строго по схеме: вариант текста и подпись в одну строку. */
export function parseGmailOwnerFields(input: unknown): GmailOwnerFields {
  if (input === undefined || input === null) return { ...GMAIL_DEFAULTS };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'variant' && key !== 'signature') {
      throw new TemplateFieldsError('fields_invalid', key);
    }
  }
  const variant = record.variant === undefined ? GMAIL_DEFAULTS.variant : record.variant;
  if (!GMAIL_VARIANTS.includes(variant as GmailVariant)) {
    throw new TemplateFieldsError('fields_invalid', 'variant');
  }
  const raw = record.signature === undefined ? '' : record.signature;
  if (typeof raw !== 'string' || raw.length > SIGNATURE_MAX * 2) {
    throw new TemplateFieldsError('fields_invalid', 'signature');
  }
  const signature = oneLine(raw, SIGNATURE_MAX);
  return { variant: variant as GmailVariant, signature };
}

export function storedGmailFields(fields: GmailLeadFields): Record<string, string> {
  return {
    variant: fields.variant,
    signature: fields.signature,
    language: fields.language,
    approvedAt: fields.approvedAt,
  };
}

/** Сохранённые поля: язык и время одобрения обязательны. */
export function parseGmailFields(input: unknown): GmailLeadFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const { language, approvedAt, ...owner } = input as Record<string, unknown>;
  if (language !== 'ru' && language !== 'en') {
    throw new TemplateFieldsError('fields_invalid', 'language');
  }
  if (typeof approvedAt !== 'string' || Number.isNaN(Date.parse(approvedAt))) {
    throw new TemplateFieldsError('fields_invalid', 'approvedAt');
  }
  return { ...parseGmailOwnerFields(owner), language, approvedAt };
}

// --- «Заявка → amoCRM» -------------------------------------------------------------------------

/** Поля шаблона у агента: воронка и этап из списков аккаунта; язык текстов сделки. */
export interface AmocrmLeadFields {
  pipelineId: number;
  statusId: number;
  language: TemplateLanguage;
}

const AMOCRM_ID = /^[1-9][0-9]{0,11}$/;

function amocrmId(value: unknown, field: string): number {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !AMOCRM_ID.test(text)) {
    throw new TemplateFieldsError('fields_invalid', field);
  }
  return Number(text);
}

/** Выбор владельца строго по схеме: id воронки и этапа (сервер сверяет их со списками аккаунта). */
export function parseAmocrmOwnerFields(input: unknown): { pipelineId: number; statusId: number } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'pipelineId' && key !== 'statusId') {
      throw new TemplateFieldsError('fields_invalid', key);
    }
  }
  return {
    pipelineId: amocrmId(record.pipelineId, 'pipelineId'),
    statusId: amocrmId(record.statusId, 'statusId'),
  };
}

export function storedAmocrmFields(fields: AmocrmLeadFields): Record<string, string> {
  return {
    pipelineId: String(fields.pipelineId),
    statusId: String(fields.statusId),
    language: fields.language,
  };
}

/** Сохранённые поля шаблона. */
export function parseAmocrmFields(input: unknown): AmocrmLeadFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TemplateFieldsError('fields_invalid', '*');
  }
  const { language, ...owner } = input as Record<string, unknown>;
  if (language !== 'ru' && language !== 'en') {
    throw new TemplateFieldsError('fields_invalid', 'language');
  }
  return { ...parseAmocrmOwnerFields(owner), language };
}

/** Метка заявки в названии сделки: по ней Ketner находит сделку при неясном исходе. */
export function amocrmLeadMark(leadId: string): string {
  return `K-${leadId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
}

const AMOCRM_NAME_MAX = 255;
const AMOCRM_NOTE_MAX = 4000;
const EMAIL = /^[^\s@<>",;]{1,64}@[^\s@<>",;]{1,190}\.[^\s@<>",;]{2,}$/;

/** Вид контакта клиента: телефон, почта или другое (ник, ссылка) — в примечание. */
export function amocrmContactKind(contact: string): 'PHONE' | 'EMAIL' | null {
  const value = contact.trim();
  if (EMAIL.test(value)) return 'EMAIL';
  const digits = value.replace(/[\s()+.-]/g, '');
  if (/^[0-9]{7,15}$/.test(digits) && /^\+?[0-9\s().-]+$/.test(value)) return 'PHONE';
  return null;
}

export interface AmocrmLeadContext {
  agentName: string;
  leadUrl: string;
}

/**
 * Тело запуска «Заявка → amoCRM»: сделка с контактом для `POST /api/v4/leads/complex` и текст
 * примечания. Только поля заявки — без разговора и без чего-либо из Ketner сверх этого.
 */
export function buildAmocrmLead(
  lead: Pick<BotLead, 'id' | 'name' | 'contact' | 'question'>,
  fields: AmocrmLeadFields,
  context: AmocrmLeadContext,
): { lead: Record<string, unknown>; note: string } {
  const en = fields.language === 'en';
  const name = lead.name.trim() || lead.contact.trim() || (en ? 'client' : 'клиент');
  const mark = amocrmLeadMark(lead.id);
  const prefix = en ? 'Ketner request' : 'Заявка Ketner';
  const tail = ` · ${mark}`;
  const title = `${prefix}: ${name}`.slice(0, AMOCRM_NAME_MAX - tail.length) + tail;
  const contact = lead.contact.trim();
  const kind = amocrmContactKind(contact);
  const person: Record<string, unknown> = { name: name.slice(0, AMOCRM_NAME_MAX) };
  if (kind) {
    person.custom_fields_values = [
      { field_code: kind, values: [{ enum_code: 'WORK', value: contact.slice(0, 200) }] },
    ];
  }
  const note = [
    lead.question.trim(),
    '',
    ...(contact && !kind ? [`${en ? 'Contact' : 'Контакт'}: ${contact}`] : []),
    `${en ? 'Agent' : 'Агент'}: ${context.agentName}`,
    `${en ? 'Request' : 'Заявка'}: ${context.leadUrl}`,
  ]
    .join('\n')
    .trim()
    .slice(0, AMOCRM_NOTE_MAX);
  return {
    lead: {
      name: title,
      pipeline_id: fields.pipelineId,
      status_id: fields.statusId,
      _embedded: { tags: [{ name: 'Ketner' }], contacts: [person] },
    },
    note,
  };
}

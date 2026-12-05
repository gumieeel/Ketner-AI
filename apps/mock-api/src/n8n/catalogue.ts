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

export type N8nProvider = 'notion' | 'slack' | 'trello' | 'google';

export interface N8nTemplateSpec extends TemplateRules {
  id: string;
  version: number;
  provider: N8nProvider;
  /** Действие для platform/risk.ts. */
  action: 'record.create_external';
}

export const LEAD_TO_NOTION: N8nTemplateSpec = {
  id: 'lead_to_notion',
  version: 1,
  provider: 'notion',
  credentialType: 'notionApi',
  allowedUrls: ['https://api.notion.com/v1/pages'],
  action: 'record.create_external',
};

export const N8N_TEMPLATES: readonly N8nTemplateSpec[] = [LEAD_TO_NOTION];

/** Одобренные JSON процессов: ключ — `<id>.v<версия>`, как имя файла в `templates/`. */
const DEFINITIONS: Readonly<Record<string, unknown>> = {
  'lead_to_notion.v1': leadToNotionV1,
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

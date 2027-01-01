/**
 * Честность анализа (пункт 7 блока «Решения 10.12.2026: качество агентов»):
 *
 * - у каждой рекомендации есть список «что нужно от вас для запуска» (прайс-лист, ответы на частые
 *   вопросы, часы работы, доступы). Модель пишет его в `dataNeeded`; пустой — сервер ставит
 *   известное по рецепту и нужным возможностям, так что список не пустой никогда;
 * - если задачу полностью решает простая автоматизация без ИИ, анализ говорит об этом
 *   (`simplerOption`): модель пишет, как обойтись без ИИ, сервер отбрасывает пустые отписки.
 */

import type { Language } from '../types.js';
import type { RecipeId } from './analysis-map.js';
import type { CapabilityId } from './capabilities.js';
import { OWN_SERVICE_IDS, OWN_SERVICES, type OwnServiceId } from './own-services.js';

type Texts = { ru: string; en: string };

/** Пунктов «что нужно от вас» в рекомендации. */
export const LAUNCH_NEEDS_MAX = 5;

const FAQ: Texts = {
  ru: 'Частые вопросы клиентов и ответы на них',
  en: 'Common customer questions and answers',
};
const PRICES: Texts = { ru: 'Цены или прайс-лист', en: 'Prices or a price list' };
const HOURS: Texts = {
  ru: 'Адрес, часы работы и условия',
  en: 'Address, opening hours and terms',
};

/** Разделы Ketner: что нужно от владельца, — рядом с описанием раздела. */
const OWN = Object.fromEntries(
  OWN_SERVICE_IDS.map((id) => [id, [...OWN_SERVICES[id].needs]]),
) as Record<OwnServiceId, Texts[]>;

const BY_RECIPE: Record<RecipeId, Texts[]> = {
  ...OWN,
  customer_bot: [FAQ, PRICES, HOURS],
  personal_assistant: [
    {
      ru: 'Примеры ваших писем и ответов, которые вы считаете удачными',
      en: 'Examples of your emails and replies that you consider good',
    },
  ],
  study_assistant: [
    {
      ru: 'Учебные материалы: конспекты, файлы, задания',
      en: 'Study materials: notes, files, tasks',
    },
  ],
  weekly_content: [
    { ru: 'Темы и примеры удачных постов', en: 'Topics and examples of good posts' },
  ],
};

const BY_CAPABILITY: Partial<Record<CapabilityId, Texts[]>> = {
  ...OWN,
  customer_bot_page: [FAQ, PRICES, HOURS],
  personal_assistant: BY_RECIPE.personal_assistant,
  auto_posting: [
    { ru: 'Темы и примеры удачных постов', en: 'Topics and examples of good posts' },
    { ru: 'Доступ к каналу, где публиковать', en: 'Access to the channel to post in' },
  ],
  text_generation: [{ ru: 'Примеры удачных текстов', en: 'Examples of good texts' }],
  document_text: [
    { ru: 'Образцы документов, с которыми нужно работать', en: 'Sample documents to work with' },
  ],
  document_tools: [
    { ru: 'Образцы документов, с которыми нужно работать', en: 'Sample documents to work with' },
  ],
  pdf_reading: [
    { ru: 'Образцы документов, с которыми нужно работать', en: 'Sample documents to work with' },
  ],
  image_generation: [
    { ru: 'Примеры изображений в вашем стиле', en: 'Example images in your style' },
  ],
  vision: [{ ru: 'Примеры фотографий, которые нужно разбирать', en: 'Example photos to process' }],
  voice: [{ ru: 'Записи звонков или голосовых сообщений', en: 'Call or voice message recordings' }],
  web_search: [{ ru: 'Какие сайты и темы отслеживать', en: 'Which sites and topics to follow' }],
  calendar_booking: [
    {
      ru: 'Список услуг с длительностью и ценой',
      en: 'List of services with duration and price',
    },
    { ru: 'Часы работы и выходные', en: 'Opening hours and days off' },
  ],
  follow_ups: [
    {
      ru: 'Тексты напоминаний и когда их отправлять',
      en: 'Reminder texts and when to send them',
    },
  ],
  crm: [{ ru: 'Доступ к вашей CRM', en: 'Access to your CRM' }],
  spreadsheets_sync: [
    { ru: 'Google-аккаунт для таблицы', en: 'A Google account for the spreadsheet' },
  ],
  email: [{ ru: 'Доступ к почтовому ящику', en: 'Access to the mailbox' }],
  messengers: [
    {
      ru: 'Доступ к аккаунту мессенджера бизнеса',
      en: 'Access to the business messenger account',
    },
  ],
  scheduled_runs: [{ ru: 'Что и когда запускать по расписанию', en: 'What to run and when' }],
  external_actions: [
    {
      ru: 'Доступ к сервису, где выполняется действие',
      en: 'Access to the service where the action happens',
    },
  ],
  api_access: [
    {
      ru: 'Доступ к вашей программе, которая будет обращаться к ИИ',
      en: 'Access to your program that will call the AI',
    },
  ],
  code_agent: [{ ru: 'Доступ к коду проекта', en: 'Access to the project code' }],
  github_repo: [{ ru: 'Доступ к репозиторию GitHub', en: 'Access to the GitHub repository' }],
  cross_check: [{ ru: 'Примеры вопросов для проверки', en: 'Example questions to check' }],
  model_compare: [{ ru: 'Примеры вопросов для проверки', en: 'Example questions to check' }],
};

const GENERIC: Texts = {
  ru: 'Примеры того, как вы делаете это сейчас: тексты, файлы, таблицы',
  en: 'Examples of how you do this now: texts, files, spreadsheets',
};

const key = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s.,;:!—–-]+/g, ' ')
    .trim();

/**
 * «Что нужно от вас для запуска»: список модели (без повторов), а если он пуст — известное по
 * рецепту или, без рецепта, по нужным возможностям; потребность «other» — её описание. Не пустой
 * никогда.
 */
export function launchNeeds(
  item: {
    dataNeeded: string[];
    recipe: RecipeId | null;
    requires: CapabilityId[];
    otherRequirement?: string | null;
  },
  language: Language,
): string[] {
  const seen = new Set<string>();
  const unique = (values: string[]) =>
    values.filter((value) => {
      const trimmed = value.trim();
      const id = key(trimmed);
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  const own = unique(item.dataNeeded.map((value) => value.trim()));
  if (own.length > 0) return own.slice(0, LAUNCH_NEEDS_MAX);
  // Рецепт знает свои материалы точнее; общая «генерация текста» — только если больше ничего нет.
  const capabilities = item.requires.filter(
    (id) => id !== 'text_generation' || item.requires.length === 1,
  );
  const known = (
    item.recipe ? BY_RECIPE[item.recipe] : capabilities.flatMap((id) => BY_CAPABILITY[id] ?? [])
  ).map((texts) => texts[language]);
  const other =
    item.requires.includes('other') && item.otherRequirement?.trim()
      ? [item.otherRequirement.trim()]
      : [];
  const fallback = unique([...known, ...other]);
  return (fallback.length > 0 ? fallback : [GENERIC[language]]).slice(0, LAUNCH_NEEDS_MAX);
}

/** Отписки вместо ответа: «нет», «—», «не нужно» — простой альтернативы нет. */
const EMPTY_ANSWER =
  /^(нет|не требуется|не нужно|не подходит|отсутствует|no|none|n\/a|null|not applicable|-|—|–)\.?$/i;

/**
 * Частичная замена, а не «тот же результат без ИИ»: «пока можно», «как минимум», «снимет часть»,
 * «…, но он не соберёт данные». Прогон набора оценки 14.12.2026
 * (docs/evals/ANALYSIS_HONESTY_2026-12-14.md): так модель писала у агентов для клиентов.
 */
const PARTIAL_RU =
  /(^|[^а-яё])(част(ь|и|ично|ичн[а-яё]*)|пока|на первое время|минимум|минимальн[а-яё]*|хотя бы)(?![а-яё])|(^|[^а-яё])но\s+((он|она|оно|они|это|так)\s+)?не(?![а-яё])/iu;
const PARTIAL_EN =
  /\b(part|partial|partially|for now|at least|in the meantime|minimum|minimal)\b|\bbut\s+((it|this|they)\s+)?(won't|will not|can't|cannot|doesn't|does not|don't)\b/i;
/** Ручная работа («вручную», «звонком», «ручной работой») — не автоматизация. Прогон 15.12.2026. */
const MANUAL_RU = /(^|[^а-яё])(вручную|звонком)(?![а-яё])|ручн[а-яё]*\s+работ/iu;
const MANUAL_EN = /\b(manually|by hand|manual work|by phone call)\b/i;

/**
 * «Хватит простой автоматизации без ИИ»: как обойтись без ИИ (форма заявки, автоответ, шаблон,
 * таблица, напоминание по расписанию) — с тем же результатом. Пусто, отписка, частичная замена
 * или ручная работа — `null`.
 */
export function simplerOption(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  if (!text || EMPTY_ANSWER.test(text)) return null;
  if (PARTIAL_RU.test(text) || PARTIAL_EN.test(text)) return null;
  if (MANUAL_RU.test(text) || MANUAL_EN.test(text)) return null;
  return text;
}

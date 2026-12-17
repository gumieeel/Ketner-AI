import planFacts from './plan-facts.json';

/**
 * Тарифы на работающие решения для текстов сайта. Источник — services/tiers.ts на сервере; копию в
 * plan-facts.json сверяет apps/mock-api/src/services/plan-facts.test.ts.
 */
export interface TierFacts {
  id: string;
  name: string;
  priceUsd: number;
  activeSolutions: number;
  monthlyRequests: number;
  externalServices: number;
  integrationHelp: { kind: 'widget_install' } | { kind: 'hours'; hoursPerMonth: number };
  /** Анализов бизнеса в сутки с полным планом (ANALYSIS_V2 5.5). */
  analysesPerDay: number;
  /** Запись клиентов (агент-работник): во всех тарифах от Start (решения владельца 16.12 и 17.12.2026). */
  bookingWorker: boolean;
}

export const TIERS = planFacts.tiers.items as TierFacts[];

/**
 * Подключения к внешним сервисам — системам данных с учётными данными клиента (Google Таблицы, CRM,
 * календарь). Работают с этапа F (Google Таблицы, 23.11.2026): сайт показывает число сервисов тарифа.
 * Каналы (страница бота, виджет, бот клиента в Telegram) сервисами не считаются (решение
 * владельца 23.11.2026).
 */
export const EXTERNAL_SERVICES_LIVE = true;

/**
 * Канал «ваш бот в Telegram» (docs/TELEGRAM_CHANNEL.md) открыт всем с 03.12.2026: тексты сайта
 * называют его без «позже» — это проверяет tests/product-texts.test.tsx. Вместе с
 * `TELEGRAM_CHANNEL_ENABLED` на сервере (telegram-channel/switch.ts): выключили канал — `false` и
 * тексты обратно.
 */
export const CUSTOMER_TELEGRAM_CHANNEL_LIVE = true;

/**
 * Шаблон «Заявка → Notion» (docs/N8N_TEMPLATES.md) открыт всем: тексты сайта называют Notion среди
 * мест, куда приходят заявки, — это проверяет tests/product-texts.test.tsx. Вместе с
 * `N8N_TEMPLATES_ENABLED` на сервере (n8n/switch.ts): выключили — `false` и тексты обратно
 * (docs/N8N_TEMPLATES.md, раздел 12).
 */
export const NOTION_TEMPLATE_LIVE = true;

/**
 * Шаблон «Заявка → Google Календарь» (docs/N8N_GOOGLE_TEMPLATES.md) открыт всем: тексты сайта называют
 * Google Календарь среди мест, куда приходят заявки, — это проверяет tests/product-texts.test.tsx.
 * Вместе с `GOOGLE_TEMPLATES_ENABLED` на сервере (n8n/google-switch.ts): выключили — `false` и
 * тексты обратно (docs/N8N_GOOGLE_TEMPLATES.md, раздел 9).
 */
export const GOOGLE_CALENDAR_TEMPLATE_LIVE = true;
export const TIER_WARN_RATE = planFacts.tiers.warnRate;
export const TIER_GRACE_RATE = planFacts.tiers.graceRate;

/** Цена самого младшего тарифа для «от $N в месяц». */
export const STARTING_PRICE = `$${Math.min(...TIERS.map((tier) => tier.priceUsd))}`;

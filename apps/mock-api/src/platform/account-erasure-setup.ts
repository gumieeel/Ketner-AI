/**
 * Все регистрации очистки при удалении аккаунта — в одном месте: так сервер и скрипт поддержки
 * (scripts/erase-account.ts) удаляют одно и то же. Новая возможность с данными аккаунта
 * добавляет сюда свою регистрацию и убирает свою строку из `UNREGISTERED_ACCOUNT_DATA`.
 */

import type { GoogleConnectionStore } from '../google/connection-store.js';
import { registerGoogleErasure } from '../google/erasure.js';
import type { GoogleVerifierStore } from '../google/verifier-store.js';
import type { GooglePrefsStore } from '../google/prefs.js';
import { registerWaitlistErasure, type WaitlistStore } from '../discovery/waitlist.js';
import type { TelegramChannelStore } from '../telegram-channel/channel-store.js';
import { registerTelegramChannelErasure } from '../telegram-channel/erasure.js';
import type { WhatsAppChannelStore } from '../whatsapp-channel/channel-store.js';
import { registerWhatsAppChannelErasure } from '../whatsapp-channel/erasure.js';
import { registerN8nErasure, type N8nErasureDeps } from '../n8n/erasure.js';
import { registerSolutionErasure, type SolutionErasureDeps } from '../builder/erasure.js';
import {
  registerImplementationRequestErasure,
  type ImplementationRequestErasureDeps,
} from '../pricing/erasure.js';
import { registerPaymentErasure, type PaymentErasureDeps } from '../payments/erasure.js';
import { registerMailErasure, type MailErasureDeps } from '../mail/erasure.js';
import { registerBitrix24Erasure, type Bitrix24ErasureDeps } from '../bitrix24/erasure.js';
import { registerScenarioErasure, type ScenarioErasureDeps } from '../scenarios/erasure.js';
import { registerSkillsErasure, type SkillsErasureDeps } from '../skills/erasure.js';
import type { AccountErasure } from './account-erasure.js';
import { registerTrialErasure, type AccountTrial } from '../billing/trials.js';
import type { DocStore } from '../store/doc-store.js';

export interface AccountErasureDeps {
  google: {
    store: GoogleConnectionStore;
    verifiers?: GoogleVerifierStore;
    prefs?: GooglePrefsStore;
    fetchImpl?: typeof fetch;
    log?: (message: string) => void;
  };
  // Ниже поля обязательны: сервер и скрипт передают каждое — хранилище или явный `null` (раздел
  // закрыт), — так новая очистка, забытая в одном из мест, не соберётся.
  /** Лист ожидания «Хочу это» (docs/ANALYSIS_V2.md, 4.1). */
  waitlist: WaitlistStore | null;
  /** Пробный период тарифа (billing/trials.ts). */
  trials: DocStore<AccountTrial> | null;
  /** Каналы Telegram владельца (docs/TELEGRAM_CHANNEL.md, раздел 7). */
  telegramChannels: TelegramChannelStore | null;
  /** Каналы WhatsApp (docs/WHATSAPP_CHANNEL.md, раздел 10). */
  whatsappChannels: WhatsAppChannelStore | null;
  /** Подключения шаблонов n8n (docs/N8N_TEMPLATES.md, 3.4); `null` — до миграции 0018. */
  n8n: N8nErasureDeps | null;
  /**
   * Решения и всё, что каскадом базы уходит с ними: диалоги, сообщения, заявки, записи клиентов
   * (builder/erasure.ts; docs/AGENT_WORKER_V1.md, 13, п. 8). Регистрируется последним: шаги каналов
   * и n8n сначала снимают внешнее (вебхуки, процессы в n8n), потом строки удаляет каскад. `null` —
   * только в тестах других шагов: сервер и скрипт передают зависимости всегда.
   */
  solutions: SolutionErasureDeps | null;
  /**
   * Заявки на внедрение и их журнал (pricing/erasure.ts; решение владельца 15.12.2026 — удалять с
   * аккаунтом). `null` — только в тестах других шагов.
   */
  implementationRequests: ImplementationRequestErasureDeps | null;
  /**
   * Подписки на тарифы (payments/erasure.ts; решение владельца 17.12.2026): подписки и ссылки на
   * оплату удаляются, в журнале событий стирается привязка к аккаунту. `null` — только в тестах
   * других шагов.
   */
  payments: PaymentErasureDeps | null;
  /** Почтовые ящики и письма (mail/erasure.ts). `null` — только в тестах других шагов. */
  mail: MailErasureDeps | null;
  /** Сценарии, запуски, журнал действий, адреса форм (scenarios/erasure.ts). `null` — только в тестах. */
  scenarios: ScenarioErasureDeps | null;
  /** Подключение Bitrix24 (bitrix24/erasure.ts). `null` — только в тестах других шагов. */
  bitrix24: Bitrix24ErasureDeps | null;
  /** Сделки и настройки бизнеса (skills/erasure.ts). `null` — только в тестах других шагов. */
  skills: SkillsErasureDeps | null;
}

export function registerAccountErasure(registry: AccountErasure, deps: AccountErasureDeps): void {
  registerGoogleErasure(registry, deps.google);
  if (deps.waitlist) registerWaitlistErasure(registry, deps.waitlist);
  if (deps.trials) registerTrialErasure(registry, deps.trials);
  if (deps.telegramChannels) registerTelegramChannelErasure(registry, deps.telegramChannels);
  if (deps.whatsappChannels) registerWhatsAppChannelErasure(registry, deps.whatsappChannels);
  if (deps.n8n) registerN8nErasure(registry, deps.n8n);
  if (deps.implementationRequests) {
    registerImplementationRequestErasure(registry, deps.implementationRequests);
  }
  if (deps.payments) registerPaymentErasure(registry, deps.payments);
  if (deps.mail) registerMailErasure(registry, deps.mail);
  if (deps.scenarios) registerScenarioErasure(registry, deps.scenarios);
  if (deps.bitrix24) registerBitrix24Erasure(registry, deps.bitrix24);
  if (deps.skills) registerSkillsErasure(registry, deps.skills);
  // Последним: шаги выше сначала снимают внешнее, потом каскад от solutions удаляет строки.
  if (deps.solutions) registerSolutionErasure(registry, deps.solutions);
}

/**
 * Данные аккаунта, у которых очистки в реестре ещё нет (на 15.12.2026). Скрипт поддержки печатает
 * этот список: пока строка здесь, эти данные удаляются вручную.
 */
export const UNREGISTERED_ACCOUNT_DATA: ReadonlyArray<{ area: string; where: string }> = [
  {
    area: 'Аккаунт и вход',
    where:
      'ketner_users; Better Auth: user, session, account, verification; revoked_tokens; api_keys',
  },
  {
    area: 'Анализ задачи',
    where:
      'discovery_analyses, discovery_opportunities, discovery_plans (implementation_estimates — каскадом с анализом)',
  },
  {
    area: 'Журнал исполнений',
    where:
      'executions, execution_events, execution_effects (agent_deployments удаляются с решениями, у executions обнуляется solution_id)',
  },
  {
    area: 'Счётчики и тариф',
    where:
      'ketner_docs: cost_counters (обращения тарифа, бесплатный лимит, отметки уведомлений), account_tiers; usage_metrics; ketner_docs: usage',
  },
  {
    area: 'Подключение GitHub',
    where: 'github_connections (+ отзыв токена в GitHub)',
  },
  {
    area: 'Прежний чат, Code и картинки (закрыты)',
    where:
      'conversations, messages, feedbacks; code_projects, code_project_files; generated_images; ketner_docs: compare_votes',
  },
  {
    area: 'Оплата (хранить по закону — решение владельца, не удалять вслепую)',
    where:
      'subscriptions, crypto_invoices; ketner_docs: payments, stars_subscriptions, premium_credits, legacy_credits, low_credit_notices, notification_prefs',
  },
  {
    area: 'Поддержка и обратная связь',
    where: 'ketner_docs: support_tickets, support_meta, contact_messages',
  },
];

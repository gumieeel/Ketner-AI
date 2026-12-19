/**
 * Telegram Business, шаг 1c-1 (docs/PRODUCT_V2.md, 1.3 и 1.9): подключение бота Ketner к Telegram
 * владельца хранится в базе (`telegram_business_connections`, миграция 0026) и получает агента.
 *
 * - `business_connection` → строка подключения: владелец найден по `users.telegramChatId` —
 *   `connected`, не найден — `pending_link` и подсказка, как привязать Telegram; отключили — строка
 *   закрывается.
 * - Агент: у владельца один агент для клиентов — он и отвечает; несколько — бот Ketner просит выбрать
 *   кнопками (`bz:a:<id решения>`); ни одного — подсказка создать агента. Выбор проверяется: агент
 *   этого владельца и подключение этого владельца.
 * - Владелец привязал Telegram к Ketner позже — ждущее подключение получает владельца
 *   (`linkTelegram` в боте вызывает `linked`).
 * - Режим по умолчанию — «Черновик» (колонка `mode`). На этом шаге клиентам ничего не отвечается:
 *   сообщения клиентов обрабатывает следующий шаг (1c-2). Об этом говорит и текст владельцу.
 *
 * Всё — за `TELEGRAM_BUSINESS_ENABLED` (наблюдатель не передаёт обновления при выключенном).
 * В текстах владельцу из чужих данных — только имена агентов (экранированы для Telegram HTML).
 */

import type { BusinessConnection, BusinessConnectionStore } from './business-store.js';
import type { TelegramBusinessConnection } from './business-observer.js';

/** Кнопок выбора агента в сообщении — не больше (остальные — на сайте, следующий шаг). */
export const BUSINESS_AGENT_BUTTONS = 8;
/** `callback_data` выбора агента: `bz:a:<id решения>`, Telegram допускает до 64 байт. */
export const BUSINESS_AGENT_CALLBACK = 'bz:a:';

export interface BusinessAgent {
  id: string;
  name: string;
}

export interface OwnerMessage {
  html: string;
  keyboard?: Array<Array<{ text: string; callback_data: string }>>;
}

export interface BusinessConnectionsDeps {
  /** Хранилище; `null` — базы нет (подключение не сохраняется, наблюдатель отвечает как раньше). */
  store: () => BusinessConnectionStore | null;
  /** Аккаунт Ketner по Telegram-аккаунту (личный чат с ботом: chat_id = id пользователя). */
  userByTelegram: (telegramUserId: number) => { id: string } | null;
  /** Агенты для клиентов владельца (`customer_bot`), по порядку создания. */
  agentsOf: (userId: string) => Promise<BusinessAgent[]>;
  botUsername: () => string;
  siteUrl: () => string;
  log?: (line: string) => void;
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Имя агента в одну строку, не длиннее 60 знаков. */
function agentName(name: string): string {
  const flat = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat || 'Агент';
}

export class BusinessConnections {
  private readonly log: (line: string) => void;

  constructor(private readonly deps: BusinessConnectionsDeps) {
    this.log = deps.log ?? ((line) => console.log(line));
  }

  /**
   * Обновление `business_connection`. Возвращает сообщение владельцу в его чат с ботом; `null` —
   * базы нет, сообщение пишет наблюдатель, как на шаге 1a.
   */
  async onConnection(connection: TelegramBusinessConnection): Promise<OwnerMessage | null> {
    const store = this.deps.store();
    if (!store) return null;
    const user = this.deps.userByTelegram(connection.user.id);
    const saved = await store.save({
      id: connection.id,
      userId: user?.id ?? null,
      tgUserId: connection.user.id,
      userChatId: connection.user_chat_id,
      canReply: connection.rights?.can_reply ?? connection.can_reply ?? false,
      canReadMessages: connection.rights?.can_read_messages ?? false,
      isEnabled: connection.is_enabled,
    });
    if (!saved || saved.status === 'disconnected') {
      return {
        html: 'Бот Ketner отключён от вашего Telegram. Подключить снова: «Settings» → «Chat Automation».',
      };
    }
    if (saved.status === 'pending_link') {
      return {
        html: [
          '🤝 <b>Бот Ketner подключён к вашему Telegram.</b>',
          '',
          'Аккаунт Ketner с этим Telegram не найден. Войдите на сайт через Telegram или привяжите Telegram в «Настройках» — после этого выберем агента, который будет отвечать.',
          `Сайт: ${escapeHtml(this.deps.siteUrl())}`,
        ].join('\n'),
      };
    }
    return this.agentStep(store, saved, true);
  }

  /**
   * Владелец привязал Telegram к аккаунту: ждущие подключения получают владельца. Возвращает
   * сообщения владельцу (по одному на подключение).
   */
  async linked(
    telegramUserId: number,
    userId: string,
  ): Promise<Array<{ chatId: number; message: OwnerMessage }>> {
    const store = this.deps.store();
    if (!store) return [];
    const rows = await store.linkPending(telegramUserId, userId);
    const messages: Array<{ chatId: number; message: OwnerMessage }> = [];
    for (const row of rows) {
      messages.push({ chatId: row.userChatId, message: await this.agentStep(store, row, false) });
    }
    return messages;
  }

  /**
   * Кнопка выбора агента `bz:a:<id>`. `chatId` — чат владельца с ботом: владелец — аккаунт,
   * привязанный к нему; агент — его агент для клиентов; подключение — его действующее.
   */
  async choose(
    userId: string,
    solutionId: string,
  ): Promise<{ ok: boolean; message: string; html?: string }> {
    const store = this.deps.store();
    if (!store) return { ok: false, message: 'Сейчас выбрать нельзя — попробуйте позже' };
    const agent = (await this.deps.agentsOf(userId)).find((item) => item.id === solutionId);
    if (!agent) return { ok: false, message: 'Агент не найден' };
    const active = (await store.activeForUser(userId)).filter((row) => row.status === 'connected');
    if (active.length === 0) {
      return { ok: false, message: 'Бот Ketner не подключён к вашему Telegram' };
    }
    for (const row of active) await store.setSolution(userId, row.id, solutionId);
    this.log(`[telegram-business] agent chosen connections=${active.length}`);
    return {
      ok: true,
      message: '✅ Агент выбран',
      html: chosenText(agent, active[0]!),
    };
  }

  private async agentStep(
    store: BusinessConnectionStore,
    row: BusinessConnection,
    fresh: boolean,
  ): Promise<OwnerMessage> {
    const agents = await this.deps.agentsOf(row.userId!);
    const current = agents.find((agent) => agent.id === row.solutionId);
    if (current) return { html: connectedText(current, row, fresh) };
    if (agents.length === 1) {
      const updated = (await store.setSolution(row.userId!, row.id, agents[0]!.id)) ?? row;
      return { html: connectedText(agents[0]!, updated, fresh) };
    }
    if (agents.length === 0) {
      return {
        html: [
          '🤝 <b>Бот Ketner подключён к вашему Telegram.</b>',
          '',
          'Чтобы он отвечал клиентам, нужен агент для клиентов — создайте его на сайте:',
          escapeHtml(`${this.deps.siteUrl()}/solutions`),
          '',
          rightsLine(row),
        ].join('\n'),
      };
    }
    const shown = agents.slice(0, BUSINESS_AGENT_BUTTONS);
    return {
      html: [
        '🤝 <b>Бот Ketner подключён к вашему Telegram.</b>',
        '',
        'Какой агент будет отвечать клиентам в ваших чатах?',
        ...(agents.length > shown.length
          ? [`Здесь первые ${shown.length} из ${agents.length}.`]
          : []),
        '',
        rightsLine(row),
      ].join('\n'),
      keyboard: shown.map((agent) => [
        { text: agentName(agent.name), callback_data: `${BUSINESS_AGENT_CALLBACK}${agent.id}` },
      ]),
    };
  }
}

function rightsLine(row: BusinessConnection): string {
  return row.canReply
    ? 'Право отвечать в чатах есть.'
    : '⚠️ Нет права отвечать в чатах: включите его в Telegram → «Settings» → «Chat Automation» → бот Ketner.';
}

const PENDING_REPLIES =
  'Режим — «Черновик»: на сообщение клиента агент подготовит ответ и пришлёт его сюда с кнопками «Отправить» и «Исправить». Без вашего решения клиенту ничего не уйдёт. Первый ответ агента в чате подписан «— ИИ-помощник …». Написали клиенту сами — агент молчит в этом чате 30 минут.';

function connectedText(agent: BusinessAgent, row: BusinessConnection, fresh: boolean): string {
  return [
    fresh
      ? '🤝 <b>Бот Ketner подключён к вашему Telegram.</b>'
      : '🤝 <b>Telegram привязан — бот Ketner готов к работе в ваших чатах.</b>',
    '',
    `Отвечать будет агент «${escapeHtml(agentName(agent.name))}».`,
    PENDING_REPLIES,
    '',
    rightsLine(row),
  ].join('\n');
}

function chosenText(agent: BusinessAgent, row: BusinessConnection): string {
  return [
    `✅ В ваших чатах будет отвечать агент «${escapeHtml(agentName(agent.name))}».`,
    PENDING_REPLIES,
    '',
    rightsLine(row),
  ].join('\n');
}

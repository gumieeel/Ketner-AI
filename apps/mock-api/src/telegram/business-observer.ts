/**
 * Telegram Business, шаг 1a (docs/PRODUCT_V2.md, 1.9): бот Ketner только наблюдает.
 *
 * Владелец подключает бота Ketner к своему Telegram («Settings → Chat Automation»). Telegram
 * присылает обновления `business_connection`, `business_message`, `edited_business_message`,
 * `deleted_business_messages`. На этом шаге бот:
 *
 * - клиентам **ничего не отвечает** и ничего не отмечает прочитанным;
 * - **текст сообщений не сохраняет и не пишет в журнал** — только вид обновления и флаги
 *   (кто написал: клиент, сам владелец или неизвестно; есть ли текст или вложение; прислал ли
 *   сообщение другой бот от имени владельца);
 * - пишет владельцу в его чат с ботом, когда бота подключили, отключили или изменили права;
 * - по команде `/business` показывает владельцу счётчики — для проверки 1b: приходят ли боту
 *   сообщения, которые владелец пишет сам.
 *
 * Всё — за выключателем `TELEGRAM_BUSINESS_ENABLED` (по умолчанию выключен): без него бот не
 * подписывается на эти обновления, а пришедшие всё равно пропускает. Счётчики — в памяти процесса,
 * после перезапуска считаются с нуля (наблюдатель — на время проверки, база не нужна).
 */

import { createHash } from 'node:crypto';
import type { OwnerMessage } from './business-connections.js';

/** Для HTML Telegram: в текстах наблюдателя из чужих данных — только имя бота. */
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Обновления Telegram Business, на которые бот подписывается при включённом выключателе. */
export const BUSINESS_UPDATE_TYPES = [
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
] as const;

/** Обновления бота Ketner без Telegram Business (как до шага 1a). */
export const BASE_UPDATE_TYPES = ['message', 'callback_query', 'pre_checkout_query'] as const;

/** `TELEGRAM_BUSINESS_ENABLED` = `on` / `true` / `1` (без учёта регистра и пробелов). Иначе — выключен. */
export function parseTelegramBusinessEnabled(value: string | undefined): boolean {
  return ['on', 'true', '1'].includes((value ?? '').trim().toLowerCase());
}

let enabledOverride: boolean | null = null;

/** Только для тестов: включить или выключить; `null` — по окружению. */
export function setTelegramBusinessEnabledForTests(value: boolean | null): void {
  enabledOverride = value;
}

export function telegramBusinessEnabled(): boolean {
  return enabledOverride ?? parseTelegramBusinessEnabled(process.env.TELEGRAM_BUSINESS_ENABLED);
}

let autoOverride: boolean | null = null;

/** Только для тестов: режим «Сам» включён / выключен; `null` — по окружению. */
export function setTelegramBusinessAutoForTests(value: boolean | null): void {
  autoOverride = value;
}

/**
 * Выключатель режима «Сам» в личных чатах (шаг 1d): `TELEGRAM_BUSINESS_AUTO` = `on`. Выключен —
 * подключения в режиме «Сам» отвечают черновиками, включить «Сам» нельзя. По умолчанию выключен:
 * включает владелец после проверки 1b (видит ли бот сообщения владельца) и 1d.
 */
export function telegramBusinessAutoEnabled(): boolean {
  return autoOverride ?? parseTelegramBusinessEnabled(process.env.TELEGRAM_BUSINESS_AUTO);
}

let followupsOverride: boolean | null = null;

/** Только для тестов: напоминания включены / выключены; `null` — по окружению. */
export function setTelegramBusinessFollowupsForTests(value: boolean | null): void {
  followupsOverride = value;
}

/**
 * Выключатель напоминаний замолчавшему клиенту (шаг 1e-2): `TELEGRAM_BUSINESS_FOLLOWUPS` = `on`.
 * Выключен — цепочки не создаются, обход не идёт. По умолчанию выключен.
 */
export function telegramBusinessFollowupsEnabled(): boolean {
  return followupsOverride ?? parseTelegramBusinessEnabled(process.env.TELEGRAM_BUSINESS_FOLLOWUPS);
}

/** `allowed_updates` для setWebhook и getUpdates. */
export function botAllowedUpdates(businessEnabled: boolean): string[] {
  return businessEnabled
    ? [...BASE_UPDATE_TYPES, ...BUSINESS_UPDATE_TYPES]
    : [...BASE_UPDATE_TYPES];
}

export interface TelegramBusinessUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

/** BusinessConnection (Bot API): права — в `rights`; `can_reply` — прежнее поле до Bot API 9.0. */
export interface TelegramBusinessConnection {
  id: string;
  user: TelegramBusinessUser;
  user_chat_id: number;
  date: number;
  rights?: {
    can_reply?: boolean;
    can_read_messages?: boolean;
    [right: string]: boolean | undefined;
  };
  can_reply?: boolean;
  is_enabled: boolean;
}

/** Сообщение в чате владельца. Текст здесь есть, но наблюдатель смотрит только, есть ли он. */
export interface TelegramBusinessMessage {
  message_id: number;
  business_connection_id?: string;
  from?: TelegramBusinessUser;
  chat: { id: number | string; type: string };
  date: number;
  text?: string;
  caption?: string;
  photo?: unknown;
  document?: unknown;
  voice?: unknown;
  video?: unknown;
  sticker?: unknown;
  sender_business_bot?: TelegramBusinessUser;
  is_from_offline?: boolean;
}

export interface TelegramBusinessMessagesDeleted {
  business_connection_id: string;
  chat: { id: number | string; type: string };
  message_ids: number[];
}

export interface TelegramBusinessUpdate {
  update_id: number;
  business_connection?: TelegramBusinessConnection;
  business_message?: TelegramBusinessMessage;
  edited_business_message?: TelegramBusinessMessage;
  deleted_business_messages?: TelegramBusinessMessagesDeleted;
}

export function isBusinessUpdate(update: TelegramBusinessUpdate): boolean {
  return Boolean(
    update.business_connection ||
    update.business_message ||
    update.edited_business_message ||
    update.deleted_business_messages,
  );
}

type Sender = 'customer' | 'owner' | 'unknown';

interface ConnectionStats {
  /** Telegram-аккаунт владельца; null — подключение ещё не узнали (getBusinessConnection не ответил). */
  ownerId: number | null;
  /** Личный чат владельца с ботом: сюда — уведомления и ответ на /business. */
  ownerChatId: number | null;
  enabled: boolean;
  canReply: boolean;
  canRead: boolean;
  since: number;
  customer: number;
  owner: number;
  unknown: number;
  viaOtherBot: number;
  offline: number;
  edited: number;
  deleted: number;
  nonPrivate: number;
}

export interface BusinessObserverDeps {
  /** Сообщение владельцу в его чат с ботом (HTML), с кнопками или без. */
  send: (chatId: number, html: string, keyboard?: OwnerMessage['keyboard']) => Promise<unknown>;
  /**
   * Шаг 1c-1: подключение сохраняется в базе и получает агента (telegram/business-connections.ts).
   * Вернул сообщение — оно уходит владельцу вместо сообщения наблюдателя; `null` — базы нет.
   */
  connections?: () => {
    onConnection(connection: TelegramBusinessConnection): Promise<OwnerMessage | null>;
  } | null;
  /** Шаг 1c-2a: новое сообщение в чате владельца → черновик ответа (telegram/business-replies.ts). */
  messages?: () => {
    onMessage(updateId: number, message: TelegramBusinessMessage): Promise<unknown>;
  } | null;
  /** getBusinessConnection: подключение по id, если о нём ещё не приходило обновление. */
  getConnection: (connectionId: string) => Promise<TelegramBusinessConnection | null>;
  /** Есть ли аккаунт Ketner с этим Telegram (личный чат с ботом: chat_id = id пользователя). */
  hasKetnerAccount: (telegramUserId: number) => boolean;
  botUsername: () => string;
  enabled?: () => boolean;
  log?: (line: string) => void;
  now?: () => number;
}

/** Недавние update_id: Telegram повторяет обновление, если вебхук не ответил 200. */
const SEEN_UPDATES_LIMIT = 500;

export type ObserveResult = { handled: boolean; action?: string };

export class TelegramBusinessObserver {
  private readonly stats = new Map<string, ConnectionStats>();
  private readonly seen = new Set<number>();
  private readonly enabled: () => boolean;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly deps: BusinessObserverDeps) {
    this.enabled = deps.enabled ?? telegramBusinessEnabled;
    this.log = deps.log ?? ((line) => console.log(line));
    this.now = deps.now ?? Date.now;
  }

  async observe(update: TelegramBusinessUpdate): Promise<ObserveResult> {
    if (!this.enabled()) return { handled: true, action: 'business_ignored_off' };
    if (this.seen.has(update.update_id)) return { handled: true, action: 'business_duplicate' };
    this.remember(update.update_id);

    if (update.business_connection) return this.onConnection(update.business_connection);
    if (update.business_message) {
      const result = await this.onMessage(update.business_message, 'new');
      await this.deps.messages?.()?.onMessage(update.update_id, update.business_message);
      return result;
    }
    if (update.edited_business_message) {
      return this.onMessage(update.edited_business_message, 'edited');
    }
    if (update.deleted_business_messages) return this.onDeleted(update.deleted_business_messages);
    return { handled: false };
  }

  /** Ответ на /business в личном чате владельца с ботом; null — выключатель выключен. */
  report(chatId: number | string): string | null {
    if (!this.enabled()) return null;
    const entry = [...this.stats.values()].find(
      (stats) => stats.ownerChatId !== null && String(stats.ownerChatId) === String(chatId),
    );
    if (!entry || !entry.enabled) {
      return [
        '<b>Бот Ketner не подключён к вашему Telegram.</b>',
        '',
        `Подключить: Telegram → «Settings» → «Chat Automation» → выберите @${escapeHtml(this.deps.botUsername())}.`,
        'После подключения выберите агента: его ответы клиентам будут приходить сюда черновиками.',
      ].join('\n');
    }
    const since = new Date(entry.since).toISOString().slice(0, 16).replace('T', ' ');
    return [
      '<b>Что видит бот Ketner в ваших чатах</b>',
      `С ${since} UTC (после перезапуска сервера счёт начинается заново).`,
      '',
      `• Сообщений клиентов: ${entry.customer}`,
      `• Ваших собственных сообщений: ${entry.owner}`,
      ...(entry.unknown > 0 ? [`• Отправитель неизвестен: ${entry.unknown}`] : []),
      `• Отправлено другим ботом от вашего имени: ${entry.viaOtherBot}`,
      `• Изменённых сообщений: ${entry.edited}, удалённых: ${entry.deleted}`,
      ...(entry.offline > 0 ? [`• Автоответов Telegram (вы не в сети): ${entry.offline}`] : []),
      ...(entry.nonPrivate > 0 ? [`• Не из личных чатов: ${entry.nonPrivate}`] : []),
      '',
      `Права: отвечать в чатах — ${entry.canReply ? 'да' : 'нет'}, отмечать прочитанным — ${entry.canRead ? 'да' : 'нет'}.`,
      'Ответы агента приходят сюда черновиками: без вашего «Отправить» клиенту ничего не уходит.',
    ].join('\n');
  }

  private remember(updateId: number): void {
    this.seen.add(updateId);
    if (this.seen.size > SEEN_UPDATES_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private async onConnection(connection: TelegramBusinessConnection): Promise<ObserveResult> {
    const previous = this.stats.get(connection.id);
    const stats = this.statsFrom(connection, previous);
    this.stats.set(connection.id, stats);
    const linked = this.deps.hasKetnerAccount(connection.user.id);
    this.log(
      `[telegram-business] connection ${shortId(connection.id)} enabled=${connection.is_enabled} ` +
        `can_reply=${stats.canReply} can_read=${stats.canRead} ketner_account=${linked}`,
    );
    const saved = await this.saveConnection(connection);
    if (saved) await this.deps.send(connection.user_chat_id, saved.html, saved.keyboard);
    else await this.deps.send(connection.user_chat_id, connectionText(stats, linked));
    return {
      handled: true,
      action: connection.is_enabled ? 'business_connected' : 'business_disconnected',
    };
  }

  /** Подключение в базе (1c-1); сбой — сообщение наблюдателя, в журнал — без данных. */
  private async saveConnection(
    connection: TelegramBusinessConnection,
  ): Promise<OwnerMessage | null> {
    const service = this.deps.connections?.();
    if (!service) return null;
    try {
      return await service.onConnection(connection);
    } catch (error) {
      this.log(
        `[telegram-business] connection ${shortId(connection.id)} not saved: ${
          (error as { code?: unknown } | null)?.code ?? 'error'
        }`,
      );
      return null;
    }
  }

  private statsFrom(
    connection: TelegramBusinessConnection,
    previous: ConnectionStats | undefined,
  ): ConnectionStats {
    const canReply = connection.rights?.can_reply ?? connection.can_reply ?? false;
    const canRead = connection.rights?.can_read_messages ?? false;
    // Отключили и подключили снова — счёт заново.
    const keep = previous && previous.enabled && connection.is_enabled;
    return {
      ...(keep ? previous : emptyStats(this.now())),
      ownerId: connection.user.id,
      ownerChatId: connection.user_chat_id,
      enabled: connection.is_enabled,
      canReply,
      canRead,
    };
  }

  private async connectionStats(connectionId: string): Promise<ConnectionStats> {
    const known = this.stats.get(connectionId);
    if (known && known.ownerId !== null) return known;
    const connection = await this.deps.getConnection(connectionId).catch(() => null);
    const stats = connection
      ? this.statsFrom(connection, known)
      : (known ?? { ...emptyStats(this.now()), enabled: true });
    this.stats.set(connectionId, stats);
    return stats;
  }

  private async onMessage(
    message: TelegramBusinessMessage,
    kind: 'new' | 'edited',
  ): Promise<ObserveResult> {
    const connectionId = message.business_connection_id;
    if (!connectionId) return { handled: true, action: 'business_message_without_connection' };
    const stats = await this.connectionStats(connectionId);
    const sender: Sender =
      stats.ownerId === null || !message.from
        ? 'unknown'
        : message.from.id === stats.ownerId
          ? 'owner'
          : 'customer';
    const isPrivate = message.chat.type === 'private';
    const viaBot = Boolean(message.sender_business_bot);
    if (kind === 'edited') {
      stats.edited += 1;
    } else {
      stats[sender] += 1;
      if (viaBot) stats.viaOtherBot += 1;
      if (message.is_from_offline) stats.offline += 1;
      if (!isPrivate) stats.nonPrivate += 1;
    }
    this.log(
      `[telegram-business] ${kind === 'new' ? 'message' : 'edited'} ${shortId(connectionId)} ` +
        `sender=${sender} chat=${isPrivate ? 'private' : 'other'} ` +
        `text=${Boolean(message.text || message.caption)} media=${hasMedia(message)} ` +
        `via_bot=${viaBot} offline=${Boolean(message.is_from_offline)}`,
    );
    return { handled: true, action: `business_${kind === 'new' ? 'message' : 'edited'}_${sender}` };
  }

  private async onDeleted(deleted: TelegramBusinessMessagesDeleted): Promise<ObserveResult> {
    const stats = await this.connectionStats(deleted.business_connection_id);
    stats.deleted += deleted.message_ids.length;
    this.log(
      `[telegram-business] deleted ${shortId(deleted.business_connection_id)} count=${deleted.message_ids.length}`,
    );
    return { handled: true, action: 'business_deleted' };
  }
}

function emptyStats(now: number): ConnectionStats {
  return {
    ownerId: null,
    ownerChatId: null,
    enabled: false,
    canReply: false,
    canRead: false,
    since: now,
    customer: 0,
    owner: 0,
    unknown: 0,
    viaOtherBot: 0,
    offline: 0,
    edited: 0,
    deleted: 0,
    nonPrivate: 0,
  };
}

/** Первые 8 знаков sha256 id подключения: различать подключения в журнале, не раскрывая id. */
function shortId(connectionId: string): string {
  return `conn:${createHash('sha256').update(connectionId).digest('hex').slice(0, 8)}`;
}

function hasMedia(message: TelegramBusinessMessage): boolean {
  return Boolean(
    message.photo || message.document || message.voice || message.video || message.sticker,
  );
}

function connectionText(stats: ConnectionStats, linked: boolean): string {
  if (!stats.enabled) {
    return 'Бот Ketner отключён от вашего Telegram. Подключить снова: «Settings» → «Chat Automation».';
  }
  return [
    '🤝 <b>Бот Ketner подключён к вашему Telegram.</b>',
    '',
    'Пока он только наблюдает: клиентам не отвечает, ничего не отмечает прочитанным и текст сообщений не сохраняет.',
    `Права: отвечать в чатах — ${stats.canReply ? 'да' : 'нет'}, отмечать прочитанным — ${stats.canRead ? 'да' : 'нет'}.`,
    ...(linked
      ? []
      : [
          '',
          'Аккаунт Ketner с этим Telegram не найден: войдите на ketner.org через Telegram или привяжите Telegram в настройках.',
        ]),
    '',
    'Команда /business покажет, что бот видит в ваших чатах.',
  ].join('\n');
}

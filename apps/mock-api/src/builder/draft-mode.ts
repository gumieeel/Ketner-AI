/**
 * Режим «Черновик» (docs/DRAFT_MODE.md): ответ агента уходит клиенту только после владельца.
 * Здесь — настройки, id, сроки и тексты; переходы состояния — в BotService и хранилище (таблица
 * `bot_reply_drafts`, миграция 0024).
 *
 * Все тексты для бота Ketner (`parse_mode: 'HTML'`), где есть вопрос клиента, черновик или имя
 * агента, экранируются `escapeHtml`: клиент не может вставить владельцу ссылку, а одиночный `<` не
 * ломает сообщение. Клиенту тексты уходят простым текстом (Telegram-канал — без `parse_mode`).
 */

import { randomBytes } from 'node:crypto';
import type { Language } from '../types.js';
import { escapeHtml } from './lead-notify.js';
import type { BotReplyDraft, BotSettings, DraftModeSettings } from './types.js';

export const DRAFT_DEFAULT_MINUTES = 15;
export const DRAFT_MIN_MINUTES = 5;
export const DRAFT_MAX_MINUTES = 120;
/** Исправленный ответ владельца — до 1000 символов (как ответ «Ответить самому»). */
export const DRAFT_EDIT_CHARS = 1000;
/** Вопрос клиента в сообщении владельцу. */
export const DRAFT_QUESTION_CHARS = 300;
/** Telegram: сообщение не длиннее 4096 символов (после разбора HTML). */
const TELEGRAM_TEXT_LIMIT = 4096;
/** Telegram-клиенту «Ответ проверяет сотрудник» — не чаще раза в час на разговор. */
export const DRAFT_HOLD_REPEAT_MS = 60 * 60_000;
/** Письмо владельцу без Telegram — не чаще раза в 15 минут на агента. */
export const DRAFT_EMAIL_MS = 15 * 60_000;
/** Счётчики «пора выключать» — за 7 дней. */
export const DRAFT_STATS_DAYS = 7;

const BASE32HEX = '0123456789abcdefghijklmnopqrstuv';

/** `dr` + 24 символа base32hex: `dr:s:<id>` в `callback_data` — 31 байт из 64. */
export function newDraftId(): string {
  const bytes = randomBytes(15);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `dr${out}`;
}

export const DRAFT_ID = /^dr[0-9a-v]{24}$/;

/** Включённый «Черновик» агента (нет поля или выключен — `null`). */
export function draftModeOf(bot: BotSettings | null | undefined): DraftModeSettings | null {
  const mode = bot?.draftMode;
  if (!mode?.enabled) return null;
  return { enabled: true, minutes: clampMinutes(mode.minutes) };
}

export function clampMinutes(minutes: number | undefined): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return DRAFT_DEFAULT_MINUTES;
  return Math.min(DRAFT_MAX_MINUTES, Math.max(DRAFT_MIN_MINUTES, Math.round(minutes)));
}

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

/** Тексты клиенту — на языке агента, простым текстом. */
export const draftCustomerText = {
  /** Сайт: строка состояния, пока ждёт черновик. */
  awaiting: (language: Language) =>
    text(
      language,
      'Ответ проверяет сотрудник — обычно это несколько минут.',
      'A team member is checking the reply — this usually takes a few minutes.',
    ),
  /** Telegram и WhatsApp: один раз в час на разговор. */
  holding: (language: Language) =>
    text(
      language,
      'Ответ проверяет сотрудник, пришлём сюда.',
      'A team member is checking the reply. We will send it here.',
    ),
  /** Скидку больше предела агент сам не обещает; в личном чате пишет сам владелец. */
  discount: (language: Language, personal: boolean) =>
    personal
      ? text(
          language,
          'Про скидку уточним и ответим здесь.',
          'We will check about the discount and reply here.',
        )
      : text(
          language,
          'Про скидку уточню у руководителя, ответ пришлём сюда.',
          'I will check the discount with the manager. We will send the answer here.',
        ),
  /** Срок вышел или «Черновик» выключен, пока клиент ждал: предложение оставить контакт. */
  expired: (language: Language) =>
    text(
      language,
      'Сотрудник не успел проверить ответ. Оставьте контакт — вам ответят.',
      'A team member could not check the reply in time. Leave your contact and you will get a reply.',
    ),
};

function cut(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/**
 * Сообщение владельцу в боте Ketner (parse_mode HTML). Всё введённое клиентом и ответ модели
 * экранированы; обрезка — до экранирования. Черновик целиком, если влезает в 4096 символов.
 */
export function draftOwnerText(input: {
  botName: string;
  question: string;
  content: string;
  minutes: number;
  /** Почему ответ ждёт, хотя «Черновик» выключен (простой текст). */
  reason?: string | undefined;
  outcome?: string;
}): string {
  const head = `📝 <b>Черновик ответа — «${escapeHtml(input.botName)}»</b>`;
  const question = `Клиент: «${escapeHtml(cut(input.question, DRAFT_QUESTION_CHARS))}»`;
  const hint = input.outcome
    ? `<b>${escapeHtml(input.outcome)}</b>`
    : `Без решения за ${input.minutes} мин клиенту предложат оставить контакт.`;
  const label = [...(input.reason ? [escapeHtml(input.reason)] : []), 'Черновик ответа:'].join(
    '\n\n',
  );
  // Лимит Telegram считается по тексту после разбора HTML: сущность — один символ.
  const fixed = [head, question, label, hint]
    .map((line) => line.replace(/<[^>]+>/g, '').replace(/&#\d+;/g, '_'))
    .join('\n\n').length;
  const room = TELEGRAM_TEXT_LIMIT - fixed - 40;
  const draft =
    input.content.length > room
      ? `${escapeHtml(input.content.slice(0, room))}… (полностью — в кабинете)`
      : escapeHtml(input.content);
  return [head, question, `${label}\n${draft}`, hint].join('\n\n');
}

/** Итог решения — дописывается в сообщение владельцу вместо подсказки о сроке. */
export function draftOutcome(status: BotReplyDraft['status'], reason?: 'takeover' | 'off'): string {
  switch (status) {
    case 'sent':
      return '✅ Отправлено';
    case 'edited':
      return '✏️ Отправлено с исправлением';
    case 'expired':
      return '⌛ Срок вышел: клиенту предложили оставить контакт';
    case 'superseded':
      return 'Заменён новым черновиком';
    case 'cancelled':
      return reason === 'takeover'
        ? 'Отменён: вы ведёте разговор сами'
        : 'Отменён: «Черновик» выключен, клиенту предложили оставить контакт';
    default:
      return '';
  }
}

/** Ответ на опоздавшее или чужое нажатие (раздел 5). */
export function draftRefusal(reason: 'not_found' | 'expired' | 'decided', draft?: BotReplyDraft) {
  if (reason === 'not_found') return 'Черновик не найден.';
  if (reason === 'expired') {
    return 'Срок вышел: клиенту уже предложили оставить контакт. Ответить можно в «Диалогах» → «Ответить самому».';
  }
  if (draft?.status === 'superseded') return 'Заменён новым черновиком.';
  if (draft?.status === 'cancelled') return 'Черновик отменён.';
  if (draft?.status === 'expired') {
    return 'Срок вышел: клиенту уже предложили оставить контакт. Ответить можно в «Диалогах» → «Ответить самому».';
  }
  return 'Уже отправлено.';
}

/** Письмо владельцу без Telegram (простой текст: письмо экранирует сам отправитель). */
export function draftEmailText(
  botName: string,
  link: string,
  reason = 'Включён «Черновик»: без вас клиенту ничего не уйдёт.',
): { subject: string; text: string } {
  return {
    subject: `Ответ агента «${botName}» ждёт проверки`,
    text: [
      `Агент «${botName}» подготовил ответ клиенту. ${reason}`,
      'Отправьте или исправьте ответ в «Диалогах» кабинета:',
      link,
      'Подключите Telegram в настройках — черновики будут приходить туда с кнопками.',
    ].join('\n'),
  };
}

let sweepTimer: NodeJS.Timeout | null = null;
let sweeping = false;

/**
 * Обход сроков черновиков раз в минуту (docs/DRAFT_MODE.md, раздел 8; тесты вызывают
 * `expireDrafts()` сами). Один на процесс; следующий круг не начинается, пока идёт прежний.
 */
export function startDraftSweep(expire: () => Promise<number> | null, intervalMs = 60_000): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    if (sweeping) return;
    const run = expire();
    if (!run) return;
    sweeping = true;
    run
      .catch((error: unknown) => {
        console.error(
          '[draft] обход сроков черновиков не выполнен:',
          error instanceof Error ? error.name : 'ошибка',
        );
      })
      .finally(() => {
        sweeping = false;
      });
  }, intervalMs);
  sweepTimer.unref();
}

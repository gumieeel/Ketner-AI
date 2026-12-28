/**
 * Уведомления владельцу агента-работника (письмо и Telegram, google/delivery-runtime.ts) и сообщения
 * клиенту об итоге решения владельца (docs/AGENT_WORKER_V1.md, 6.1 и 6.2).
 */

import type { Language } from '../../types.js';
import type { WorkerNotice } from './runtime.js';
import { escapeHtml } from '../lead-notify.js';
import { formatSlot } from './slots.js';
import type { Booking, Decided, PendingChange } from './store.js';
import { daysBetween, wallTime } from './time.js';

export function workerNoticeText(
  notice: WorkerNotice,
  link: string,
): { subject: string; text: string } {
  switch (notice) {
    case 'daily_cap':
      return {
        subject: 'Сегодня уже предел автоматических записей',
        text: [
          'Агент сегодня уже записал столько клиентов, сколько вы разрешили подтверждать без вас. Это защита от фальшивых записей.',
          'Следующие записи сегодня ждут вашего подтверждения: кнопки придут в Telegram, а в кабинете — в «Записях». Завтра агент снова записывает сам.',
          `Записи агента: ${link}`,
        ].join('\n'),
      };
    case 'daily_cap_outside':
      return {
        subject: 'Сегодня уже предел автоматических записей',
        text: [
          'Агент сегодня уже записал в Altegio столько клиентов, сколько ему можно за день. Это защита от фальшивых записей.',
          'Остальным клиентам сегодня он предлагает оставить контакт: запишите их сами. Завтра агент снова записывает сам.',
          `Записи агента: ${link}`,
        ].join('\n'),
      };
    case 'booking_key_rejected':
      return {
        subject: 'Altegio не принимает ключ: агент не записывает клиентов',
        text: [
          'Altegio больше не принимает ключ формы записи: его перевыпустили или удалили.',
          'Пока это так, агент не видит свободное время и предлагает клиентам оставить контакт.',
          `Вставьте новый ключ в кабинете агента, раздел «Записи клиентов»: ${link}`,
        ].join('\n'),
      };
    case 'calendar_missing':
      return {
        subject: 'Календарь «Записи Ketner» удалён',
        text: [
          'Календарь «Записи Ketner», в который агент ставил записи клиентов, удалён или недоступен.',
          'Клиенты по-прежнему записываются: записи сохраняются в Ketner. В Google Календарь они попадут после исправления.',
          `Выключите и снова включите запись клиентов в кабинете агента — Ketner создаст календарь заново: ${link}`,
        ].join('\n'),
      };
    case 'reconnect_required':
      return {
        subject: 'Записи не попадают в Google Календарь',
        text: [
          'Ketner не может ставить записи клиентов в Google Календарь: доступ к Google отозван или устарел.',
          'Клиенты по-прежнему записываются: записи сохраняются в Ketner.',
          `Подключите Google снова в кабинете агента: ${link}`,
        ].join('\n'),
      };
    case 'catalog_unavailable':
      return {
        subject: 'Агент не видит таблицу цен',
        text: [
          'Агент не может прочитать таблицу цен и наличия: доступ к Google Таблице отозван, файл или лист удалён.',
          'Пока это так, на вопросы о ценах агент отвечает, что цены сейчас недоступны, и предлагает оставить контакт.',
          `Выберите таблицу снова в настройках записи агента (раздел «Цены и наличие»): ${link}`,
        ].join('\n'),
      };
  }
}

/** Что ждёт решения: данные для уведомления владельцу (без контакта клиента). */
export interface DecisionRequest {
  bookingId: string;
  solutionId: string;
  change: PendingChange;
  serviceName: string;
  customerName: string;
  channel: Booking['channel'];
  startsAt: string;
  /** Перенос: прежнее время. */
  previousStartsAt: string | null;
  decisionUntil: string;
  timeZone: string;
  /** Запись уходила в систему бизнеса, ответа нет: владелец смотрит, есть ли она там. */
  external?: boolean;
}

/**
 * Текст из данных клиента и владельца — без `<`, `>` и `&`: сообщение Telegram размечено HTML, а
 * имя пишет клиент.
 */
const plain = (value: string) => value.replace(/[<>&]/g, ' ').replace(/\s+/g, ' ').trim();

const CHANNEL_NAMES: Record<Booking['channel'], string> = {
  web: 'чат на сайте',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  telegram_business: 'личный Telegram',
};

/** Уведомление владельцу о решении (6.1, пункт 2): письмо со ссылкой и Telegram с кнопками. */
export function decisionRequestText(
  request: DecisionRequest,
  link: string,
): { subject: string; text: string } {
  const when = (iso: string) => formatSlot(Date.parse(iso), request.timeZone, 'ru');
  const service = plain(request.serviceName);
  const until = when(request.decisionUntil);
  const who = `Клиент: ${plain(request.customerName)} (${CHANNEL_NAMES[request.channel]}).`;
  if (request.external && request.change === 'create') {
    return {
      subject: 'Проверьте запись в Altegio',
      text: [
        `Агент записывал клиента: ${service}, ${when(request.startsAt)}.`,
        who,
        'Altegio не ответил, и запись могла не создаться. Откройте журнал Altegio: запись там есть — подтвердите, нет — отклоните. Клиент сразу получит ответ.',
        `Записи агента: ${link}`,
      ].join('\n'),
    };
  }
  switch (request.change) {
    case 'create':
      return {
        subject: 'Запись ждёт вашего подтверждения',
        text: [
          `Новая запись: ${service}, ${when(request.startsAt)}.`,
          who,
          `Подтвердите или отклоните до ${until}. Не решите — время освободится, клиенту придёт сообщение.`,
          `Записи агента: ${link}`,
        ].join('\n'),
      };
    case 'reschedule':
      return {
        subject: 'Клиент просит перенести запись',
        text: [
          `Перенос: ${service}, ${request.previousStartsAt ? when(request.previousStartsAt) : '—'} → ${when(request.startsAt)}.`,
          who,
          `Подтвердите или отклоните до ${until}. Не решите — запись останется в прежнее время.`,
          `Записи агента: ${link}`,
        ].join('\n'),
      };
    case 'cancel':
      return {
        subject: 'Клиент просит отменить запись',
        text: [
          `Отмена: ${service}, ${when(request.startsAt)}.`,
          who,
          `Подтвердите или отклоните до ${until}. Не решите — запись останется.`,
          `Записи агента: ${link}`,
        ].join('\n'),
      };
  }
}

/**
 * Сообщение клиенту об итоге (6.1, пункт 4; 6.2). `free` — ближайшее свободное время после отказа в
 * новой записи (пусто — предложить написать).
 */
export function customerOutcomeText(
  decided: Decided,
  timeZone: string,
  language: Language,
  free: number[] = [],
): string {
  const en = language === 'en';
  const when = (iso: string) => formatSlot(Date.parse(iso), timeZone, en ? 'en' : 'ru');
  const { booking, previous, change, outcome } = decided;
  const service = booking.serviceName;
  if (change === 'create') {
    if (outcome === 'confirmed') {
      return en
        ? `Your booking is confirmed: ${service}, ${when(booking.startsAt)}.`
        : `Запись подтверждена: ${service}, ${when(booking.startsAt)}.`;
    }
    const times = free.map((ms) => formatSlot(ms, timeZone, en ? 'en' : 'ru')).join('; ');
    if (en) {
      return times
        ? `Unfortunately, this time (${when(booking.startsAt)}) was not confirmed. Free: ${times}. Write which one suits you.`
        : `Unfortunately, this time (${when(booking.startsAt)}) was not confirmed. Write, and we will find another time.`;
    }
    return times
      ? `К сожалению, это время (${when(booking.startsAt)}) не подтвердили. Свободно: ${times}. Напишите, какое подходит.`
      : `К сожалению, это время (${when(booking.startsAt)}) не подтвердили. Напишите — подберём другое.`;
  }
  if (change === 'reschedule') {
    if (outcome === 'confirmed') {
      return en
        ? `The reschedule is confirmed: ${service}, now ${when(booking.startsAt)}.`
        : `Перенос подтверждён: ${service}, теперь ${when(booking.startsAt)}.`;
    }
    if (decided.previousGone || !previous) {
      return en
        ? `The reschedule was not applied: the booking is no longer active. Write if you want to book again.`
        : `Перенос не применён: прежней записи больше нет. Напишите, если хотите записаться снова.`;
    }
    const stays = when(previous.startsAt);
    if (outcome === 'expired') {
      return en
        ? `The administrator did not confirm the reschedule in time — your booking stays: ${stays}. If your plans have changed, write.`
        : `Администратор не успел подтвердить перенос — запись остаётся: ${stays}. Если планы изменились, напишите.`;
    }
    return en
      ? `The administrator did not confirm the reschedule — your booking stays: ${stays}. If your plans have changed, write.`
      : `Администратор не подтвердил перенос — запись остаётся: ${stays}. Если планы изменились, напишите.`;
  }
  if (outcome === 'confirmed') {
    return en
      ? `Your booking is cancelled: ${service}, ${when(booking.startsAt)}.`
      : `Запись отменена: ${service}, ${when(booking.startsAt)}.`;
  }
  if (outcome === 'expired') {
    return en
      ? `The administrator did not confirm the cancellation in time — your booking stays: ${when(booking.startsAt)}. If your plans have changed, write.`
      : `Администратор не успел подтвердить отмену — запись остаётся: ${when(booking.startsAt)}. Если планы изменились, напишите.`;
  }
  return en
    ? `The administrator did not confirm the cancellation — your booking stays: ${when(booking.startsAt)}. If you have questions, write.`
    : `Администратор не подтвердил отмену — запись остаётся: ${when(booking.startsAt)}. Если есть вопросы, напишите.`;
}

/** Почему сообщение клиенту из личного чата отправляет сам владелец. */
export type OwnerSendsReason = 'needs_owner' | 'outside_window' | 'no_rights' | 'error' | 'off';

export interface OwnerSendsRequest {
  solutionId: string;
  conversationId: string;
  /** Чат клиента в Telegram: ссылка `tg://user?id=`. */
  chatId: number;
  customerName: string;
  /** Готовый текст клиенту. */
  text: string;
  reason: OwnerSendsReason;
}

const OWNER_SENDS_WHY: Record<OwnerSendsReason, string> = {
  needs_owner: 'Без вас агент сейчас не пишет в этот чат.',
  outside_window:
    'Агент отправить не может: клиент не писал больше суток, такое правило у Telegram.',
  no_rights: 'Агент отправить не может: у бота нет права отвечать в ваших чатах.',
  off: 'Агент отправить не может: он выключен в вашем личном Telegram.',
  error: 'Telegram не подтвердил отправку. Проверьте чат: если сообщения там нет, отправьте сами.',
};

/**
 * Готовый текст клиенту — владельцу в бот Ketner (docs/PRODUCT_V2.md, 1.5). Имя и текст
 * экранированы: имя пишет клиент.
 */
export function ownerSendsText(request: OwnerSendsRequest): string {
  const name = request.customerName.slice(0, 100);
  return [
    `📅 <b>Напишите клиенту о записи</b>`,
    `Клиент: <a href="tg://user?id=${request.chatId}">${escapeHtml(name)}</a>`,
    `<code>${escapeHtml(request.text)}</code>`,
    `${OWNER_SENDS_WHY[request.reason]} Нажмите на текст, чтобы скопировать, и вставьте в чат.`,
  ].join('\n\n');
}

/** Чем кончились перенос или отмена, на которые система бизнеса сразу не ответила. */
export function settledVisitText(
  kind: 'booked' | 'moved' | 'cancelled' | 'unchanged',
  booking: Booking,
  timeZone: string,
  language: Language,
): string {
  const en = language === 'en';
  const visit = `${booking.serviceName}, ${formatSlot(Date.parse(booking.startsAt), timeZone, en ? 'en' : 'ru')}`;
  switch (kind) {
    case 'booked':
      return en ? `You are booked: ${visit}.` : `Вы записаны: ${visit}.`;
    case 'moved':
      return en ? `Your booking is now: ${visit}.` : `Запись перенесена: ${visit}.`;
    case 'cancelled':
      return en ? `Your booking is cancelled: ${visit}.` : `Запись отменена: ${visit}.`;
    case 'unchanged':
      return en
        ? `Your booking stays as it was: ${visit}. To reschedule or cancel, write here.`
        : `Запись осталась прежней: ${visit}. Если нужно перенести или отменить её, напишите.`;
  }
}

/** Отмена владельцем из кабинета: сообщение клиенту. */
export function ownerCancelText(booking: Booking, timeZone: string, language: Language): string {
  const when = formatSlot(Date.parse(booking.startsAt), timeZone, language === 'en' ? 'en' : 'ru');
  return language === 'en'
    ? `The administrator cancelled your booking: ${booking.serviceName}, ${when}. Write, and we will find another time.`
    : `Администратор отменил запись: ${booking.serviceName}, ${when}. Напишите — подберём другое время.`;
}

/**
 * Напоминание клиенту накануне (раздел 8): шаблон, без модели. «Завтра» / «сегодня» — по дням
 * бизнеса (обход мог отправить позже срока); иначе — только дата.
 */
export function reminderText(
  booking: Booking,
  timeZone: string,
  language: Language,
  now: number,
): string {
  const en = language === 'en';
  const start = Date.parse(booking.startsAt);
  const when = formatSlot(start, timeZone, en ? 'en' : 'ru');
  const days = daysBetween(wallTime(now, timeZone), wallTime(start, timeZone));
  const day =
    days === 1
      ? en
        ? 'tomorrow, '
        : 'завтра, '
      : days === 0
        ? en
          ? 'today, '
          : 'сегодня, '
        : '';
  return en
    ? `Reminder: ${day}${when} — ${booking.serviceName}. To reschedule or cancel, just reply here.`
    : `Напоминаем: ${day}${when} — ${booking.serviceName}. Перенести или отменить — напишите здесь.`;
}

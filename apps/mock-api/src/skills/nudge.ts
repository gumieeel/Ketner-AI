/**
 * «Кому написать сегодня» (docs/SKILLS_V4.md, 2.2): кого и почему — решает код, без базы и модели.
 * Модель пишет только сам текст (nudge-writer.ts), отправляет владелец (nudges.ts).
 */

import type { Language } from '../types.js';
import { isRefused } from './deal-reader.js';
import { isClosed, type Deal } from './deals.js';
import { dueText, type Debt } from './debts.js';
import { moneyText } from './money.js';
import { callName, units } from './words.js';

export const NUDGES_PER_DAY = 5;
/** Одному человеку — не чаще: и этим списком, и сценарием, и командой, и напоминанием. */
export const NUDGE_EVERY_DAYS = 3;
/** «Не сейчас» — на неделю. */
export const SNOOZE_DAYS = 7;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * `reply` — клиент написал, ответа нет; `new` — заявка, которой никто не занялся; `step` — наступил
 * день следующего шага; `silent` — после разговора или цены тишина; `agreed` — договорились, а записи
 * нет; `debt` — срок оплаты прошёл (debts.ts), этот текст пишет код.
 */
export type NudgeReason = 'reply' | 'new' | 'step' | 'silent' | 'agreed' | 'debt';
export type WrittenReason = Exclude<NudgeReason, 'debt'>;

export interface NudgeFacts {
  deal: Deal;
  /** Последнее сообщение разговора; `null` — разговора нет. */
  last: { from: 'customer' | 'business'; text: string; at: string } | null;
  /** Запись клиента: впереди или уже прошла. */
  booking: 'ahead' | 'past' | null;
  /** Просроченная оплата. */
  debt?: Debt | null;
}

export interface Nudge {
  deal: Deal;
  reason: NudgeReason;
  /** С какого времени ждём, тишина или просрочен шаг. */
  since: string;
  debt?: Debt;
}

/** «Спасибо», «ок»: ответа не ждут. */
const CLOSING =
  /^(ок(ей)?|окей|хорошо|ладно|понял[аи]?|понятно|ясно|спасибо|благодарю|рахмет|договорились|ok|okay|thanks?|thank you|got it)( (большое|вам|вас|спасибо|понял[аи]?))*$/iu;
const isClosing = (text: string) =>
  CLOSING.test(
    text
      .replace(/[^\p{L}\s]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim(),
  );

/** Почему написать стоит сегодня; `null` — незачем. `today` — день бизнеса. */
export function nudgeOf(
  { deal, last, booking, debt = null }: NudgeFacts,
  today: string,
  now: number,
): Nudge | null {
  if (isClosed(deal.stage) || isRefused(deal)) return null;
  if (deal.snoozedUntil !== null && Date.parse(deal.snoozedUntil) > now) return null;
  const pick = (reason: NudgeReason, since: string): Nudge => ({ deal, reason, since });
  const age = (at: string) => now - Date.parse(at);
  if (last?.from === 'customer' && !isClosing(last.text)) {
    // Меньше часа — разговор ещё идёт; больше двух недель — отвечать уже поздно.
    if (age(last.at) < HOUR) return null;
    if (age(last.at) <= 14 * DAY) return pick('reply', last.at);
  }
  if (debt && debt.overdue > 0) {
    return { ...pick('debt', `${debt.dueOn}T00:00:00.000Z`), debt };
  }
  if (booking === 'ahead') return null;
  if (deal.nextStepOn !== null) {
    if (deal.nextStepOn > today) return null;
    const since = `${deal.nextStepOn}T00:00:00.000Z`;
    if (age(since) <= 14 * DAY) return pick('step', since);
  }
  if (deal.stage === 'new') {
    const waits = age(deal.createdAt);
    return waits >= HOUR && waits <= 14 * DAY ? pick('new', deal.createdAt) : null;
  }
  const since = last?.at ?? deal.stageAt;
  const silent = age(since);
  if (deal.stage === 'agreed') {
    // Визит уже был — дальше оплата, а о ней клиенту в этом списке не пишем.
    return booking === null && silent >= 2 * DAY && silent <= 30 * DAY
      ? pick('agreed', since)
      : null;
  }
  return silent >= (deal.stage === 'offered' ? 2 : 3) * DAY ? pick('silent', since) : null;
}

/** До пяти на сегодня: сначала кто ждёт ответа, затем кто не заплатил в срок, остальные — по сумме. Один человек — одна строка. */
export function pickNudges(
  facts: ReadonlyArray<NudgeFacts & { visitorId?: string | null }>,
  today: string,
  now: number,
): Nudge[] {
  const waiting = ({ reason }: Nudge) => (reason === 'reply' ? 0 : reason === 'debt' ? 1 : 2);
  const people = new Set<string>();
  return facts
    .flatMap((item) => {
      const nudge = nudgeOf(item, today, now);
      return nudge ? [{ nudge, visitorId: item.visitorId ?? null }] : [];
    })
    .sort(
      ({ nudge: a }, { nudge: b }) =>
        waiting(a) - waiting(b) ||
        (b.deal.amount ?? 0) - (a.deal.amount ?? 0) ||
        Date.parse(a.since) - Date.parse(b.since),
    )
    .filter(({ nudge: { deal }, visitorId }) => {
      const keys = [visitorId && `${deal.agentId}:${visitorId}`, deal.contactKey].filter(
        (key) => typeof key === 'string',
      );
      if (keys.some((key) => people.has(key))) return false;
      for (const key of keys) people.add(key);
      return true;
    })
    .map(({ nudge }) => nudge);
}

/** «3 дня», «5 часов». */
export function waited(since: string, now: number): string {
  const ms = Math.max(now - Date.parse(since), HOUR);
  return ms < DAY
    ? units(Math.floor(ms / HOUR), ['час', 'часа', 'часов'])
    : units(Math.floor(ms / DAY), ['день', 'дня', 'дней']);
}

/** Почему сделка в списке — владельцу; следующий шаг ещё не экранирован. */
export function whyText({ deal, reason, since, debt }: Nudge, today: string, now: number): string {
  const time = waited(since, now);
  switch (reason) {
    case 'reply':
      return `Ждёт ответа ${time}.`;
    case 'new':
      return `Новая заявка, ${time} без ответа.`;
    case 'step':
      return deal.nextStepOn === today
        ? `На сегодня: ${deal.nextStep}`
        : `Срок прошёл ${deal.nextStepOn!.split('-').reverse().slice(0, 2).join('.')}: ${deal.nextStep}`;
    case 'debt':
      return debt
        ? `Не оплачено ${moneyText(debt.overdue, debt.currency)}, ${dueText(debt, today)}.`
        : 'Не оплачено.';
    case 'agreed':
      return `Договорились, но записи нет. Тишина ${time}.`;
    case 'silent':
      return deal.stage === 'offered'
        ? `Назвали цену, ответа нет ${time}.`
        : `Разговор прервался, тишина ${time}.`;
  }
}

const TEMPLATE: Record<Language, Record<WrittenReason, string>> = {
  ru: {
    reply: 'Извините, что не ответили сразу. Ваш вопрос ещё актуален? Напишите, и мы поможем.',
    new: 'Получили вашу заявку. Подскажите, когда вам удобно обсудить детали?',
    step: 'Возвращаемся к вашему вопросу, как договаривались. Вам удобно продолжить сегодня?',
    agreed: 'У нас всё в силе? Подскажите, какой день вам подходит.',
    silent: 'Остались ли у вас вопросы? Напишите, и мы поможем с выбором.',
  },
  en: {
    reply: 'Sorry for the slow reply. Is your question still relevant? Write to us, we will help.',
    new: 'We have received your request. When would you like to discuss the details?',
    step: 'We are getting back to you as agreed. Is today a good time to continue?',
    agreed: 'Are we still on? Please tell us which day suits you.',
    silent: 'Do you have any questions left? Write to us, we will help you choose.',
  },
};

/** Текст без модели: ни цен, ни обещаний. */
export function nudgeTemplate(reason: WrittenReason, name: string | null, language: Language) {
  const hello = language === 'en' ? 'Hello' : 'Здравствуйте';
  const who = callName(name);
  return `${who ? `${hello}, ${who}!` : `${hello}!`} ${TEMPLATE[language][reason]}`;
}

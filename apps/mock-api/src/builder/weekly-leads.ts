/**
 * Сводка заявок за неделю — письмо владельцу по понедельникам (строится в Ketner, без n8n).
 * С 4a (docs/PRODUCT_V2.md, раздел 4) это и отчёт о пользе: сколько раз агенты ответили клиентам,
 * сколько записей сделали, сколько заявок получили и сколько времени это примерно сэкономило
 * (`savedMinutes`: нормы `MINUTES_PER_*`, видны в письме). С 4b — и напоминания замолчавшим клиентам:
 * сколько отправил бот и сколько клиентов вернулось. Только из событий в базе, без модели.
 * С 4c — и почта владельца: сколько писем разобрано и на сколько он ответил по готовым черновикам.
 * В ней же — «Вопросы без ответа»: вопросы клиентов, на которые агент не нашёл ответа в данных
 * владельца (ответ с признаком `noAnswer`, builder/bot-prompt.ts), чтобы владелец добавил ответы.
 *
 * - Неделя — с понедельника 00:00 по понедельник 00:00 по времени UTC+5 (`WEEKLY_LEADS_UTC_OFFSET_HOURS`).
 *   Письмо за только что закончившуюся неделю уходит с понедельника 09:00 по вторник 23:59 того же
 *   времени; не ушло в понедельник (сервер лежал) — уходит при следующем обходе до конца вторника.
 *   Позже письма за эту неделю нет: старая сводка не приходит, например, в среду после выкладки.
 * - Первая сводка — за неделю 07–13.12.2026, 14.12.2026 (`WEEKLY_LEADS_FIRST_WEEK`); более ранних недель нет.
 * - Только владельцам, у которых за неделю агенты отвечали клиентам, записывали, получали заявки
 *   возвращали замолчавших или не нашли ответа, либо Ketner разбирал почту; иначе письма нет.
 * - Отключается в настройках («Письма» → «Сводка заявок за неделю», `NotificationPrefs.weeklyLeads`).
 * - Одно письмо на владельца за неделю, и при нескольких процессах: отметка
 *   `weekly-leads:<userId>:<неделя>` ставится до отправки (`CounterStore.claim`, `ketner_docs`), не
 *   ушло — отметка снимается, следующий обход попробует снова. Старые отметки чистит очистка счётчиков.
 * - То же коротко — в боте Ketner (4a-2, `weeklyValueTelegram`), если Telegram привязан: без заявок и
 *   вопросов поимённо, только числа. Своя отметка `value-report:<userId>:<неделя>`, тот же
 *   выключатель; уходит и владельцу без почты (вход через Telegram). Текст — Telegram HTML,
 *   имена агентов экранированы.
 * - Письма уходят по одному (как остальные письма владельцу, services/mailer.ts); адреса `@telegram.invalid`
 *   (вход через Telegram без почты) пропускаются.
 *
 * Всё, что ввёл посетитель (имя, контакт, вопрос), — в одну строку, укорочено и экранировано в HTML.
 * Одинаковые вопросы без ответа (без учёта регистра, пробелов и знаков в конце) — одной строкой «×N».
 */

import type { CounterStore } from '../billing/cost-counters.js';
import type { Mailer } from '../services/mailer.js';
import type { MailStore, MailWeekCount } from '../mail/mail-store.js';
import type { UserStore } from '../store/user-store.js';
import type { FollowupCount, FollowupStore } from '../telegram/followup-store.js';
import { escapeHtml } from './lead-notify.js';
import type { BuilderStore, LeadCount, UnansweredQuestion } from './store.js';
import type { BotLead } from './types.js';
import type { BookingCount, BookingStore } from './worker/store.js';

/** Часовой пояс недели и времени отправки. */
export const WEEKLY_LEADS_UTC_OFFSET_HOURS = 5;
/** С этого часа понедельника (по поясу выше) уходят письма. */
export const WEEKLY_LEADS_SEND_HOUR = 9;
/** До этого часа от начала понедельника (48 — до конца вторника) письма ещё уходят, позже — нет. */
export const WEEKLY_LEADS_SEND_UNTIL_HOUR = 48;
/** Первая неделя сводки (понедельник по поясу выше): первое письмо — 14.12.2026 за 07–13.12. */
export const WEEKLY_LEADS_FIRST_WEEK = '2026-12-07';
/** Заявок одного агента в письме — не больше; остальные — «и ещё N в кабинете». */
export const WEEKLY_LEADS_PER_AGENT = 20;
/** Вопросов без ответа одного агента в письме — не больше (самые частые). */
export const WEEKLY_UNANSWERED_PER_AGENT = 5;
/** Сколько последних вопросов без ответа агента читать, чтобы найти самые частые. */
export const WEEKLY_UNANSWERED_SCAN = 100;
/** Префикс отметок «письмо за неделю ушло» в `ketner_docs` (очистка — billing/cost-counters.ts). */
export const WEEKLY_LEADS_CLAIM_PREFIX = 'weekly-leads:';
/** Префикс отметок «короткий отчёт в боте Ketner за неделю ушёл» (очистка — та же). */
export const VALUE_REPORT_CLAIM_PREFIX = 'value-report:';
/** Агентов в коротком отчёте в боте — не больше; остальные — «и ещё N». */
export const VALUE_REPORT_AGENTS = 5;
/** Норма отчёта о пользе: минут владельца на один ответ клиенту (PRODUCT_V2.md, 4.2). */
export const MINUTES_PER_ANSWER = 2;
/** Норма отчёта о пользе: минут владельца на одну запись клиента. */
export const MINUTES_PER_BOOKING = 5;
/** Норма отчёта о пользе: минут владельца на одно напоминание, которое отправил бот. */
export const MINUTES_PER_REMINDER = 1;
/** Норма отчёта о пользе: минут владельца на одно разобранное письмо. */
export const MINUTES_PER_LETTER = 1;
/** Норма отчёта о пользе: минут владельца на ответ письмом по готовому черновику. */
export const MINUTES_PER_MAIL_DRAFT = 3;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NO_EMAIL = /@telegram\.invalid$/i;

export interface WeeklyWindow {
  /** Начало недели, ISO (UTC). */
  from: string;
  /** Конец недели (не включая), ISO (UTC). */
  to: string;
  /** Метка недели — дата понедельника по поясу сводки, `2026-11-30`. */
  key: string;
  /** Сейчас окно отправки за эту неделю (понедельник 09:00 — вторник 23:59) и неделя не раньше первой. */
  due: boolean;
}

/** Только что закончившаяся неделя относительно `now` и идёт ли окно отправки письма за неё. */
export function previousWeek(now: number): WeeklyWindow {
  const offset = WEEKLY_LEADS_UTC_OFFSET_HOURS * HOUR;
  const local = new Date(now + offset);
  const sinceMonday = (local.getUTCDay() + 6) % 7;
  const mondayLocal = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() - sinceMonday,
  );
  const thisMonday = mondayLocal - offset;
  const from = thisMonday - 7 * DAY;
  const key = new Date(mondayLocal - 7 * DAY).toISOString().slice(0, 10);
  return {
    from: new Date(from).toISOString(),
    to: new Date(thisMonday).toISOString(),
    key,
    due:
      key >= WEEKLY_LEADS_FIRST_WEEK &&
      now >= thisMonday + WEEKLY_LEADS_SEND_HOUR * HOUR &&
      now < thisMonday + WEEKLY_LEADS_SEND_UNTIL_HOUR * HOUR,
  };
}

/** В одну строку, без управляющих символов, не длиннее `max`. */
function oneLine(value: string, max: number): string {
  const flat = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const MONTHS = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

/** «30 ноября» — дата по поясу сводки. */
function dayLabel(iso: string): string {
  const local = new Date(Date.parse(iso) + WEEKLY_LEADS_UTC_OFFSET_HOURS * HOUR);
  return `${local.getUTCDate()} ${MONTHS[local.getUTCMonth()]}`;
}

export interface WeeklyAgent {
  solutionId: string;
  name: string;
  /** Ответов агента клиентам за неделю (`BuilderStore.answerCountsBetween`). */
  answers: number;
  /** Записей агента за неделю (`BookingStore.bookingCountsBetween`). */
  bookings: number;
  /** Напоминаний замолчавшим клиентам, которые отправил бот (`FollowupStore`). */
  reminders: number;
  /** Замолчавших клиентов, ответивших после напоминания. */
  returned: number;
  /** Заявок за неделю. */
  count: number;
  leads: BotLead[];
  /** Ответов «нет в данных владельца» за неделю. */
  unanswered: number;
  /** Самые частые вопросы без ответа (`groupQuestions`). */
  questions: WeeklyQuestion[];
}

export interface WeeklyQuestion {
  question: string;
  times: number;
}

/** Ключ «тот же вопрос»: без регистра, лишних пробелов и знаков препинания в конце. */
function questionKey(value: string): string {
  return oneLine(value, 500)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\s.,!?…;:)(«»"'-]+$/u, '')
    .replace(/^[\s.,!?…;:)(«»"'-]+/u, '');
}

/** Одинаковые вопросы — вместе; сначала самые частые, при равенстве — более новые. */
export function groupQuestions(
  questions: readonly UnansweredQuestion[],
  limit: number,
): WeeklyQuestion[] {
  const groups = new Map<string, WeeklyQuestion & { latest: string }>();
  for (const item of questions) {
    const key = questionKey(item.question);
    if (!key) continue;
    const group = groups.get(key);
    if (group) {
      group.times += 1;
      if (item.createdAt > group.latest) group.latest = item.createdAt;
    } else {
      groups.set(key, { question: item.question, times: 1, latest: item.createdAt });
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.times - a.times || b.latest.localeCompare(a.latest))
    .slice(0, limit)
    .map(({ question, times }) => ({ question, times }));
}

/** Почта владельца за неделю (`MailStore.weekCounts`); `null` — не подключена или писем не было. */
export type WeeklyMail = Pick<MailWeekCount, 'triaged' | 'answered'> | null;

/** «Почта: писем разобрано — 40, …» — строка письма и сообщения в боте. */
const mailLine = ({ triaged, answered }: NonNullable<WeeklyMail>) =>
  `Почта: разобрано писем — ${triaged}, ваших ответов по готовым черновикам — ${answered}`;

/** Оценка сэкономленного времени, минуты: по нормам выше. */
export function savedMinutes(
  answers: number,
  bookings: number,
  reminders = 0,
  mail: WeeklyMail = null,
): number {
  return (
    answers * MINUTES_PER_ANSWER +
    bookings * MINUTES_PER_BOOKING +
    reminders * MINUTES_PER_REMINDER +
    (mail?.triaged ?? 0) * MINUTES_PER_LETTER +
    (mail?.answered ?? 0) * MINUTES_PER_MAIL_DRAFT
  );
}

/** «1,5 ч» — минуты, округлённые вниз до получаса; меньше получаса — null (строки нет). */
export function savedHoursLabel(minutes: number): string | null {
  const halves = Math.floor(minutes / 30);
  if (halves < 1) return null;
  return `${String(halves / 2).replace('.', ',')} ч`;
}

/** «Это примерно 1,5 ч вашего времени (оценка: …)» — с нормами того, что было; мало — строки нет. */
function savedLine(
  answers: number,
  bookings: number,
  reminders: number,
  mail: WeeklyMail,
): string | null {
  const hours = savedHoursLabel(savedMinutes(answers, bookings, reminders, mail));
  if (!hours) return null;
  const norms = [
    ...(answers > 0 || !mail ? [`${MINUTES_PER_ANSWER} мин на ответ`] : []),
    ...(bookings > 0 ? [`${MINUTES_PER_BOOKING} мин на запись`] : []),
    ...(reminders > 0 ? [`${MINUTES_PER_REMINDER} мин на напоминание`] : []),
    ...(mail?.triaged ? [`${MINUTES_PER_LETTER} мин на письмо`] : []),
    ...(mail?.answered ? [`${MINUTES_PER_MAIL_DRAFT} мин на ответ письмом`] : []),
  ];
  return `Это примерно ${hours} вашего времени (оценка: ${norms.join(', ')}).`;
}

/** «с 7 декабря по 13 декабря» — неделя сводки по её поясу. */
function periodLabel(week: Pick<WeeklyWindow, 'from' | 'to'>): string {
  return `с ${dayLabel(week.from)} по ${dayLabel(new Date(Date.parse(week.to) - DAY).toISOString())}`;
}

export type WeeklyAgentCounts = Pick<
  WeeklyAgent,
  'name' | 'answers' | 'bookings' | 'reminders' | 'returned' | 'count' | 'unanswered'
>;

type CountField = Exclude<keyof WeeklyAgentCounts, 'name'>;

/**
 * Короткий отчёт о пользе в боте Ketner (4a-2): те же числа, что в начале письма, и до
 * `VALUE_REPORT_AGENTS` агентов строкой. Заявок и вопросов поимённо нет — они в кабинете (кнопка
 * сообщения) и в письме. Telegram HTML: имена агентов экранированы.
 */
export function weeklyValueTelegram(input: {
  week: Pick<WeeklyWindow, 'from' | 'to'>;
  agents: WeeklyAgentCounts[];
  mail?: WeeklyMail;
}): string {
  const mail = input.mail ?? null;
  const sum = (field: CountField) => input.agents.reduce((total, agent) => total + agent[field], 0);
  const answers = sum('answers');
  const bookings = sum('bookings');
  const reminders = sum('reminders');
  const returned = sum('returned');
  const total = sum('count');
  const unanswered = sum('unanswered');
  const lines = [
    `📊 <b>Итоги недели</b> — ${periodLabel(input.week)}`,
    ...(input.agents.length > 0 ? [`Агенты ответили клиентам: ${answers}`] : []),
    ...(bookings > 0 ? [`Записали клиентов: ${bookings}`] : []),
    ...(reminders > 0 ? [`Напомнили замолчавшим клиентам: ${reminders}`] : []),
    ...(returned > 0 ? [`Вернули замолчавших клиентов: ${returned}`] : []),
    ...(input.agents.length > 0 ? [`Заявок: ${total}`] : []),
    ...(unanswered > 0 ? [`Не нашли ответа в ваших данных: ${unanswered}`] : []),
    ...(mail ? [mailLine(mail)] : []),
  ];
  const saved = savedLine(answers, bookings, reminders, mail);
  if (saved) lines.push(saved);
  if (input.agents.length > 1) {
    lines.push('');
    for (const agent of input.agents.slice(0, VALUE_REPORT_AGENTS)) {
      const parts = [`ответов ${agent.answers}`];
      if (bookings > 0) parts.push(`записей ${agent.bookings}`);
      if (returned > 0) parts.push(`вернулись ${agent.returned}`);
      parts.push(`заявок ${agent.count}`);
      lines.push(`«${escapeHtml(oneLine(agent.name, 60) || 'Агент')}» — ${parts.join(', ')}`);
    }
    const more = input.agents.length - VALUE_REPORT_AGENTS;
    if (more > 0) lines.push(`И ещё агентов: ${more}`);
  }
  if (total > 0 || unanswered > 0) {
    lines.push('', 'Заявки и вопросы без ответа — в кабинете.');
  }
  return lines.join('\n');
}

export interface WeeklyLetter {
  subject: string;
  text: string;
  html: string;
}

/**
 * Письмо сводки: что сделали агенты за неделю (ответы, записи, заявки, оценка времени), число по
 * агентам, заявки (имя, контакт, вопрос), вопросы без ответа, ссылки в кабинет.
 */
export function weeklyLeadsLetter(input: {
  userName?: string;
  week: Pick<WeeklyWindow, 'from' | 'to'>;
  agents: WeeklyAgent[];
  mail?: WeeklyMail;
  site: string;
}): WeeklyLetter {
  const mail = input.mail ?? null;
  const site = input.site.replace(/\/+$/, '');
  const sum = (field: CountField) => input.agents.reduce((total, agent) => total + agent[field], 0);
  const answers = sum('answers');
  const bookings = sum('bookings');
  const reminders = sum('reminders');
  const returned = sum('returned');
  const total = sum('count');
  const unanswered = sum('unanswered');
  const period = periodLabel(input.week);
  const name = input.userName ? oneLine(input.userName, 60) : '';
  const agentName = (agent: WeeklyAgent) => `«${oneLine(agent.name, 80) || 'Агент'}»`;
  // Абзацы: строки абзаца — через перевод строки в тексте и <br> в HTML.
  // Ответы и заявки — всегда (ноль — тоже ответ); записи и вопросы без ответа — если были.
  const done = [
    ...(input.agents.length > 0
      ? [`За неделю ${period} ваши агенты:`, `— ответили клиентам: ${answers}`]
      : [`Итоги недели ${period}.`]),
    ...(bookings > 0 ? [`— записали клиентов: ${bookings}`] : []),
    ...(reminders > 0 ? [`— напомнили замолчавшим клиентам: ${reminders}`] : []),
    ...(returned > 0 ? [`— вернули замолчавших клиентов: ${returned}`] : []),
    ...(input.agents.length > 0 ? [`— получили заявок: ${total}`] : []),
    ...(unanswered > 0 ? [`— не нашли ответа в ваших данных: ${unanswered}`] : []),
    ...(mail ? [`${mailLine(mail)}.`] : []),
  ];
  const saved = savedLine(answers, bookings, reminders, mail);
  if (saved) done.push(saved);
  const paragraphs: string[][] = [
    [`Здравствуйте${name ? `, ${name}` : ''}!`],
    done,
    input.agents.map((agent) => {
      const parts = [`ответов: ${agent.answers}`];
      if (bookings > 0) parts.push(`записей: ${agent.bookings}`);
      if (returned > 0) parts.push(`вернулись: ${agent.returned}`);
      parts.push(`заявок: ${agent.count}`);
      if (unanswered > 0) parts.push(`без ответа: ${agent.unanswered}`);
      return `${agentName(agent)} — ${parts.join(', ')}`;
    }),
  ];
  for (const agent of input.agents) {
    const link = `${site}/solutions/${agent.solutionId}`;
    const lines = [`${agentName(agent)}:`];
    if (agent.count > 0) {
      agent.leads.forEach((lead, index) => {
        const parts = [oneLine(lead.name, 80) || 'Без имени', oneLine(lead.contact, 120)];
        const question = oneLine(lead.question, 200);
        if (question) parts.push(question);
        lines.push(`${index + 1}. ${parts.filter(Boolean).join(' · ')}`);
      });
      const more = agent.count - agent.leads.length;
      lines.push(more > 0 ? `И ещё ${more} — в кабинете: ${link}` : `Заявки в кабинете: ${link}`);
    }
    if (agent.unanswered > 0 && agent.questions.length > 0) {
      lines.push(`Вопросы без ответа (${agent.unanswered}):`);
      for (const item of agent.questions) {
        lines.push(`— ${oneLine(item.question, 200)}${item.times > 1 ? ` ×${item.times}` : ''}`);
      }
      lines.push(
        `Добавьте ответы — и агент будет отвечать сам: в «Диалогах» или в «Исправленных ответах»: ${link}`,
      );
    }
    // Ни заявок, ни вопросов без ответа — отдельного абзаца у агента нет.
    if (lines.length > 1) paragraphs.push(lines);
  }
  paragraphs.push([
    `Отчёт приходит по понедельникам, если за неделю агенты отвечали клиентам, записывали, напоминали или получали заявки${mail ? ', либо Ketner разбирал вашу почту' : ''}.`,
    `Отключить: ${site}/settings`,
  ]);
  // Только почта, без агентов: абзаца «по агентам» нет.
  const filled = paragraphs.filter((lines) => lines.length > 0);
  const subjectParts = [`ответов ${answers}`];
  if (bookings > 0) subjectParts.push(`записей ${bookings}`);
  if (returned > 0) subjectParts.push(`вернулись ${returned}`);
  subjectParts.push(`заявок ${total}`);
  if (unanswered > 0) subjectParts.push(`без ответа ${unanswered}`);
  if (mail) subjectParts.push(`писем разобрано ${mail.triaged}`);
  return {
    subject:
      input.agents.length > 0 || !mail
        ? `Агенты за неделю: ${subjectParts.join(', ')}`
        : `Почта за неделю: разобрано писем ${mail.triaged}, ответов ${mail.answered}`,
    text: filled.map((lines) => lines.join('\n')).join('\n\n'),
    html: filled.map((lines) => `<p>${lines.map(escapeHtml).join('<br>')}</p>`).join(''),
  };
}

export interface WeeklyLeadsDeps {
  /** Хранилище решений и заявок; нет базы — `null`, обход ничего не делает. */
  store: () => Pick<
    BuilderStore,
    | 'leadCountsBetween'
    | 'listLeadsBetween'
    | 'unansweredCountsBetween'
    | 'listUnansweredBetween'
    | 'answerCountsBetween'
  > | null;
  /** Записи агентов (`agent_bookings`); нет — строки «записали» в отчёте нет. */
  bookings?: () => Pick<BookingStore, 'bookingCountsBetween'> | null;
  /** Напоминания замолчавшим (`conversation_followups`); нет — их строк в отчёте нет. */
  followups?: () => Pick<FollowupStore, 'followupCountsBetween'> | null;
  /** Почта владельцев (`email_messages`); закрыта или нет — строки «Почта» в отчёте нет. */
  mail?: () => Pick<MailStore, 'weekCounts'> | null;
  /** Отметки «уже отправлено» (`CounterStore` из хранилищ платформы). */
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  users: Pick<UserStore, 'findById'>;
  /** Владелец выключил сводку в настройках. */
  optedOut: (userId: string) => boolean;
  mailer: Mailer;
  /**
   * Бот Ketner: короткий отчёт (4a-2). `canNotify` — бот настроен и Telegram владельца привязан;
   * `notifyOwner` бросает, если сообщение не ушло (отметка снимается, следующий обход повторит).
   */
  telegram?: {
    canNotify: (userId: string) => boolean;
    notifyOwner: (userId: string, html: string) => Promise<unknown>;
  };
  siteUrl: () => string;
  now?: () => number;
  log?: (message: string) => void;
  /** Решения, которых нет в сводке: служебный бот-канарейка (ops/canary.ts). */
  skipSolutions?: () => Promise<ReadonlySet<string>>;
}

export interface WeeklyLeadsResult {
  week: string;
  /** Письма. */
  sent: number;
  skipped: number;
  failed: number;
  /** Короткие отчёты в боте Ketner. */
  telegramSent: number;
  telegramFailed: number;
}

interface AgentCounts {
  solutionId: string;
  name: string;
  answers: number;
  bookings: number;
  reminders: number;
  returned: number;
  leads: number;
  unanswered: number;
}

/** Агенты владельцев: ответы, записи, напоминания, заявки и вопросы без ответа вместе, по решению. */
function byOwner(counts: {
  answers: readonly LeadCount[];
  bookings: readonly BookingCount[];
  followups: readonly FollowupCount[];
  leads: readonly LeadCount[];
  unanswered: readonly LeadCount[];
}): Map<string, AgentCounts[]> {
  const owners = new Map<string, Map<string, AgentCounts>>();
  const add = (
    count: Omit<LeadCount, 'solutionName'> & { solutionName?: string },
    field: Exclude<keyof AgentCounts, 'solutionId' | 'name'>,
  ) => {
    const agents = owners.get(count.ownerId) ?? new Map<string, AgentCounts>();
    const agent = agents.get(count.solutionId) ?? {
      solutionId: count.solutionId,
      name: '',
      answers: 0,
      bookings: 0,
      reminders: 0,
      returned: 0,
      leads: 0,
      unanswered: 0,
    };
    // У записей и напоминаний имени решения нет: имя — из других счётчиков того же решения.
    if (!agent.name && count.solutionName) agent.name = count.solutionName;
    agent[field] += count.count;
    agents.set(count.solutionId, agent);
    owners.set(count.ownerId, agents);
  };
  for (const count of counts.answers) add(count, 'answers');
  for (const count of counts.leads) add(count, 'leads');
  for (const count of counts.unanswered) add(count, 'unanswered');
  for (const count of counts.bookings) add(count, 'bookings');
  for (const { ownerId, solutionId, sent, returned } of counts.followups) {
    add({ ownerId, solutionId, count: sent }, 'reminders');
    add({ ownerId, solutionId, count: returned }, 'returned');
  }
  return new Map([...owners].map(([ownerId, agents]) => [ownerId, [...agents.values()]]));
}

/**
 * Разослать сводки за только что закончившуюся неделю. Вне окна (понедельник 09:00 — вторник 23:59
 * по UTC+5) и до первой недели — ничего (`null`). Можно вызывать сколько угодно раз: письмо и
 * сообщение в боте владельцу за неделю — по одному.
 */
export async function sendWeeklyLeadSummaries(
  deps: WeeklyLeadsDeps,
): Promise<WeeklyLeadsResult | null> {
  const log = deps.log ?? ((message: string) => console.info(message));
  const week = previousWeek(deps.now?.() ?? Date.now());
  const store = deps.store();
  const claims = deps.claims();
  const email = deps.mailer.kind !== 'none';
  if (!week.due || !store || !claims || (!email && !deps.telegram)) return null;

  const result: WeeklyLeadsResult = {
    week: week.key,
    sent: 0,
    skipped: 0,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 0,
  };
  const skip = (await deps.skipSolutions?.()) ?? new Set<string>();
  const kept = <T extends { solutionId: string }>(counts: T[]) =>
    counts.filter((count) => !skip.has(count.solutionId));
  const bookings = deps.bookings?.() ?? null;
  const followups = deps.followups?.() ?? null;
  const owners = byOwner({
    answers: kept(await store.answerCountsBetween(week.from, week.to)),
    bookings: bookings ? kept(await bookings.bookingCountsBetween(week.from, week.to)) : [],
    followups: followups ? kept(await followups.followupCountsBetween(week.from, week.to)) : [],
    leads: kept(await store.leadCountsBetween(week.from, week.to)),
    unanswered: kept(await store.unansweredCountsBetween(week.from, week.to)),
  });
  const mails = new Map<string, NonNullable<WeeklyMail>>();
  const errorCode = (error: unknown) => {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
  };
  // Почта — дополнение: её сбой не оставляет владельца без отчёта об агентах.
  const counted = await deps
    .mail?.()
    ?.weekCounts(week.from, week.to)
    .catch((error: unknown) => {
      log(`[leads] почта за неделю ${week.key} не посчитана: ${errorCode(error)}`);
      return [];
    });
  for (const { userId, ...counts } of counted ?? []) {
    mails.set(userId, counts);
    if (!owners.has(userId)) owners.set(userId, []);
  }
  // Сначала короткий отчёт в боте: ему не нужны заявки поимённо, только числа.
  for (const [ownerId, counts] of owners) {
    if (!deps.telegram?.canNotify(ownerId) || deps.optedOut(ownerId)) continue;
    const key = `${VALUE_REPORT_CLAIM_PREFIX}${ownerId}:${week.key}`;
    if (!(await claims.claim(key))) continue;
    try {
      const agents = [...counts]
        .sort((a, b) => b.answers - a.answers || b.leads - a.leads)
        .map((count) => ({
          name: count.name,
          answers: count.answers,
          bookings: count.bookings,
          reminders: count.reminders,
          returned: count.returned,
          count: count.leads,
          unanswered: count.unanswered,
        }));
      await deps.telegram.notifyOwner(
        ownerId,
        weeklyValueTelegram({ week, agents, mail: mails.get(ownerId) ?? null }),
      );
      result.telegramSent += 1;
    } catch (error) {
      await claims.release(key).catch(() => undefined);
      result.telegramFailed += 1;
      log(
        `[leads] отчёт в боте за неделю ${week.key} для ${ownerId} не отправлен: ${errorCode(error)}`,
      );
    }
  }
  for (const [ownerId, counts] of email ? owners : []) {
    const user = deps.users.findById(ownerId);
    if (!user?.email || NO_EMAIL.test(user.email) || deps.optedOut(ownerId)) {
      result.skipped += 1;
      continue;
    }
    const key = `${WEEKLY_LEADS_CLAIM_PREFIX}${ownerId}:${week.key}`;
    if (!(await claims.claim(key))) {
      result.skipped += 1;
      continue;
    }
    try {
      const agents: WeeklyAgent[] = [];
      const sorted = [...counts].sort(
        (a, b) => b.leads - a.leads || b.answers - a.answers || b.unanswered - a.unanswered,
      );
      for (const count of sorted) {
        agents.push({
          solutionId: count.solutionId,
          name: count.name,
          answers: count.answers,
          bookings: count.bookings,
          reminders: count.reminders,
          returned: count.returned,
          count: count.leads,
          leads:
            count.leads > 0
              ? await store.listLeadsBetween(
                  count.solutionId,
                  week.from,
                  week.to,
                  WEEKLY_LEADS_PER_AGENT,
                )
              : [],
          unanswered: count.unanswered,
          questions:
            count.unanswered > 0
              ? groupQuestions(
                  await store.listUnansweredBetween(
                    count.solutionId,
                    week.from,
                    week.to,
                    WEEKLY_UNANSWERED_SCAN,
                  ),
                  WEEKLY_UNANSWERED_PER_AGENT,
                )
              : [],
        });
      }
      const letter = weeklyLeadsLetter({
        ...(user.name ? { userName: user.name } : {}),
        week,
        agents,
        mail: mails.get(ownerId) ?? null,
        site: deps.siteUrl(),
      });
      await deps.mailer.send({ to: user.email, ...letter });
      result.sent += 1;
    } catch (error) {
      // Не ушло — отметку снимаем: следующий обход этой недели попробует снова.
      await claims.release(key).catch(() => undefined);
      result.failed += 1;
      log(`[leads] сводка за неделю ${week.key} для ${ownerId} не отправлена: ${errorCode(error)}`);
    }
  }
  if (result.sent || result.failed || result.telegramSent || result.telegramFailed) {
    log(
      `[leads] сводка за неделю ${week.key}: отправлено ${result.sent}, не отправлено ${result.failed}, пропущено ${result.skipped}; в боте — отправлено ${result.telegramSent}, не отправлено ${result.telegramFailed}`,
    );
  }
  return result;
}

let sweepTimer: NodeJS.Timeout | null = null;

/**
 * Обход раз в час. `ready()` — только хранилища в Postgres: в памяти отметки не переживают
 * перезапуск, а тесты вызывают `sendWeeklyLeadSummaries` сами.
 */
export function startWeeklyLeadsSweep(
  deps: WeeklyLeadsDeps,
  ready: () => boolean,
  intervalMs = HOUR,
): void {
  if (sweepTimer) return;
  let running = false;
  let doneWeek: string | null = null;
  const tick = async () => {
    if (running || !ready()) return;
    const week = previousWeek(deps.now?.() ?? Date.now());
    if (!week.due || week.key === doneWeek) return;
    running = true;
    try {
      const result = await sendWeeklyLeadSummaries(deps);
      // Всё ушло — до следующей недели этот процесс базу не спрашивает.
      if (result && result.failed === 0 && result.telegramFailed === 0) doneWeek = result.week;
    } catch (error) {
      console.error('[leads] обход сводки за неделю не выполнен:', error);
    } finally {
      running = false;
    }
  };
  sweepTimer = setInterval(() => void tick(), intervalMs);
  sweepTimer.unref();
  setTimeout(() => void tick(), 2 * 60_000).unref();
}

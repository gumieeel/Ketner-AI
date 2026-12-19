/**
 * Сводка заявок за неделю — письмо владельцу по понедельникам (строится в Ketner, без n8n).
 * С 4a (docs/PRODUCT_V2.md, раздел 4) это и отчёт о пользе: сколько раз агенты ответили клиентам,
 * сколько записей сделали, сколько заявок получили и сколько времени это примерно сэкономило
 * (`savedMinutes`: нормы `MINUTES_PER_ANSWER`, `MINUTES_PER_BOOKING`, видны в письме). Только из
 * событий в базе, без модели.
 * В ней же — «Вопросы без ответа»: вопросы клиентов, на которые агент не нашёл ответа в данных
 * владельца (ответ с признаком `noAnswer`, builder/bot-prompt.ts), чтобы владелец добавил ответы.
 *
 * - Неделя — с понедельника 00:00 по понедельник 00:00 по времени UTC+5 (`WEEKLY_LEADS_UTC_OFFSET_HOURS`).
 *   Письмо за только что закончившуюся неделю уходит с понедельника 09:00 по вторник 23:59 того же
 *   времени; не ушло в понедельник (сервер лежал) — уходит при следующем обходе до конца вторника.
 *   Позже письма за эту неделю нет: старая сводка не приходит, например, в среду после выкладки.
 * - Первая сводка — за неделю 07–13.12.2026, 14.12.2026 (`WEEKLY_LEADS_FIRST_WEEK`); более ранних недель нет.
 * - Только владельцам, у которых за неделю агенты отвечали клиентам, записывали, получали заявки
 *   или не нашли ответа; иначе письма нет.
 * - Отключается в настройках («Письма» → «Сводка заявок за неделю», `NotificationPrefs.weeklyLeads`).
 * - Одно письмо на владельца за неделю, и при нескольких процессах: отметка
 *   `weekly-leads:<userId>:<неделя>` ставится до отправки (`CounterStore.claim`, `ketner_docs`), не
 *   ушло — отметка снимается, следующий обход попробует снова. Старые отметки чистит очистка счётчиков.
 * - Письма уходят по одному (как остальные письма владельцу, services/mailer.ts); адреса `@telegram.invalid`
 *   (вход через Telegram без почты) пропускаются.
 *
 * Всё, что ввёл посетитель (имя, контакт, вопрос), — в одну строку, укорочено и экранировано в HTML.
 * Одинаковые вопросы без ответа (без учёта регистра, пробелов и знаков в конце) — одной строкой «×N».
 */

import type { CounterStore } from '../billing/cost-counters.js';
import type { Mailer } from '../services/mailer.js';
import type { UserStore } from '../store/user-store.js';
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
/** Норма отчёта о пользе: минут владельца на один ответ клиенту (PRODUCT_V2.md, 4.2). */
export const MINUTES_PER_ANSWER = 2;
/** Норма отчёта о пользе: минут владельца на одну запись клиента. */
export const MINUTES_PER_BOOKING = 5;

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

const escapeHtml = (value: string) =>
  value.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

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

/** Оценка сэкономленного времени, минуты: ответы и записи по нормам выше. */
export function savedMinutes(answers: number, bookings: number): number {
  return answers * MINUTES_PER_ANSWER + bookings * MINUTES_PER_BOOKING;
}

/** «1,5 ч» — минуты, округлённые вниз до получаса; меньше получаса — null (строки нет). */
export function savedHoursLabel(minutes: number): string | null {
  const halves = Math.floor(minutes / 30);
  if (halves < 1) return null;
  return `${String(halves / 2).replace('.', ',')} ч`;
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
  site: string;
}): WeeklyLetter {
  const site = input.site.replace(/\/+$/, '');
  const sum = (field: 'answers' | 'bookings' | 'count' | 'unanswered') =>
    input.agents.reduce((total, agent) => total + agent[field], 0);
  const answers = sum('answers');
  const bookings = sum('bookings');
  const total = sum('count');
  const unanswered = sum('unanswered');
  const period = `с ${dayLabel(input.week.from)} по ${dayLabel(
    new Date(Date.parse(input.week.to) - DAY).toISOString(),
  )}`;
  const name = input.userName ? oneLine(input.userName, 60) : '';
  const agentName = (agent: WeeklyAgent) => `«${oneLine(agent.name, 80) || 'Агент'}»`;
  // Абзацы: строки абзаца — через перевод строки в тексте и <br> в HTML.
  // Ответы и заявки — всегда (ноль — тоже ответ); записи и вопросы без ответа — если были.
  const done = [
    `За неделю ${period} ваши агенты:`,
    `— ответили клиентам: ${answers}`,
    ...(bookings > 0 ? [`— записали клиентов: ${bookings}`] : []),
    `— получили заявок: ${total}`,
    ...(unanswered > 0 ? [`— не нашли ответа в ваших данных: ${unanswered}`] : []),
  ];
  const hours = savedHoursLabel(savedMinutes(answers, bookings));
  if (hours) {
    done.push(
      `Это примерно ${hours} вашего времени (оценка: ${MINUTES_PER_ANSWER} мин на ответ${
        bookings > 0 ? `, ${MINUTES_PER_BOOKING} мин на запись` : ''
      }).`,
    );
  }
  const paragraphs: string[][] = [
    [`Здравствуйте${name ? `, ${name}` : ''}!`],
    done,
    input.agents.map((agent) => {
      const parts = [`ответов: ${agent.answers}`];
      if (bookings > 0) parts.push(`записей: ${agent.bookings}`);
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
    'Отчёт приходит по понедельникам, если за неделю агенты отвечали клиентам, записывали или получали заявки.',
    `Отключить: ${site}/settings`,
  ]);
  const subjectParts = [`ответов ${answers}`];
  if (bookings > 0) subjectParts.push(`записей ${bookings}`);
  subjectParts.push(`заявок ${total}`);
  if (unanswered > 0) subjectParts.push(`без ответа ${unanswered}`);
  return {
    subject: `Агенты за неделю: ${subjectParts.join(', ')}`,
    text: paragraphs.map((lines) => lines.join('\n')).join('\n\n'),
    html: paragraphs.map((lines) => `<p>${lines.map(escapeHtml).join('<br>')}</p>`).join(''),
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
  /** Отметки «уже отправлено» (`CounterStore` из хранилищ платформы). */
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  users: Pick<UserStore, 'findById'>;
  /** Владелец выключил сводку в настройках. */
  optedOut: (userId: string) => boolean;
  mailer: Mailer;
  siteUrl: () => string;
  now?: () => number;
  log?: (message: string) => void;
  /** Решения, которых нет в сводке: служебный бот-канарейка (ops/canary.ts). */
  skipSolutions?: () => Promise<ReadonlySet<string>>;
}

export interface WeeklyLeadsResult {
  week: string;
  sent: number;
  skipped: number;
  failed: number;
}

interface AgentCounts {
  solutionId: string;
  name: string;
  answers: number;
  bookings: number;
  leads: number;
  unanswered: number;
}

/** Агенты владельцев: ответы, записи, заявки и вопросы без ответа вместе, по решению. */
function byOwner(counts: {
  answers: readonly LeadCount[];
  bookings: readonly BookingCount[];
  leads: readonly LeadCount[];
  unanswered: readonly LeadCount[];
}): Map<string, AgentCounts[]> {
  const owners = new Map<string, Map<string, AgentCounts>>();
  const add = (
    count: Omit<LeadCount, 'solutionName'> & { solutionName?: string },
    field: 'answers' | 'bookings' | 'leads' | 'unanswered',
  ) => {
    const agents = owners.get(count.ownerId) ?? new Map<string, AgentCounts>();
    const agent = agents.get(count.solutionId) ?? {
      solutionId: count.solutionId,
      name: '',
      answers: 0,
      bookings: 0,
      leads: 0,
      unanswered: 0,
    };
    // У записей имени решения нет: имя — из других счётчиков того же решения.
    if (!agent.name && count.solutionName) agent.name = count.solutionName;
    agent[field] += count.count;
    agents.set(count.solutionId, agent);
    owners.set(count.ownerId, agents);
  };
  for (const count of counts.answers) add(count, 'answers');
  for (const count of counts.leads) add(count, 'leads');
  for (const count of counts.unanswered) add(count, 'unanswered');
  for (const count of counts.bookings) add(count, 'bookings');
  return new Map([...owners].map(([ownerId, agents]) => [ownerId, [...agents.values()]]));
}

/**
 * Разослать сводки за только что закончившуюся неделю. Вне окна (понедельник 09:00 — вторник 23:59
 * по UTC+5) и до первой недели — ничего (`null`). Можно вызывать сколько угодно раз: письмо
 * владельцу за неделю — одно.
 */
export async function sendWeeklyLeadSummaries(
  deps: WeeklyLeadsDeps,
): Promise<WeeklyLeadsResult | null> {
  const log = deps.log ?? ((message: string) => console.info(message));
  const week = previousWeek(deps.now?.() ?? Date.now());
  const store = deps.store();
  const claims = deps.claims();
  if (!week.due || !store || !claims || deps.mailer.kind === 'none') return null;

  const result: WeeklyLeadsResult = { week: week.key, sent: 0, skipped: 0, failed: 0 };
  const skip = (await deps.skipSolutions?.()) ?? new Set<string>();
  const kept = <T extends { solutionId: string }>(counts: T[]) =>
    counts.filter((count) => !skip.has(count.solutionId));
  const bookings = deps.bookings?.() ?? null;
  const owners = byOwner({
    answers: kept(await store.answerCountsBetween(week.from, week.to)),
    bookings: bookings ? kept(await bookings.bookingCountsBetween(week.from, week.to)) : [],
    leads: kept(await store.leadCountsBetween(week.from, week.to)),
    unanswered: kept(await store.unansweredCountsBetween(week.from, week.to)),
  });
  for (const [ownerId, counts] of owners) {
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
        site: deps.siteUrl(),
      });
      await deps.mailer.send({ to: user.email, ...letter });
      result.sent += 1;
    } catch (error) {
      // Не ушло — отметку снимаем: следующий обход этой недели попробует снова.
      await claims.release(key).catch(() => undefined);
      result.failed += 1;
      const code = (error as { code?: unknown } | null)?.code;
      log(
        `[leads] сводка за неделю ${week.key} для ${ownerId} не отправлена: ${
          typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error'
        }`,
      );
    }
  }
  if (result.sent || result.failed) {
    log(
      `[leads] сводка за неделю ${week.key}: отправлено ${result.sent}, не отправлено ${result.failed}, пропущено ${result.skipped}`,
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
      if (result && result.failed === 0) doneWeek = result.week;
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

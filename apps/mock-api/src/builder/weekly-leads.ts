/**
 * Сводка заявок за неделю — письмо владельцу по понедельникам (строится в Ketner, без n8n).
 *
 * - Неделя — с понедельника 00:00 по понедельник 00:00 по времени UTC+5 (`WEEKLY_LEADS_UTC_OFFSET_HOURS`).
 *   Письмо за только что закончившуюся неделю уходит с понедельника 09:00 по вторник 23:59 того же
 *   времени; не ушло в понедельник (сервер лежал) — уходит при следующем обходе до конца вторника.
 *   Позже письма за эту неделю нет: старая сводка не приходит, например, в среду после выкладки.
 * - Первая сводка — за неделю 07–13.12.2026, 14.12.2026 (`WEEKLY_LEADS_FIRST_WEEK`); более ранних недель нет.
 * - Только владельцам, у которых за неделю были заявки; в неделю без заявок письма нет.
 * - Отключается в настройках («Письма» → «Сводка заявок за неделю», `NotificationPrefs.weeklyLeads`).
 * - Одно письмо на владельца за неделю, и при нескольких процессах: отметка
 *   `weekly-leads:<userId>:<неделя>` ставится до отправки (`CounterStore.claim`, `ketner_docs`), не
 *   ушло — отметка снимается, следующий обход попробует снова. Старые отметки чистит очистка счётчиков.
 * - Письма уходят по одному (как остальные письма владельцу, services/mailer.ts); адреса `@telegram.invalid`
 *   (вход через Telegram без почты) пропускаются.
 *
 * Всё, что ввёл посетитель (имя, контакт, вопрос), — в одну строку, укорочено и экранировано в HTML.
 */

import type { CounterStore } from '../billing/cost-counters.js';
import type { Mailer } from '../services/mailer.js';
import type { UserStore } from '../store/user-store.js';
import type { BuilderStore, LeadCount } from './store.js';
import type { BotLead } from './types.js';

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
/** Префикс отметок «письмо за неделю ушло» в `ketner_docs` (очистка — billing/cost-counters.ts). */
export const WEEKLY_LEADS_CLAIM_PREFIX = 'weekly-leads:';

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
  count: number;
  leads: BotLead[];
}

export interface WeeklyLetter {
  subject: string;
  text: string;
  html: string;
}

/** Письмо сводки: число по агентам, заявки (имя, контакт, вопрос), ссылки в кабинет. */
export function weeklyLeadsLetter(input: {
  userName?: string;
  week: Pick<WeeklyWindow, 'from' | 'to'>;
  agents: WeeklyAgent[];
  site: string;
}): WeeklyLetter {
  const site = input.site.replace(/\/+$/, '');
  const total = input.agents.reduce((sum, agent) => sum + agent.count, 0);
  const period = `с ${dayLabel(input.week.from)} по ${dayLabel(
    new Date(Date.parse(input.week.to) - DAY).toISOString(),
  )}`;
  const name = input.userName ? oneLine(input.userName, 60) : '';
  // Абзацы: строки абзаца — через перевод строки в тексте и <br> в HTML.
  const paragraphs: string[][] = [
    [`Здравствуйте${name ? `, ${name}` : ''}!`],
    [`За неделю ${period} ваши агенты получили заявок: ${total}.`],
    input.agents.map((agent) => `«${oneLine(agent.name, 80)}» — ${agent.count}`),
  ];
  for (const agent of input.agents) {
    const lines = [`«${oneLine(agent.name, 80)}»:`];
    agent.leads.forEach((lead, index) => {
      const parts = [oneLine(lead.name, 80) || 'Без имени', oneLine(lead.contact, 120)];
      const question = oneLine(lead.question, 200);
      if (question) parts.push(question);
      lines.push(`${index + 1}. ${parts.filter(Boolean).join(' · ')}`);
    });
    const more = agent.count - agent.leads.length;
    const link = `${site}/solutions/${agent.solutionId}`;
    lines.push(more > 0 ? `И ещё ${more} — в кабинете: ${link}` : `Заявки в кабинете: ${link}`);
    paragraphs.push(lines);
  }
  paragraphs.push([
    'Сводка приходит по понедельникам, если за неделю были заявки.',
    `Отключить: ${site}/settings`,
  ]);
  return {
    subject: `Заявки за неделю: ${total}`,
    text: paragraphs.map((lines) => lines.join('\n')).join('\n\n'),
    html: paragraphs.map((lines) => `<p>${lines.map(escapeHtml).join('<br>')}</p>`).join(''),
  };
}

export interface WeeklyLeadsDeps {
  /** Хранилище решений и заявок; нет базы — `null`, обход ничего не делает. */
  store: () => Pick<BuilderStore, 'leadCountsBetween' | 'listLeadsBetween'> | null;
  /** Отметки «уже отправлено» (`CounterStore` из хранилищ платформы). */
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  users: Pick<UserStore, 'findById'>;
  /** Владелец выключил сводку в настройках. */
  optedOut: (userId: string) => boolean;
  mailer: Mailer;
  siteUrl: () => string;
  now?: () => number;
  log?: (message: string) => void;
}

export interface WeeklyLeadsResult {
  week: string;
  sent: number;
  skipped: number;
  failed: number;
}

function byOwner(counts: readonly LeadCount[]): Map<string, LeadCount[]> {
  const owners = new Map<string, LeadCount[]>();
  for (const count of counts) {
    owners.set(count.ownerId, [...(owners.get(count.ownerId) ?? []), count]);
  }
  return owners;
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
  const owners = byOwner(await store.leadCountsBetween(week.from, week.to));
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
      for (const count of [...counts].sort((a, b) => b.count - a.count)) {
        agents.push({
          solutionId: count.solutionId,
          name: count.solutionName,
          count: count.count,
          leads: await store.listLeadsBetween(
            count.solutionId,
            week.from,
            week.to,
            WEEKLY_LEADS_PER_AGENT,
          ),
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

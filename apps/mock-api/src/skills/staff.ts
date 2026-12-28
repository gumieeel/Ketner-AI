/**
 * Сотрудники и поручения (docs/SKILLS_V4.md, раздел 5): сроки, строки поручений, узнавание фразы. Без
 * базы и модели.
 */

import { createHash, randomBytes } from 'node:crypto';
import { fromWallTime, parseDay, wallTime } from '../builder/worker/time.js';
import { escapeHtml } from '../builder/lead-notify.js';
import { dealText } from './deals.js';
import { dayOf, dayText, shiftDay } from './ledger.js';

export const STAFF_NAME_MAX = 80;
export const TASK_TEXT_MAX = 500;
/** Больше людей — уже отдел кадров. */
export const STAFF_MAX = 30;
/** Открытых поручений на бизнес. */
export const TASKS_OPEN_MAX = 200;
export const INVITE_DAYS = 7;
export const STAFF_START = 'staff_';
/** Срок «сегодня» или «завтра» без часа — к концу рабочего дня. */
const DAY_END_HOUR = 18;
const HOUR = 60 * 60_000;
/** В списках: двадцать строк должны поместиться в одно сообщение. */
const LINE_CHARS = 100;

export interface StaffMember {
  id: string;
  name: string;
  /** Подключён ли к боту. */
  joined: boolean;
  /** Ждёт ли ссылка: до какого времени. */
  inviteUntil: string | null;
}

export interface StaffTask {
  id: string;
  staffId: string;
  /** Имя сотрудника. */
  staff: string;
  text: string;
  dueAt: string | null;
  status: 'open' | 'done' | 'cancelled';
  /** Нажал «Не успеваю». */
  trouble: boolean;
  delivered: boolean;
  finishedAt: string | null;
  createdAt: string;
}

export const newSecret = () => randomBytes(24).toString('base64url');
export const secretHash = (secret: string) => createHash('sha256').update(secret).digest('hex');
/** `username` — бот Ketner. */
export const inviteLink = (username: string, secret: string) =>
  `https://t.me/${username}?start=${STAFF_START}${secret}`;

export const staffName = (name: string) => escapeHtml(dealText(name, 40) ?? '');

/** Срок из слов: день и час владельца; `past` — уже прошло. */
export function dueOf(
  said: { date: string | null; time: string | null },
  now: number,
  timeZone: string,
): number | null | 'past' {
  if (!said.date && !said.time) return null;
  const today = dayOf(now, timeZone);
  const date = said.date ?? today;
  const day = parseDay(date);
  if (!day) return 'past';
  const [hour, minute] = (said.time ?? `${DAY_END_HOUR}:00`).split(':').map(Number) as [
    number,
    number,
  ];
  let due = fromWallTime({ ...day, hour, minute }, timeZone);
  // «Сегодня», а рабочий день кончился: тогда до полуночи.
  if (!said.time && date === today && due !== null && due <= now) {
    due = fromWallTime({ ...day, hour: 23, minute: 59 }, timeZone);
  }
  return due === null || due <= now ? 'past' : due;
}

/** Когда следующее сообщение: за час — сотруднику, в срок — владельцу. */
export const remindAt = (due: number | null, now: number): number | null =>
  due === null ? null : due - HOUR > now ? due - HOUR : due;

/** «до 15:00», «до завтра, 15:00», «срок был вчера, 15:00». */
export function dueText(dueAt: string, now: number, timeZone: string): string {
  const at = Date.parse(dueAt);
  const { hour, minute } = wallTime(at, timeZone);
  const time = `${hour}:${String(minute).padStart(2, '0')}`;
  const [day, today] = [dayOf(at, timeZone), dayOf(now, timeZone)];
  if (at <= now) return `срок был ${day === today ? '' : `${dayText(day, today)}, `}${time}`;
  if (day === today) return `до ${time}`;
  if (day === shiftDay(today, 1)) return `до завтра, ${time}`;
  return `до ${dayText(day, today)}, ${time}`;
}

/** Поручение одной строкой, уже экранировано. Целиком (`full`) его видит сотрудник. */
export function taskLine(
  { text, dueAt }: Pick<StaffTask, 'text' | 'dueAt'>,
  now: number,
  timeZone: string,
  full = false,
): string {
  const words = escapeHtml(dealText(text, full ? TASK_TEXT_MAX : LINE_CHARS) ?? '');
  return dueAt ? `${words} — ${dueText(dueAt, now, timeZone)}` : words;
}

export const isLate = ({ dueAt, status }: Pick<StaffTask, 'dueAt' | 'status'>, now: number) =>
  status === 'open' && dueAt !== null && Date.parse(dueAt) <= now;

const TASK_WORDS =
  /сотрудни|поруч(и|ен)|кто (что )?не (с)?делал|что (кто )?не (с)?делано|(?<!\p{L})задач|просроч|staff|employee|task|қызметкер|тапсырма/iu;
/** «Олег, помой витрину», «скажи Дине…»: к кому-то обращаются, пусть его в списке и нет. */
const ADDRESS =
  /^\s*(?:\p{Lu}\p{Ll}{1,20}(?: \p{Lu}\p{Ll}{1,20})?,\s|(?:[Сс]кажи|[Пп]ередай|[Пп]оручи|[Пп]усть|[Tt]ell|[Aa]sk)(?!\p{L}))/u;
/** Падежи имени, русские и казахские. */
const ENDINGS =
  '(?:|[аяеиіыуюйь]|ой|ей|ом|ем|ою|ею|ью|[ғқ]а|[гк]е|[дтн][ыі][ңн]|[дтн][ыі]|[дт][ае]|[дт][ае]н)';

/** О сотрудниках ли фраза: слово о поручениях, обращение или имя своего сотрудника. */
export function aboutStaff(
  message: string,
  members: ReadonlyArray<Pick<StaffMember, 'name'>>,
): boolean {
  if (/^\s*(сделк|запомни)/iu.test(message)) return false;
  if (TASK_WORDS.test(message) || ADDRESS.test(message)) return true;
  const words = message.toLocaleLowerCase('ru').match(/\p{L}+/gu) ?? [];
  return members.some(({ name }) =>
    // И имя, и фамилия: «поручи Киму».
    (name.toLocaleLowerCase('ru').match(/\p{L}{2,}/gu) ?? []).some((part) => {
      const form = new RegExp(`^${part.replace(/[аяйь]$/u, '')}${ENDINGS}$`, 'u');
      return words.some((word) => form.test(word));
    }),
  );
}

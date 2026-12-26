/**
 * «Добавь услугу укладка за 3 000» и «По субботам не работаем» (docs/CORE_V3.md, 5.1): что изменится в
 * настройках записи. Только считает и описывает; сохраняет владелец кнопкой через тот же
 * `WorkerRuntime.save`, что и кабинет.
 */

import {
  WEEKDAYS,
  WORKER_LIMITS,
  workerSettingsBodySchema,
  type Weekday,
  type WorkerSettings,
  type WorkerSettingsBody,
} from '../builder/worker/settings.js';

const DEFAULT_MINUTES = 60;

const CLOSED: Record<Weekday, string> = {
  mon: 'понедельник',
  tue: 'вторник',
  wed: 'среда',
  thu: 'четверг',
  fri: 'пятница',
  sat: 'суббота',
  sun: 'воскресенье',
};

export type SettingsChange =
  | { do: 'service'; name: string; price: string | null; minutes: number | null }
  | { do: 'closed'; days: Weekday[] };

export type PlannedChange =
  /** Простой текст: экранирует вызывающий. */
  | { ok: true; body: WorkerSettingsBody; lines: string[]; button: string }
  | { ok: false; message: string };

const plain = (name: string) => name.trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ');

function newKey(taken: readonly string[]): string {
  for (let n = taken.length + 1; ; n += 1) if (!taken.includes(`s${n}`)) return `s${n}`;
}

const terms = ({ price, minutes }: { price?: string; minutes: number }) =>
  [price ?? 'без цены', `${minutes} минут`].join(', ');

export function planChange(worker: WorkerSettings, change: SettingsChange): PlannedChange {
  // Календарь и таблицу цен пишет только сервер: в тело от владельца они не входят.
  const { calendar: _calendar, catalog: _catalog, ...body } = structuredClone(worker);
  let lines: string[];
  let button: string;
  if (change.do === 'closed') {
    const days = WEEKDAYS.filter((day) => change.days.includes(day) && body.hours[day].length > 0);
    if (days.length === 0) return { ok: false, message: 'Эти дни и так выходные.' };
    for (const day of days) body.hours[day] = [];
    if (WEEKDAYS.every((day) => body.hours[day].length === 0)) {
      return {
        ok: false,
        message: 'Рабочих дней не останется. Чтобы закрыть запись, выключите её.',
      };
    }
    lines = [
      `Выходные каждую неделю: ${days.map((day) => CLOSED[day]).join(', ')}`,
      'Новых записей на эти дни не будет. Уже сделанные останутся.',
    ];
    button = '✅ Да';
  } else {
    const name = change.name.replace(/\s+/g, ' ').trim();
    const price = change.price?.trim() || undefined;
    const same = body.services.filter((item) => plain(item.name) === plain(name));
    if (same.length > 1) {
      return { ok: false, message: 'Таких услуг несколько. Поправьте нужную в настройках.' };
    }
    const [old] = same;
    if (!old && body.services.length >= WORKER_LIMITS.services) {
      return { ok: false, message: `Услуг уже ${WORKER_LIMITS.services}, больше нельзя.` };
    }
    const next = {
      key: old?.key ?? newKey(body.services.map(({ key }) => key)),
      name: old?.name ?? name,
      minutes: change.minutes ?? old?.minutes ?? DEFAULT_MINUTES,
      ...((price ?? old?.price) ? { price: price ?? old?.price } : {}),
    };
    if (old && terms(old) === terms(next)) {
      return { ok: false, message: `Уже есть: ${old.name}, ${terms(old)}.` };
    }
    body.services = old
      ? body.services.map((item) => (item === old ? next : item))
      : [...body.services, next];
    lines = [`Услуга: ${next.name}, ${terms(next)}`, ...(old ? [`Сейчас: ${terms(old)}`] : [])];
    button = old ? '✅ Изменить' : '✅ Добавить';
  }
  const checked = workerSettingsBodySchema.safeParse(body);
  return checked.success
    ? { ok: true, body: checked.data, lines, button }
    : { ok: false, message: 'Не подходит: длительность — от 5 до 480 минут, кратно 5.' };
}

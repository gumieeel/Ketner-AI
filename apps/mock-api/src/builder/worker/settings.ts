/**
 * Настройки агента-работника (docs/AGENT_WORKER_V1.md, раздел 4): поле `worker` в `solutions.bot`.
 * Миграция не нужна, как у `autoCheck`; сервер проверяет настройки этой схемой при записи.
 *
 * Владелец присылает всё, кроме `calendar` и `catalog`: id календаря «Записи Ketner» и выбранную
 * таблицу цен пишет только сервер (таблицу — отдельным запросом после Google Picker).
 */

import { z } from 'zod';

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Время суток «ЧЧ:ММ»; конец рабочего дня может быть «24:00». */
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/** Минуты от полуночи для «ЧЧ:ММ». */
export function clockMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export function isTimeZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(value) || value.length > 64) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const WORKER_LIMITS = {
  services: 30,
  intervalsPerDay: 4,
  serviceName: 120,
  price: 60,
} as const;

const serviceSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  name: z.string().trim().min(1).max(WORKER_LIMITS.serviceName),
  /** Длительность: 5–480 минут, кратно 5. */
  minutes: z
    .number()
    .int()
    .min(5)
    .max(480)
    .refine((value) => value % 5 === 0, 'minutes must be a multiple of 5'),
  price: z.string().trim().min(1).max(WORKER_LIMITS.price).optional(),
});

const intervalSchema = z
  .strictObject({ from: z.string().regex(CLOCK), to: z.string().regex(CLOCK) })
  .refine((value) => value.from !== '24:00' && clockMinutes(value.from) < clockMinutes(value.to), {
    message: 'from must be earlier than to',
  });

const daySchema = z
  .array(intervalSchema)
  .max(WORKER_LIMITS.intervalsPerDay)
  .refine(
    (intervals) => {
      const sorted = [...intervals].sort((a, b) => clockMinutes(a.from) - clockMinutes(b.from));
      return sorted.every(
        (interval, index) =>
          index === 0 || clockMinutes(sorted[index - 1].to) <= clockMinutes(interval.from),
      );
    },
    { message: 'intervals overlap' },
  );

/** Что присылает владелец (без `calendar`). */
export const workerSettingsBodySchema = z
  .strictObject({
    enabled: z.boolean(),
    timeZone: z.string().refine(isTimeZone, 'unknown time zone'),
    services: z.array(serviceSchema).max(WORKER_LIMITS.services),
    hours: z.strictObject({
      mon: daySchema,
      tue: daySchema,
      wed: daySchema,
      thu: daySchema,
      fri: daySchema,
      sat: daySchema,
      sun: daySchema,
    }),
    slotStepMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]),
    bufferMinutes: z.number().int().min(0).max(60),
    minLeadHours: z.number().int().min(0).max(72),
    horizonDays: z.number().int().min(1).max(60),
    perCustomerActive: z.number().int().min(1).max(3),
    /** Просить телефон и в Telegram и WhatsApp (на сайте контакт нужен всегда, 5.2). */
    requirePhone: z.boolean(),
    confirm: z.strictObject({
      create: z.enum(['auto', 'owner']),
      change: z.enum(['auto', 'owner', 'auto_before']),
      changeBeforeHours: z.number().int().min(1).max(168),
      autoPerDay: z.number().int().min(1).max(100),
    }),
    reminders: z.strictObject({ enabled: z.boolean(), hour: z.number().int().min(9).max(20) }),
  })
  .refine(
    (value) => new Set(value.services.map((service) => service.key)).size === value.services.length,
    {
      message: 'service keys repeat',
      path: ['services'],
    },
  );

export type WorkerSettingsBody = z.infer<typeof workerSettingsBodySchema>;

/** Колонка таблицы цен: номер от 0 (A) до 9 (J). */
const columnSchema = z.number().int().min(0).max(9);

/** id файла Google, выбранного в Picker. */
export const catalogFileIdSchema = z.string().regex(/^[A-Za-z0-9_-]{10,200}$/);

/** Таблица цен и наличия (docs/AGENT_WORKER_V1.md, 3.2 и 5.4): что выбрал владелец. */
export const catalogSettingsSchema = z
  .strictObject({
    fileId: catalogFileIdSchema,
    sheet: z.string().trim().min(1).max(100),
    columns: z.strictObject({
      name: columnSchema,
      price: columnSchema.optional(),
      stock: columnSchema.optional(),
      unit: columnSchema.optional(),
    }),
  })
  .refine(
    (value) => {
      const used = Object.values(value.columns).filter((column) => column !== undefined);
      return new Set(used).size === used.length;
    },
    { message: 'columns repeat', path: ['columns'] },
  );

export type CatalogSettingsBody = z.infer<typeof catalogSettingsSchema>;

export interface WorkerSettings extends WorkerSettingsBody {
  /** Календарь «Записи Ketner»: создаёт и пишет сервер. */
  calendar?: { id: string };
  /** Таблица цен и наличия: пишет сервер после проверки доступа к файлу. */
  catalog?: CatalogSettingsBody & { title: string };
}

/** Схема хранимых настроек: то же плюс id календаря и таблица цен. */
export const storedWorkerSettingsSchema = z.intersection(
  workerSettingsBodySchema,
  z.object({
    calendar: z.strictObject({ id: z.string().min(1).max(200) }).optional(),
    catalog: z
      .intersection(catalogSettingsSchema, z.object({ title: z.string().max(200) }))
      .optional(),
  }),
);

/** Настройки нового агента-работника: решения владельца из раздела 14 (auto, auto_before 24 ч). */
export function defaultWorkerSettings(timeZone = 'Europe/Moscow'): WorkerSettings {
  const workday = [{ from: '10:00', to: '19:00' }];
  return {
    enabled: false,
    timeZone,
    services: [],
    hours: {
      mon: workday,
      tue: workday,
      wed: workday,
      thu: workday,
      fri: workday,
      sat: [],
      sun: [],
    },
    slotStepMinutes: 30,
    bufferMinutes: 0,
    minLeadHours: 2,
    horizonDays: 30,
    perCustomerActive: 2,
    requirePhone: false,
    confirm: { create: 'auto', change: 'auto_before', changeBeforeHours: 24, autoPerDay: 20 },
    reminders: { enabled: false, hour: 18 },
  };
}

/** Хранимые настройки или null, если поле испорчено (агент-работник тогда выключен). */
export function readWorkerSettings(value: unknown): WorkerSettings | null {
  if (value === undefined || value === null) return null;
  const parsed = storedWorkerSettingsSchema.safeParse(value);
  return parsed.success ? (parsed.data as WorkerSettings) : null;
}

/** Есть ли хоть одно рабочее окно в неделе. */
export function hasWorkingHours(settings: Pick<WorkerSettings, 'hours'>): boolean {
  return WEEKDAYS.some((day) => settings.hours[day].length > 0);
}

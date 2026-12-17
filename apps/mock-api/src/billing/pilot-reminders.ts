/**
 * Напоминания владельцу о пилотах (очередь L, docs/PILOTS.md): тариф с датой окончания.
 *
 * - **За 3 дня:** «пилот такого-то заканчивается через N дн.» — один раз на дату окончания. Ставится,
 *   когда до конца осталось не больше 3 суток.
 * - **Закончился:** «пилот закончился, аккаунт без тарифа» — один раз, в первые 7 дней после конца.
 *   Старые пилоты (сервер лежал неделю) не напоминают задним числом.
 *
 * Отметка `pilot-reminder:<id>:<дата>` / `pilot-ended:<id>:<дата>` в счётчиках платформы ставится
 * до отправки (второй процесс или перезапуск не повторит), не ушло — снимается. Новая дата окончания
 * (продлили) — новые отметки, новое напоминание. Текст — HTML для бота Ketner: почта и имя
 * экранируются.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import { pilotEndMs, type AccountTiers } from './account-tiers.js';

const DAY_MS = 24 * 60 * 60_000;
/** За сколько суток до конца напоминать. */
export const PILOT_REMIND_DAYS = 3;
/** Сколько суток после конца ещё сообщать «закончился». */
const ENDED_NOTICE_DAYS = 7;
const SWEEP_MS = 60 * 60_000;

const TIER_NAMES: Record<string, string> = {
  start: 'Start',
  growth: 'Growth',
  business: 'Business',
  scale: 'Scale',
};

export interface PilotReminderDeps {
  /** `subscriptionTierOf` — тариф после пилота (оплаченная подписка); без него — «без тарифа». */
  tiers: Pick<AccountTiers, 'pilots'> & Partial<Pick<AccountTiers, 'subscriptionTierOf'>>;
  users: { findById(id: string): { email: string; name?: string | null } | null | undefined };
  /** Сообщение администраторам (бот Ketner, HTML). */
  send: (html: string) => Promise<void>;
  claim: (key: string) => Promise<boolean>;
  release: (key: string) => Promise<void>;
  now?: () => number;
}

/** Дата для текста: «20.12.2026». */
function shortDate(endsAt: string): string {
  const [year, month, day] = endsAt.split('-');
  return `${day}.${month}.${year}`;
}

function who(deps: PilotReminderDeps, userId: string): string {
  const user = deps.users.findById(userId);
  if (!user) return `аккаунт ${escapeHtml(userId)}`;
  const name = user.name?.trim();
  return name
    ? `${escapeHtml(name.slice(0, 80))} (${escapeHtml(user.email)})`
    : escapeHtml(user.email);
}

/** Один обход: что отправлено (для тестов и лога). */
export async function sendPilotReminders(deps: PilotReminderDeps): Promise<string[]> {
  const now = (deps.now ?? Date.now)();
  const sent: string[] = [];
  for (const pilot of deps.tiers.pilots()) {
    const end = pilotEndMs(pilot.endsAt!);
    if (end === null) continue;
    const left = end - now;
    let key: string;
    let text: string;
    const tier = TIER_NAMES[pilot.tier] ?? pilot.tier;
    if (left > 0 && left <= PILOT_REMIND_DAYS * DAY_MS) {
      const days = Math.ceil(left / DAY_MS);
      key = `pilot-reminder:${pilot.id}:${pilot.endsAt}`;
      text = `⏳ <b>Пилот заканчивается</b>\n${who(deps, pilot.id)} — тариф ${tier} до ${shortDate(pilot.endsAt!)} включительно (осталось ${days} дн.).\nПродлить или снять дату: /admin → «Пилоты».`;
    } else if (left <= 0 && -left < ENDED_NOTICE_DAYS * DAY_MS) {
      key = `pilot-ended:${pilot.id}:${pilot.endsAt}`;
      const after = deps.tiers.subscriptionTierOf?.(pilot.id) ?? null;
      const rest = after
        ? `Теперь действует тариф ${TIER_NAMES[after] ?? after} по оплаченной подписке.`
        : 'Теперь аккаунт без тарифа.';
      text = `⌛ <b>Пилот закончился</b>\n${who(deps, pilot.id)} — тариф ${tier} действовал до ${shortDate(pilot.endsAt!)}. ${rest}\nПродлить: /admin → «Пилоты».`;
    } else {
      continue;
    }
    if (!(await deps.claim(key))) continue;
    try {
      await deps.send(text);
      sent.push(key);
    } catch (error) {
      await deps.release(key).catch(() => undefined);
      console.warn(
        `[pilots] напоминание не отправлено: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return sent;
}

/** Обход раз в час; первый — через минуту после запуска. */
export function startPilotReminders(deps: () => PilotReminderDeps | null): void {
  const run = async () => {
    const ready = deps();
    if (!ready) return;
    try {
      await sendPilotReminders(ready);
    } catch (error) {
      console.warn(
        `[pilots] обход не прошёл: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  setTimeout(() => void run(), 60_000).unref();
  setInterval(() => void run(), SWEEP_MS).unref();
}

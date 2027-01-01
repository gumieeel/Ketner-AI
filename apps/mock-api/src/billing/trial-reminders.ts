/**
 * Сообщения о пробном периоде (billing/trials.ts): за два дня до конца и когда он закончился. Идут туда
 * же, куда остальные сообщения владельцу: в Telegram, а если он не привязан — письмом.
 *
 * Каждое — один раз: отметка в счётчиках ставится до отправки, не ушло — снимается. Тариф уже выбран —
 * не пишем. Сервер лежал — «закончился» шлём только в первые трое суток: позже это уже не новость.
 */

import type { AccountTrial } from './trials.js';

const DAY_MS = 24 * 60 * 60_000;
export const TRIAL_REMIND_DAYS = 2;
const ENDED_NOTICE_DAYS = 3;
const SWEEP_MS = 30 * 60_000;

export interface TrialReminderDeps {
  trials: () => AccountTrial[];
  paidTierOf: (userId: string) => unknown;
  tellOwner: (userId: string, subject: string, text: string) => Promise<boolean>;
  claims: () => {
    claim: (key: string) => Promise<boolean>;
    release: (key: string) => Promise<void>;
  } | null;
  siteUrl: () => string;
  now?: () => number;
}

const KEPT =
  'Клиенты, сделки, записи и документы остаются у вас: их можно открыть, скачать и удалить.';

export function trialMessage(
  kind: 'ending' | 'ended',
  siteUrl: string,
): { subject: string; text: string } {
  const link = `${siteUrl}/settings/billing`;
  return kind === 'ending'
    ? {
        subject: 'Пробный период закончится через два дня',
        text: `Чтобы всё работало дальше, выберите тариф: ${link}\nБез тарифа агент перестанет отвечать и будет только принимать заявки. ${KEPT}\nСам пробный период в платный не превращается, списаний не будет.`,
      }
    : {
        subject: 'Пробный период закончился',
        text: `${KEPT}\nАгент сейчас только принимает заявки. Чтобы он снова отвечал, выберите тариф: ${link}`,
      };
}

/** Один обход: какие сообщения ушли (для тестов). */
export async function sendTrialReminders(deps: TrialReminderDeps): Promise<string[]> {
  const claims = deps.claims();
  if (!claims) return [];
  const now = (deps.now ?? Date.now)();
  const sent: string[] = [];
  for (const trial of deps.trials()) {
    const left = Date.parse(trial.endsAt) - now;
    const kind =
      left > 0 && left <= TRIAL_REMIND_DAYS * DAY_MS
        ? ('ending' as const)
        : left <= 0 && -left < ENDED_NOTICE_DAYS * DAY_MS
          ? ('ended' as const)
          : null;
    if (!kind || deps.paidTierOf(trial.id)) continue;
    const key = `trial-${kind}:${trial.id}`;
    if (!(await claims.claim(key))) continue;
    const { subject, text } = trialMessage(kind, deps.siteUrl());
    if (await deps.tellOwner(trial.id, subject, text).catch(() => false)) sent.push(key);
    else await claims.release(key);
  }
  return sent;
}

/** Обход раз в полчаса; первый — через полторы минуты после запуска. */
export function startTrialReminders(deps: TrialReminderDeps): void {
  const run = () =>
    void sendTrialReminders(deps).catch((error: unknown) =>
      console.warn(
        `[trials] обход не прошёл: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  setTimeout(run, 90_000).unref();
  setInterval(run, SWEEP_MS).unref();
}

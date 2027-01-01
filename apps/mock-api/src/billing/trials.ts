/**
 * Пробный период тарифа (решение владельца 01.01.2027: «пробный период на CRM и вообще на всё, 7 дней,
 * потом платно»; docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 9).
 *
 * - Один раз на аккаунт, начинается кнопкой, а не при регистрации: дни не сгорают, пока человек
 *   только смотрит. Карта не нужна, сам ни во что платный не превращается.
 * - Открывает то же, что тариф Start: `AccountTiers.tierOf` отвечает `start`, и все проверки тарифа
 *   работают без отдельных условий. Тариф от администратора и подписка сильнее.
 * - Через семь суток `tierOf` снова «без тарифа» — так же, как после пилота или подписки: созданное
 *   остаётся, новое на тарифе.
 * - Модели в пробный период платит сервис, поэтому пределы как у бесплатных: создание и проверка — из
 *   бесплатного лимита, расход — в общем пуле аккаунтов без тарифа (`paidTierOf`), анализы — до
 *   `TRIAL_ANALYSIS_BUDGET_USD`.
 *
 * Документ — в `ketner_docs` (пространство `account_trials`), миграции нет. Запись ждёт Postgres.
 */

import { fileURLToPath } from 'node:url';
import { isDisposableEmail } from '../discovery/limits.js';
import type { AccountErasure } from '../platform/account-erasure.js';
import { DocStore } from '../store/doc-store.js';
import { SUBSCRIPTION_TRIAL_DAYS, TRIAL_TIER, type TierId } from '../services/tiers.js';

const DAY_MS = 24 * 60 * 60_000;

export interface AccountTrial {
  /** id аккаунта. */
  id: string;
  startedAt: string;
  /** Ровно через семь суток после начала (ISO). */
  endsAt: string;
}

export class AccountTrials {
  constructor(
    readonly store: DocStore<AccountTrial>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get(userId: string): AccountTrial | null {
    return this.store.get(userId) ?? null;
  }

  all(): AccountTrial[] {
    return this.store.all();
  }

  active(trial: AccountTrial): boolean {
    return this.now().getTime() < Date.parse(trial.endsAt);
  }

  tierOf(userId: string): TierId | null {
    const trial = this.get(userId);
    return trial && this.active(trial) ? TRIAL_TIER : null;
  }

  /** Начать. Второй раз — прежний период без изменений: продлить его повторным нажатием нельзя. */
  async start(userId: string): Promise<{ trial: AccountTrial; created: boolean }> {
    const existing = this.get(userId);
    if (existing) return { trial: existing, created: false };
    const at = this.now();
    const trial = await this.store.putDurable({
      id: userId,
      startedAt: at.toISOString(),
      endsAt: new Date(at.getTime() + SUBSCRIPTION_TRIAL_DAYS * DAY_MS).toISOString(),
    });
    return { trial, created: true };
  }
}

/** Рабочее хранилище: файл на диске плюс зеркало в Postgres (db/sync.ts). */
export const accountTrialStore = new DocStore<AccountTrial>(
  'account_trials',
  process.env.ACCOUNT_TRIAL_STORE_FILE ??
    fileURLToPath(new URL('../../data/account-trials.json', import.meta.url)),
);

export const accountTrials = new AccountTrials(accountTrialStore);

// ─── Кому доступен ────────────────────────────────────────────────────────────

/**
 * - `available` — можно начать;
 * - `active` — идёт;
 * - `ended` — был и закончился, тарифа нет;
 * - `has_plan` — тариф уже есть, пробовать нечего;
 * - `unavailable` — тариф или подписка уже были, либо почта одноразовая или повторяет чужую.
 */
export type TrialState = 'available' | 'active' | 'ended' | 'has_plan' | 'unavailable';

export interface TrialView {
  state: TrialState;
  days: number;
  tier: TierId;
  startedAt: string | null;
  endsAt: string | null;
  /** Сколько суток осталось, неполные — за целые; 0 — не идёт. */
  daysLeft: number;
}

/**
 * Одна почта — один пробный период: метка после «+» не делает почту новой, а в Gmail ничего не значат
 * и точки.
 */
export function mailboxKey(email: string): string {
  const [name = '', domain = ''] = email.trim().toLowerCase().split('@');
  const box = name.split('+')[0]!;
  const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
  return gmail ? `${box.replace(/\./g, '')}@gmail.com` : `${box}@${domain}`;
}

export interface TrialDeskDeps {
  trials: AccountTrials;
  tiers: {
    paidTierOf: (userId: string) => TierId | null;
    /** Тариф от администратора, в том числе закончившийся пилот. */
    get: (userId: string) => unknown;
    paidSubscriptions: (userId: string) => ReadonlyArray<{ status: string }>;
  };
  users: { findById: (id: string) => { email: string } | null | undefined };
  /** Начат новый пробный период: строка администратору. Сбой не мешает человеку. */
  onStarted?: (userId: string, trial: AccountTrial) => Promise<void>;
  now?: () => number;
}

/** Подписка, по которой тариф так и не начался: оплату не закончили. */
const NEVER_STARTED: ReadonlySet<string> = new Set(['pending', 'failed']);

export class TrialDesk {
  private readonly starting = new Map<string, Promise<TrialView>>();

  constructor(private readonly deps: TrialDeskDeps) {}

  view(userId: string): TrialView {
    const trial = this.deps.trials.get(userId);
    const running = trial !== null && this.deps.trials.active(trial);
    const left = trial ? Date.parse(trial.endsAt) - (this.deps.now ?? Date.now)() : 0;
    return {
      state: this.state(userId, trial, running),
      days: SUBSCRIPTION_TRIAL_DAYS,
      tier: TRIAL_TIER,
      startedAt: trial?.startedAt ?? null,
      endsAt: trial?.endsAt ?? null,
      daysLeft: running ? Math.max(1, Math.ceil(left / DAY_MS)) : 0,
    };
  }

  available(userId: string): boolean {
    return this.view(userId).state === 'available';
  }

  /** Начать: `null` — этому аккаунту нельзя. Двойное нажатие получает тот же период. */
  async start(userId: string): Promise<TrialView | null> {
    const pending = this.starting.get(userId);
    if (pending) return pending;
    const before = this.view(userId);
    if (before.state === 'active') return before;
    if (before.state !== 'available') return null;
    const job = this.deps.trials.start(userId).then(({ trial, created }) => {
      if (created) void this.deps.onStarted?.(userId, trial).catch(() => undefined);
      return this.view(userId);
    });
    this.starting.set(userId, job);
    try {
      return await job;
    } finally {
      this.starting.delete(userId);
    }
  }

  private state(userId: string, trial: AccountTrial | null, running: boolean): TrialState {
    const { tiers, users, trials } = this.deps;
    if (tiers.paidTierOf(userId)) return 'has_plan';
    if (trial) return running ? 'active' : 'ended';
    if (tiers.get(userId)) return 'unavailable';
    if (tiers.paidSubscriptions(userId).some(({ status }) => !NEVER_STARTED.has(status)))
      return 'unavailable';
    const email = users.findById(userId)?.email;
    if (!email || isDisposableEmail(email)) return 'unavailable';
    const key = mailboxKey(email);
    const taken = trials.all().some(({ id }) => {
      const other = users.findById(id)?.email;
      return other !== undefined && mailboxKey(other) === key;
    });
    return taken ? 'unavailable' : 'available';
  }
}

/** Удаление аккаунта: отметка о пробном периоде. */
export const TRIAL_ERASURE_STEP = 'account_trial';

export function registerTrialErasure(
  registry: AccountErasure,
  store: DocStore<AccountTrial>,
): void {
  const what = 'пробный период (account_trials)';
  registry.register({
    name: TRIAL_ERASURE_STEP,
    preview: (userId) => [{ what, count: store.get(userId) ? 1 : 0 }],
    async erase(userId) {
      const removed = store.get(userId) ? await store.removeDurable(userId) : false;
      return { items: [{ what, count: removed ? 1 : 0 }] };
    },
  });
}

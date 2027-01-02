/**
 * Оповещения из продакшена (docs/OPS_ALERTS.md, очередь A): сигналы о поломках сервиса уходят
 * владельцу Ketner сообщением бота в Telegram — с ограничением частоты и без повторов.
 *
 * Сигналы двух видов:
 * - события, о которых сообщает код сервера: ответы 5xx, итог миграций при старте, ответы ботов,
 *   отзыв доступа Google;
 * - замеры фоновой проверки (ops/runtime.ts, раз в 5 минут): n8n, окончательные сбои журнала
 *   доставок, остаток на ключах OpenRouter, расход на модели за сутки (docs/COST_GUARD.md).
 *
 * Повторы: одно оповещение на сигнал (и предмет — аккаунт, ключ) за окно (час или сутки). Отметка
 * ставится в общем хранилище счётчиков (`CounterStore.claim`, в Postgres переживает перезапуск);
 * не отправилось — отметка снимается. Сверх `MAX_ALERTS_PER_HOUR` за час — одно сообщение «слишком
 * много», остальное — только в лог.
 *
 * В тексте нет данных клиентов: виды, коды и числа; id аккаунта — только у отзыва Google (иначе не
 * найти, у кого). Текст экранируется для HTML Telegram.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import { CANARY_PROBLEM_TEXT, type CanaryResult } from './canary.js';
import type { ModelHealth } from './models.js';

export type OpsSignalKind =
  | 'http_5xx'
  | 'migrations'
  | 'n8n'
  | 'deliveries'
  | 'google_revoked'
  | 'bot_replies'
  | 'openrouter'
  | 'model_spend'
  | 'canary'
  | 'payments'
  | 'mailboxes'
  | 'models';

export const OPS_SIGNALS: readonly OpsSignalKind[] = [
  'migrations',
  'http_5xx',
  'bot_replies',
  'n8n',
  'deliveries',
  'google_revoked',
  'openrouter',
  'model_spend',
  'canary',
  'payments',
  'mailboxes',
  'models',
];

/** Состояние сигнала для страницы «Состояние» (A2). */
export interface OpsSignalStatus {
  kind: OpsSignalKind;
  /** `unknown` — замера ещё не было или источник не настроен. */
  state: 'ok' | 'alert' | 'unknown';
  /** Короткое описание последнего замера, без данных клиентов. */
  summary: string;
  /** Когда был последний замер или событие (ISO). */
  at: string | null;
  /** Когда ушло последнее оповещение (ISO). */
  lastAlertAt: string | null;
}

export const OPS_THRESHOLDS = {
  /** 5xx (кроме закрытых возможностей) за 5 минут. */
  http5xxCount: 10,
  http5xxWindowMs: 5 * 60_000,
  /** Ответы ботов за 30 минут: ошибок не меньше стольких и не меньше этой доли. */
  botErrorCount: 5,
  botErrorShare: 0.2,
  botWindowMs: 30 * 60_000,
  /** Окончательных сбоев журнала доставок за час. */
  deliveryFailures: 3,
  /** Подряд неудачных проверок n8n (раз в 5 минут) до оповещения. */
  n8nDownProbes: 2,
  /** Остаток ключа сервиса, $. Ключ проверок «ketner-evals» на сервере не держим: его смотрят скрипты eval. */
  serviceKeyMinUsd: 5,
} as const;

export const MAX_ALERTS_PER_HOUR = 12;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** 5xx, которые не поломка: закрытая возможность или не настроенная интеграция. */
const EXPECTED_5XX_CODES = new Set(['feature_unavailable', 'not_configured']);

export interface OpsMonitorDeps {
  now?: () => number;
  /** Отправка владельцу (бот Ketner). Нет — монитор только считает (тесты, локальный запуск). */
  send?: (text: string) => Promise<void>;
  /** Отметка «уже отправлено» в общем хранилище; нет — в памяти. */
  claim?: (key: string) => Promise<boolean>;
  release?: (key: string) => Promise<void>;
  log?: (message: string) => void;
}

/** Убирает из текста ошибок то, что похоже на адрес с учётными данными. */
export function redactSecrets(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s@/]*@[^\s]*/gi, '[адрес скрыт]')
    .replace(/\b(sk-[a-z0-9-]{6,}|Bearer\s+\S+)/gi, '[ключ скрыт]');
}

const clip = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max)}…` : text);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Расход на модели за сутки (docs/COST_GUARD.md): аварийный общий предел и пул без тарифа. */
export interface ModelSpend {
  spentUsd: number;
  limitUsd: number;
  free?: { spentUsd: number; limitUsd: number };
}

export class OpsMonitor {
  private deps: OpsMonitorDeps;
  private readonly memoryClaims = new Set<string>();
  private readonly statuses = new Map<OpsSignalKind, OpsSignalStatus>();
  private readonly lastAlert = new Map<OpsSignalKind, number>();
  private http5xx: number[] = [];
  private replies: { at: number; ok: boolean; code: string | null }[] = [];
  private n8nDown = 0;
  private n8nAlerted = false;
  private canaryFailures = 0;
  private canaryAlerted = false;
  private sentAt: number[] = [];
  private overflowNoticeHour: number | null = null;

  constructor(deps: OpsMonitorDeps = {}) {
    this.deps = deps;
  }

  /** Подключить отправку и хранилище отметок (server.ts, после старта). */
  configure(deps: OpsMonitorDeps): void {
    this.deps = { ...this.deps, ...deps };
  }

  get enabled(): boolean {
    return Boolean(this.deps.send);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  status(): OpsSignalStatus[] {
    return OPS_SIGNALS.map(
      (kind) =>
        this.statuses.get(kind) ?? {
          kind,
          state: 'unknown',
          summary: '',
          at: null,
          lastAlertAt: iso(this.lastAlert.get(kind) ?? null),
        },
    );
  }

  private record(kind: OpsSignalKind, state: OpsSignalStatus['state'], summary: string): void {
    this.statuses.set(kind, {
      kind,
      state,
      summary,
      at: iso(this.now()),
      lastAlertAt: iso(this.lastAlert.get(kind) ?? null),
    });
  }

  // --- события -------------------------------------------------------------------------------

  /** Ответ сервера (middleware). `code` — код ошибки из тела ответа, если есть. */
  async httpResponse(status: number, code?: string | null): Promise<void> {
    if (status < 500 || (code && EXPECTED_5XX_CODES.has(code))) return;
    const now = this.now();
    this.http5xx = this.http5xx.filter((at) => now - at < OPS_THRESHOLDS.http5xxWindowMs);
    this.http5xx.push(now);
    const count = this.http5xx.length;
    const over = count >= OPS_THRESHOLDS.http5xxCount;
    this.record('http_5xx', over ? 'alert' : 'ok', `ответов 5xx за 5 минут: ${count}`);
    if (over) {
      await this.alert(
        'http_5xx',
        '',
        HOUR,
        `Всплеск ошибок сервера: ${count} ответов 5xx за 5 минут.`,
      );
    }
  }

  /** Итог базы и миграций при старте (server.ts после initDatabaseSync). */
  async migrationsAtBoot(result: {
    database: boolean;
    status: 'not_run' | 'applied' | 'failed' | string;
    error?: string;
  }): Promise<void> {
    if (!result.database) {
      this.record('migrations', 'alert', 'база недоступна при старте');
      await this.alert(
        'migrations',
        'database',
        HOUR,
        'При старте сервера база недоступна: сервер работает без неё.',
      );
      return;
    }
    if (result.status === 'failed') {
      const error = clip(redactSecrets(result.error ?? 'без текста'));
      this.record('migrations', 'alert', `миграции не применены: ${error}`);
      await this.alert(
        'migrations',
        'failed',
        HOUR,
        `Миграции при старте не применены. Возможности на новых таблицах закрыты. Ошибка: ${error}`,
      );
      return;
    }
    this.record('migrations', 'ok', `миграции: ${result.status}`);
  }

  /** Ответ бота клиенту: удался или ошибка (пустой ответ, сбой модели). Пробы владельца не идут. */
  async replyOutcome(ok: boolean, code?: string | null): Promise<void> {
    const now = this.now();
    this.replies = this.replies.filter((item) => now - item.at < OPS_THRESHOLDS.botWindowMs);
    this.replies.push({ at: now, ok, code: ok ? null : (code ?? 'error') });
    const errors = this.replies.filter((item) => !item.ok);
    const share = errors.length / this.replies.length;
    const over =
      errors.length >= OPS_THRESHOLDS.botErrorCount && share >= OPS_THRESHOLDS.botErrorShare;
    const summary = `ошибок ответов за 30 минут: ${errors.length} из ${this.replies.length}`;
    this.record('bot_replies', over ? 'alert' : 'ok', summary);
    if (!over) return;
    const codes = new Map<string, number>();
    for (const item of errors) codes.set(item.code!, (codes.get(item.code!) ?? 0) + 1);
    const list = [...codes].map(([name, count]) => `${name} — ${count}`).join(', ');
    await this.alert(
      'bot_replies',
      '',
      HOUR,
      `Боты отвечают с ошибками: ${errors.length} из ${this.replies.length} за 30 минут (${Math.round(share * 100)}%). Коды: ${list}.`,
    );
  }

  /** Доступ Google аккаунта отозван (переход в `reconnect_required`). */
  async googleRevoked(userId: string, source: 'sheets' | 'templates', code: string): Promise<void> {
    const label = source === 'sheets' ? 'Google Таблица' : 'Google шаблоны';
    this.record('google_revoked', 'alert', `${label}: аккаунт ${userId}, ${code}`);
    await this.alert(
      'google_revoked',
      `${source}:${userId}`,
      DAY,
      `${label}: доступ Google отозван у аккаунта ${userId} (${code}). Владельцу аккаунта ушло уведомление; доставка ждёт переподключения.`,
    );
  }

  /**
   * Оплата (docs/PAYMENTS_CORE.md, раздел 7): итог проверки настроек при старте и события вебхука,
   * о которых должен знать администратор. Без данных клиентов — виды, коды, id аккаунта у двойной
   * подписки (иначе не найти, кому вернуть деньги).
   */
  async payments(
    report:
      | { kind: 'setup'; mode: string; enabled: boolean; problems: string[]; durable: boolean }
      | { kind: 'invalid_signature' }
      | { kind: 'not_durable' }
      | { kind: 'unmatched'; type: string }
      | { kind: 'double_access'; userId: string; count: number },
  ): Promise<void> {
    switch (report.kind) {
      case 'setup': {
        if (report.mode === 'off') {
          this.record('payments', 'unknown', 'оплата выключена (PAYMENTS=off)');
          return;
        }
        if (!report.enabled || !report.durable) {
          const why = !report.enabled
            ? report.problems.join('; ')
            : 'журнал оплат не подключён к Postgres — вебхуки отвечают 503';
          this.record('payments', 'alert', `${report.mode}: оплата не работает — ${why}`);
          await this.alert(
            'payments',
            'setup',
            DAY,
            `Оплата (${report.mode}) не включилась: ${why}.`,
          );
          return;
        }
        this.record('payments', 'ok', `оплата включена: ${report.mode}`);
        return;
      }
      case 'not_durable':
        this.record('payments', 'alert', 'вебхук отклонён: журнал оплат не в Postgres (503)');
        await this.alert(
          'payments',
          'not_durable',
          HOUR,
          'Вебхук оплаты отклонён (503): журнал оплат не подключён к Postgres. Dodo повторит событие.',
        );
        return;
      case 'invalid_signature':
        this.record('payments', 'alert', 'вебхук с неверной подписью (401)');
        await this.alert(
          'payments',
          'signature',
          HOUR,
          'Вебхук оплаты с неверной подписью отклонён (401). Если это повторяется — проверьте DODO_WEBHOOK_SECRET.',
        );
        return;
      case 'unmatched':
        this.record('payments', 'alert', `событие оплаты без аккаунта: ${report.type}`);
        await this.alert(
          'payments',
          'unmatched',
          HOUR,
          `Событие оплаты ${report.type} не сопоставлено с аккаунтом (unmatched). Посмотрите payment_events.`,
        );
        return;
      case 'double_access':
        this.record('payments', 'alert', `две подписки с доступом: аккаунт ${report.userId}`);
        await this.alert(
          'payments',
          `double:${report.userId}`,
          DAY,
          `У аккаунта ${report.userId} подписок с доступом: ${report.count}. Отмените лишнюю и верните деньги в кабинете Dodo.`,
        );
        return;
    }
  }

  // --- замеры фоновой проверки ---------------------------------------------------------------

  /** Проверка n8n: `null` — n8n не используется (шаблоны выполняет сам Ketner). */
  async n8nProbe(up: boolean | null): Promise<void> {
    if (up === null) {
      this.record('n8n', 'unknown', 'n8n не используется');
      return;
    }
    if (up) {
      this.n8nDown = 0;
      this.record('n8n', 'ok', 'n8n доступен');
      if (this.n8nAlerted) {
        this.n8nAlerted = false;
        await this.send('n8n', 'n8n снова доступен, запуски шаблонов продолжаются.');
      }
      return;
    }
    this.n8nDown += 1;
    const minutes = this.n8nDown * 5;
    const over = this.n8nDown >= OPS_THRESHOLDS.n8nDownProbes;
    this.record('n8n', over ? 'alert' : 'ok', `n8n не отвечает (проверок подряд: ${this.n8nDown})`);
    if (
      over &&
      (await this.alert(
        'n8n',
        '',
        6 * HOUR,
        `n8n недоступен около ${minutes} минут. Запуски шаблонов ждут, попытки не тратятся.`,
      ))
    ) {
      this.n8nAlerted = true;
    }
  }

  /**
   * Прогон канарейки (ops/canary.ts): `null` — бот-канарейка не задан. Служебные метки в ответе —
   * оповещение сразу (это ошибка кода, а не случайность модели); остальное — со второго неудачного
   * прогона подряд (около 30 минут), чтобы единичный сбой бесплатной модели не будил.
   */
  async canary(result: CanaryResult | null): Promise<void> {
    if (!result) {
      this.record('canary', 'unknown', 'бот-канарейка не задан (CANARY_BOT_SLUG)');
      return;
    }
    if (result.ok) {
      this.canaryFailures = 0;
      this.record('canary', 'ok', `ответы верные, ${Math.round(result.ms / 1000)} с`);
      if (this.canaryAlerted) {
        this.canaryAlerted = false;
        await this.send('canary', 'Канарейка снова отвечает верно.');
      }
      return;
    }
    this.canaryFailures += 1;
    const what = `${CANARY_PROBLEM_TEXT[result.problem]} (вопрос: ${result.question}; ${result.detail})`;
    const over = result.problem === 'markers' || this.canaryFailures >= 2;
    this.record(
      'canary',
      over ? 'alert' : 'ok',
      `неудачных прогонов подряд: ${this.canaryFailures} — ${what}`,
    );
    if (
      over &&
      (await this.alert(
        'canary',
        '',
        6 * HOUR,
        `Канарейка: ${what}. Неудачных прогонов подряд: ${this.canaryFailures}.`,
      ))
    ) {
      this.canaryAlerted = true;
    }
  }

  /**
   * Подключённые ящики владельцев, которые не читаются больше суток, — коды последних сбоев
   * (`null` — почта выключена или нет базы). Неверный пароль сюда не попадает: о нём пишут владельцу.
   */
  async mailboxes(codes: readonly (string | null)[] | null): Promise<void> {
    if (!codes) {
      this.record('mailboxes', 'unknown', 'чтение почты выключено');
      return;
    }
    if (codes.length === 0) {
      this.record('mailboxes', 'ok', 'все ящики читаются');
      return;
    }
    const byCode = new Map<string, number>();
    for (const code of codes) {
      const name = code ?? 'обхода не было';
      byCode.set(name, (byCode.get(name) ?? 0) + 1);
    }
    const list = clip([...byCode].map(([name, count]) => `${name} — ${count}`).join(', '));
    const summary = `ящиков не читается больше суток: ${codes.length} (${list})`;
    this.record('mailboxes', 'alert', summary);
    await this.alert(
      'mailboxes',
      '',
      DAY,
      `Почта: ${summary}. Новые письма этих владельцев в Ketner не приходят. Подробности — в логах Render по метке [mail].`,
    );
  }

  /** Модели у OpenRouter (ops/models.ts): `null` — каталог не получен или нет ключа. */
  async models(health: ModelHealth | null): Promise<void> {
    if (!health) {
      this.record('models', 'unknown', 'каталог OpenRouter не получен');
      return;
    }
    const { gone, expiring, checked } = health;
    const parts = [
      ...(gone.length > 0 ? [`не отвечают: ${clip(gone.join(', '))}`] : []),
      ...(expiring.length > 0 ? [`скоро отключат: ${clip(expiring.join(', '))}`] : []),
    ];
    this.record(
      'models',
      gone.length > 0 ? 'alert' : 'ok',
      [`проверено моделей: ${checked}`, ...parts].join('; '),
    );
    if (gone.length > 0) {
      await this.alert(
        'models',
        'gone',
        DAY,
        `OpenRouter отключил модели: ${clip(gone.join(', '))}. Вместо них отвечают запасные, а если отключены все бесплатные, гости не получают ответа. Нужна замена в ai/model-registry.ts.`,
      );
    }
    if (expiring.length > 0) {
      await this.alert(
        'models',
        'expiring',
        7 * DAY,
        `OpenRouter скоро отключит модели: ${clip(expiring.join(', '))}. Замену нужно выложить до этой даты.`,
      );
    }
  }

  /** Окончательные сбои журнала доставок за последний час, по видам (`null` — нет базы). */
  async deliveryFailures(byKind: Record<string, number> | null): Promise<void> {
    if (!byKind) {
      this.record('deliveries', 'unknown', 'журнал доставок недоступен');
      return;
    }
    const total = Object.values(byKind).reduce((sum, count) => sum + count, 0);
    const over = total >= OPS_THRESHOLDS.deliveryFailures;
    const list = Object.entries(byKind)
      .filter(([, count]) => count > 0)
      .map(([name, count]) => `${name} — ${count}`)
      .join(', ');
    this.record(
      'deliveries',
      over ? 'alert' : 'ok',
      `окончательных сбоев за час: ${total}${list ? ` (${list})` : ''}`,
    );
    if (over) {
      await this.alert(
        'deliveries',
        '',
        HOUR,
        `Журнал доставок: ${total} окончательных сбоев за час (${list}). Повторов больше не будет — смотрите журнал.`,
      );
    }
  }

  /** Остаток ключа сервиса OpenRouter, $: `null` — не узнать (нет ключа или OpenRouter не ответил). */
  async balance(remainingUsd: number | null): Promise<void> {
    const min = OPS_THRESHOLDS.serviceKeyMinUsd;
    if (remainingUsd === null) {
      this.record('openrouter', 'unknown', 'ключ сервиса: остаток неизвестен');
      return;
    }
    const low = remainingUsd < min;
    this.record('openrouter', low ? 'alert' : 'ok', `ключ сервиса: $${remainingUsd.toFixed(2)}`);
    if (!low) return;
    await this.alert(
      'openrouter',
      'service',
      DAY,
      `OpenRouter: на ключе сервиса осталось $${remainingUsd.toFixed(2)} (порог $${min}). Пополните баланс или поднимите лимит ключа.`,
    );
  }

  /**
   * Расход сервиса на модели за сутки UTC (замер фоновой проверки): `null` — общий предел выключен.
   * Только состояние для страницы «Состояние»; оповещения — от сторожа расходов (ниже).
   */
  modelSpend(spend: ModelSpend | null): void {
    if (!spend) {
      this.record('model_spend', 'unknown', 'аварийный общий предел расходов выключен');
      return;
    }
    const amounts = (part: { spentUsd: number; limitUsd: number }) =>
      `$${part.spentUsd.toFixed(2)} из $${part.limitUsd.toFixed(2)}`;
    const over =
      spend.spentUsd >= spend.limitUsd ||
      (spend.free !== undefined && spend.free.spentUsd >= spend.free.limitUsd);
    this.record(
      'model_spend',
      over ? 'alert' : 'ok',
      `расход на модели за сутки UTC: ${amounts(spend)}` +
        (spend.free ? `; без тарифа: ${amounts(spend.free)}` : ''),
    );
  }

  /** Сторож расходов: расход перешёл 80% аварийного общего предела или пула без тарифа. Раз в сутки. */
  async spendWarning(warning: {
    pool: 'free' | 'service';
    spentUsd: number;
    limitUsd: number;
  }): Promise<void> {
    const amounts = `$${warning.spentUsd.toFixed(2)} из $${warning.limitUsd.toFixed(2)}`;
    if (warning.pool === 'free') {
      await this.alert(
        'model_spend',
        'warn:free',
        DAY,
        `Расход аккаунтов без тарифа за сутки UTC: ${amounts} (80% их общего предела). На пределе ответы ИИ остановятся только у аккаунтов без тарифа и гостей до 00:00 UTC; аккаунты с тарифом отвечают. Поднять — COST_GUARD_FREE_DAILY_USD в Render.`,
      );
      return;
    }
    await this.alert(
      'model_spend',
      'warn',
      DAY,
      `Расход на модели за сутки UTC: ${amounts} (80% аварийного общего предела). На пределе ответы ИИ остановятся у всех, включая аккаунты с тарифом, до 00:00 UTC. Поднять — COST_GUARD_SERVICE_DAILY_USD в Render.`,
    );
  }

  /** Сторож расходов не начал вызов модели: предел сервиса, пула без тарифа или аккаунта. Раз в сутки. */
  async costCeiling(block: {
    scope: 'account' | 'free' | 'service';
    userId: string;
    spentUsd: number;
    limitUsd: number;
  }): Promise<void> {
    const amounts = `$${block.spentUsd.toFixed(2)} из $${block.limitUsd.toFixed(2)}`;
    if (block.scope === 'service') {
      this.record('model_spend', 'alert', `аварийный общий предел достигнут: ${amounts}`);
      await this.alert(
        'model_spend',
        'service',
        DAY,
        `Аварийный общий дневной предел расходов на модели достигнут (${amounts}). Ответы ИИ остановлены у всех, включая аккаунты с тарифом, до 00:00 UTC; агенты для клиентов принимают заявки. Поднять — COST_GUARD_SERVICE_DAILY_USD в Render.`,
      );
      return;
    }
    if (block.scope === 'free') {
      await this.alert(
        'model_spend',
        'free',
        DAY,
        `Дневной предел расходов аккаунтов без тарифа достигнут (${amounts}). До 00:00 UTC ответы ИИ остановлены у аккаунтов без тарифа и гостей; аккаунты с тарифом отвечают. Поднять — COST_GUARD_FREE_DAILY_USD в Render.`,
      );
      return;
    }
    await this.alert(
      'model_spend',
      `account:${block.userId}`,
      DAY,
      `Аккаунт ${block.userId} достиг дневного предела расходов на модели (${amounts}). Его агенты до 00:00 UTC принимают заявки без ответов ИИ; владельцу ушло уведомление. Если это не злоупотребление и нужен предел больше — COST_GUARD_ACCOUNT_DAILY_USD в Render.`,
    );
  }

  /**
   * Пробное оповещение со страницы «Состояние» (A2): доходят ли сообщения. Не чаще раза в минуту
   * и не в счёт предела 12 в час.
   */
  async testAlert(): Promise<'sent' | 'disabled' | 'too_soon' | 'failed'> {
    if (!this.enabled) return 'disabled';
    const key = `ops-alert:test::${Math.floor(this.now() / 60_000)}`;
    if (!(await this.claimKey(key))) return 'too_soon';
    (this.deps.log ?? ((message: string) => console.warn(message)))('[ops] пробное оповещение');
    const ok = await this.deliver(
      'Пробное оповещение со страницы «Состояние». Если вы это видите — оповещения доходят.',
    );
    if (!ok) await this.releaseKey(key);
    return ok ? 'sent' : 'failed';
  }

  // --- отправка ------------------------------------------------------------------------------

  /**
   * Одно оповещение на сигнал и предмет за окно. true — отправлено. Отметка в общем хранилище
   * ставится до отправки и снимается, если отправить не вышло.
   */
  private async alert(
    kind: OpsSignalKind,
    subject: string,
    windowMs: number,
    text: string,
  ): Promise<boolean> {
    if (!this.enabled) return false;
    const key = `ops-alert:${kind}:${subject}:${Math.floor(this.now() / windowMs)}`;
    if (!(await this.claimKey(key))) return false;
    const sent = await this.send(kind, text);
    if (!sent) await this.releaseKey(key);
    return sent;
  }

  private async send(kind: OpsSignalKind, text: string): Promise<boolean> {
    if (!this.deps.send) return false;
    const now = this.now();
    this.sentAt = this.sentAt.filter((at) => now - at < HOUR);
    const log = this.deps.log ?? ((message: string) => console.warn(message));
    if (this.sentAt.length >= MAX_ALERTS_PER_HOUR) {
      log(`[ops] оповещение не отправлено (больше ${MAX_ALERTS_PER_HOUR} за час): ${text}`);
      const hour = Math.floor(now / HOUR);
      if (this.overflowNoticeHour !== hour) {
        this.overflowNoticeHour = hour;
        await this.deliver(
          `Оповещений больше ${MAX_ALERTS_PER_HOUR} за час — остальные до конца часа только в логе сервера ([ops]).`,
        );
      }
      return true;
    }
    log(`[ops] ${text}`);
    const ok = await this.deliver(text);
    if (ok) {
      this.sentAt.push(now);
      this.lastAlert.set(kind, now);
      const status = this.statuses.get(kind);
      if (status) this.statuses.set(kind, { ...status, lastAlertAt: iso(now) });
    }
    return ok;
  }

  private async deliver(text: string): Promise<boolean> {
    try {
      await this.deps.send!(`⚠️ Ketner: ${escapeHtml(text)}`);
      return true;
    } catch (error) {
      (this.deps.log ?? console.warn)(
        `[ops] оповещение не доставлено: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async claimKey(key: string): Promise<boolean> {
    if (this.deps.claim) {
      try {
        return await this.deps.claim(key);
      } catch {
        // Хранилище недоступно (например, база упала) — отметка в памяти.
      }
    }
    if (this.memoryClaims.has(key)) return false;
    this.memoryClaims.add(key);
    return true;
  }

  private async releaseKey(key: string): Promise<void> {
    this.memoryClaims.delete(key);
    try {
      await this.deps.release?.(key);
    } catch {
      // Не снялась — следующее оповещение по этому сигналу придёт в следующем окне.
    }
  }
}

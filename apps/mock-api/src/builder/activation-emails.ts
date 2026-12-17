/**
 * Письма активации (очередь J, docs/ACTIVATION_EMAILS.md): тем, кто зарегистрировался, но не
 * запустил агента, — день 0, день 1 и день 3, в каждом один понятный следующий шаг.
 *
 * - Всего не больше 3 писем на аккаунт: по одному на шаг, отметка `activation:<userId>:<шаг>`
 *   ставится до отправки (`CounterStore.claim`, переживает перезапуск и второй процесс), не ушло —
 *   снимается.
 * - Окна шагов от регистрации: день 0 — с 1 до 24 часов, день 1 — с 24 до 72, день 3 — с 72 до 120.
 *   Сервер лежал и окно прошло — письмо этого шага не догоняет.
 * - Запустил агента (у решения есть включённая версия) — писем больше нет.
 * - Выключатель в `/admin` (по умолчанию выключен). Письма получают только аккаунты,
 *   зарегистрированные после включения: старым пользователям рассылки задним числом нет.
 * - Отписка — ссылка в каждом письме и заголовок `List-Unsubscribe` (одним нажатием, RFC 8058);
 *   то же — в «Настройки» → «Письма». Ссылка подписана ключом сервера: чужую отписку не подделать.
 * - Без пикселей и переадресаций: письмо — текст и такой же HTML без картинок, ссылки прямые.
 * - Не пишем администраторам, адресам `@telegram.invalid` (вход через Telegram без почты).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { CounterStore } from '../billing/cost-counters.js';
import type { MailMessage, Mailer } from '../services/mailer.js';
import { DocStore } from '../store/doc-store.js';
import type { User } from '../types.js';
import type { Solution } from './types.js';

const HOUR = 60 * 60_000;

export type ActivationStep = 'day0' | 'day1' | 'day3';

/** Окна шагов, часы от регистрации: [с, до). */
export const ACTIVATION_STEPS: ReadonlyArray<{ step: ActivationStep; from: number; to: number }> = [
  { step: 'day0', from: 1, to: 24 },
  { step: 'day1', from: 24, to: 72 },
  { step: 'day3', from: 72, to: 120 },
];

/** Префикс отметок «письмо шага ушло» в счётчиках платформы. */
export const ACTIVATION_CLAIM_PREFIX = 'activation:';

const NO_EMAIL = /@telegram\.invalid$/i;

/** Шаг, окно которого идёт сейчас для аккаунта, зарегистрированного в `createdAt`. */
export function activationStepAt(createdAt: string, now: number): ActivationStep | null {
  const hours = (now - Date.parse(createdAt)) / HOUR;
  if (!Number.isFinite(hours)) return null;
  return ACTIVATION_STEPS.find((item) => hours >= item.from && hours < item.to)?.step ?? null;
}

// ---------------------------------------------------------------------------------------------
// Выключатель

export interface ActivationSettings {
  id: 'settings';
  enabled: boolean;
  /** Когда включили последний раз (ISO): письма — только аккаунтам, созданным позже. */
  enabledAt: string | null;
  setBy: string;
  setAt: string;
}

export class ActivationSwitch {
  constructor(
    readonly store: DocStore<ActivationSettings>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get(): ActivationSettings {
    return (
      this.store.get('settings') ?? {
        id: 'settings',
        enabled: false,
        enabledAt: null,
        setBy: '',
        setAt: '',
      }
    );
  }

  /** Включить или выключить. Повторное включение не сдвигает `enabledAt`, если уже включено. */
  async set(enabled: boolean, setBy: string): Promise<ActivationSettings> {
    const current = this.get();
    const at = this.now().toISOString();
    return this.store.putDurable({
      id: 'settings',
      enabled,
      enabledAt: enabled ? (current.enabled && current.enabledAt ? current.enabledAt : at) : null,
      setBy,
      setAt: at,
    });
  }
}

/** Рабочее хранилище: файл на диске плюс зеркало в Postgres (db/sync.ts). */
export const activationSettingsStore = new DocStore<ActivationSettings>(
  'activation_emails',
  process.env.ACTIVATION_EMAILS_STORE_FILE ??
    fileURLToPath(new URL('../../data/activation-emails.json', import.meta.url)),
);

export const activationSwitch = new ActivationSwitch(activationSettingsStore);

// ---------------------------------------------------------------------------------------------
// Ссылка отписки

/** Подпись ссылки отписки: HMAC id аккаунта ключом сервера (32 символа hex). */
export function unsubscribeToken(secret: string, userId: string): string {
  return createHmac('sha256', secret)
    .update(`activation-unsubscribe:${userId}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyUnsubscribeToken(secret: string, userId: string, token: string): boolean {
  if (typeof userId !== 'string' || typeof token !== 'string') return false;
  if (userId.length === 0 || userId.length > 128 || !/^[0-9a-f]{32}$/.test(token)) return false;
  const expected = Buffer.from(unsubscribeToken(secret, userId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Адрес отписки: страница сайта (кнопка «Отписаться») и цель одного нажатия почтовой программы. */
export function unsubscribeLinks(
  site: string,
  secret: string,
  userId: string,
): { page: string; oneClick: string } {
  const base = site.replace(/\/+$/, '');
  const query = `u=${encodeURIComponent(userId)}&t=${unsubscribeToken(secret, userId)}`;
  return {
    page: `${base}/unsubscribe?${query}`,
    oneClick: `${base}/api/email/unsubscribe?${query}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Письмо

export interface ActivationLetter {
  subject: string;
  text: string;
  html: string;
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Имя из профиля — в одну строку, без управляющих символов, не длиннее 60. */
function oneLine(value: string, max: number): string {
  const line = value
    // eslint-disable-next-line no-control-regex -- управляющие символы и надо вычистить
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Следующий шаг: агента нет — выбрать заготовку под свою сферу; агент есть — включить его.
 * `solution` — последний созданный агент аккаунта.
 */
export function activationLetter(input: {
  step: ActivationStep;
  userName?: string;
  solution: Pick<Solution, 'id' | 'name'> | null;
  site: string;
  unsubscribe: string;
}): ActivationLetter {
  const site = input.site.replace(/\/+$/, '');
  const name = input.userName ? oneLine(input.userName, 60) : '';
  const hello = `Здравствуйте${name ? `, ${name}` : ''}!`;
  const agent = input.solution ? `«${oneLine(input.solution.name, 80)}»` : '';
  const action = input.solution
    ? {
        link: `${site}/solutions/${encodeURIComponent(input.solution.id)}/launch`,
        cta: `Включить агента ${agent}`,
      }
    : { link: `${site}/solutions/new`, cta: 'Выбрать заготовку под вашу сферу' };

  let subject: string;
  let body: string[];
  if (input.step === 'day0') {
    subject = input.solution ? 'Ваш агент почти готов' : 'Первый агент — за 10 минут';
    body = input.solution
      ? [
          `Агент ${agent} создан, но ещё не включён — клиенты его пока не видят.`,
          'Следующий шаг один: включите агента. После этого у него появится страница и кнопка для сайта.',
        ]
      : [
          'Спасибо за регистрацию в Ketner.',
          'Следующий шаг один: выберите заготовку под вашу сферу (салон, клиника, студия, ремонт, обучение, магазин). В ней уже есть ответы на частые вопросы, границы и запись — останется вписать свои цены и адрес.',
        ];
  } else if (input.step === 'day1') {
    subject = input.solution ? `Агент ${agent} ждёт включения` : 'Агент из заготовки: что внутри';
    body = input.solution
      ? [
          `Агент ${agent} всё ещё выключен.`,
          'Перед включением можно задать ему пару вопросов «как клиент» — ответы видны сразу, а выключить агента можно в любой момент.',
        ]
      : [
          'Агент Ketner отвечает клиентам на сайте и в Telegram, когда вы заняты, и передаёт вам заявки.',
          'Начать проще всего с заготовки под вашу сферу — изменить можно всё.',
        ];
  } else {
    subject = 'Последнее письмо о запуске агента';
    body = input.solution
      ? [
          `Агент ${agent} готов, но не включён.`,
          'Это последнее письмо о запуске — больше напоминать не будем. Если что-то не получилось, ответьте на это письмо или напишите в поддержку.',
        ]
      : [
          'Вы зарегистрировались в Ketner, но агента пока нет.',
          'Это последнее письмо о запуске — больше напоминать не будем. Если что-то не получилось, ответьте на это письмо или напишите в поддержку.',
        ];
  }
  const paragraphs: string[][] = [
    [hello],
    body,
    [`${action.cta}: ${action.link}`],
    ['Писем о запуске не больше трёх. Больше не присылать: ' + input.unsubscribe],
  ];
  return {
    subject,
    text: paragraphs.map((lines) => lines.join('\n')).join('\n\n'),
    html: paragraphs
      .map((lines) => `<p>${lines.map((line) => linkify(line)).join('<br>')}</p>`)
      .join(''),
  };
}

/** Экранировать строку и сделать ссылку в её конце (после «: ») прямой ссылкой, без переадресации. */
function linkify(line: string): string {
  const match = /^(.*: )(https?:\/\/\S+)$/.exec(line);
  if (!match) return escapeHtml(line);
  const href = escapeHtml(match[2]!);
  return `${escapeHtml(match[1]!)}<a href="${href}">${href}</a>`;
}

// ---------------------------------------------------------------------------------------------
// Обход

export interface ActivationDeps {
  users: { list(): User[] };
  /** Решения аккаунта; нет базы — `null`, обход ничего не делает. */
  solutions: () => { listSolutions(ownerId: string): Promise<Solution[]> } | null;
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  settings: () => Pick<ActivationSettings, 'enabled' | 'enabledAt'>;
  optedOut: (userId: string) => boolean;
  isAdmin: (user: User) => boolean;
  mailer: Pick<Mailer, 'kind' | 'send'>;
  siteUrl: () => string;
  unsubscribeSecret: string;
  now?: () => number;
  log?: (message: string) => void;
}

export interface ActivationResult {
  sent: number;
  skipped: number;
  failed: number;
}

/** Разослать письма шагов, окна которых идут сейчас. Можно вызывать сколько угодно раз. */
export async function sendActivationEmails(deps: ActivationDeps): Promise<ActivationResult | null> {
  const settings = deps.settings();
  const solutions = deps.solutions();
  const claims = deps.claims();
  if (!settings.enabled || !settings.enabledAt || !solutions || !claims) return null;
  if (deps.mailer.kind === 'none') return null;
  const now = deps.now?.() ?? Date.now();
  const log = deps.log ?? ((message: string) => console.info(message));
  const since = Date.parse(settings.enabledAt);
  const result: ActivationResult = { sent: 0, skipped: 0, failed: 0 };
  const lastWindow = ACTIVATION_STEPS[ACTIVATION_STEPS.length - 1]!.to * HOUR;
  for (const user of deps.users.list()) {
    const created = Date.parse(user.createdAt);
    if (!Number.isFinite(created) || created < since || now - created >= lastWindow) continue;
    const step = activationStepAt(user.createdAt, now);
    if (!step) continue;
    if (!user.email || NO_EMAIL.test(user.email) || deps.isAdmin(user) || deps.optedOut(user.id)) {
      result.skipped += 1;
      continue;
    }
    const owned = await solutions.listSolutions(user.id);
    if (owned.some((solution) => solution.activeVersion !== null)) continue;
    const key = `${ACTIVATION_CLAIM_PREFIX}${user.id}:${step}`;
    if (!(await claims.claim(key))) continue;
    const latest = [...owned].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
    const links = unsubscribeLinks(deps.siteUrl(), deps.unsubscribeSecret, user.id);
    try {
      const letter = activationLetter({
        step,
        ...(user.name ? { userName: user.name } : {}),
        solution: latest,
        site: deps.siteUrl(),
        unsubscribe: links.page,
      });
      const message: MailMessage = {
        to: user.email,
        ...letter,
        headers: {
          'List-Unsubscribe': `<${links.oneClick}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };
      await deps.mailer.send(message);
      result.sent += 1;
    } catch (error) {
      await claims.release(key).catch(() => undefined);
      result.failed += 1;
      const code = (error as { code?: unknown } | null)?.code;
      log(
        `[activation] письмо ${step} для ${user.id} не отправлено: ${
          typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error'
        }`,
      );
    }
  }
  if (result.sent || result.failed) {
    log(`[activation] отправлено ${result.sent}, не отправлено ${result.failed}`);
  }
  return result;
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход раз в час; `ready()` — только хранилища в Postgres (отметки переживают перезапуск). */
export function startActivationSweep(
  deps: ActivationDeps,
  ready: () => boolean,
  intervalMs = HOUR,
): void {
  if (sweepTimer) return;
  let running = false;
  const tick = async () => {
    if (running || !ready()) return;
    running = true;
    try {
      await sendActivationEmails(deps);
    } catch (error) {
      console.error('[activation] обход писем активации не выполнен:', error);
    } finally {
      running = false;
    }
  };
  sweepTimer = setInterval(() => void tick(), intervalMs);
  sweepTimer.unref();
  setTimeout(() => void tick(), 3 * 60_000).unref();
}

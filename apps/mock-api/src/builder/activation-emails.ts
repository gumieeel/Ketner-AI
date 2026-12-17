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
 * - Язык письма — язык последнего созданного агента аккаунта; агента нет — русский: другого
 *   признака языка у аккаунта нет.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { CounterStore } from '../billing/cost-counters.js';
import type { MailMessage, Mailer } from '../services/mailer.js';
import { DocStore } from '../store/doc-store.js';
import type { Language, User } from '../types.js';
import type { Solution, SolutionVersion } from './types.js';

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

interface LetterTexts {
  hello: (name: string) => string;
  quote: (name: string) => string;
  ctaLaunch: (agent: string) => string;
  ctaStarter: string;
  day0: { subject: [string, string]; agent: (agent: string) => string[]; none: string[] };
  day1: {
    subject: [(agent: string) => string, string];
    agent: (agent: string) => string[];
    none: string[];
  };
  day3: { subject: string; agent: (agent: string) => string[]; none: string[] };
  footer: string;
}

const LAST_RU =
  'Это последнее письмо о запуске — больше напоминать не будем. Если что-то не получилось, ответьте на это письмо или напишите в поддержку.';
const LAST_EN =
  "This is the last email about launching — we won't remind you again. If something didn't work, reply to this email or contact support.";

const TEXTS: Record<Language, LetterTexts> = {
  ru: {
    hello: (name) => `Здравствуйте${name ? `, ${name}` : ''}!`,
    quote: (name) => `«${name}»`,
    ctaLaunch: (agent) => `Включить агента ${agent}`,
    ctaStarter: 'Выбрать заготовку под вашу сферу',
    day0: {
      subject: ['Ваш агент почти готов', 'Первый агент — за 10 минут'],
      agent: (agent) => [
        `Агент ${agent} создан, но ещё не включён — клиенты его пока не видят.`,
        'Следующий шаг один: включите агента. После этого у него появится страница и кнопка для сайта.',
      ],
      none: [
        'Спасибо за регистрацию в Ketner.',
        'Следующий шаг один: выберите заготовку под вашу сферу (салон, клиника, студия, ремонт, обучение, магазин). В ней уже есть ответы на частые вопросы, границы и запись — останется вписать свои цены и адрес.',
      ],
    },
    day1: {
      subject: [(agent) => `Агент ${agent} ждёт включения`, 'Агент из заготовки: что внутри'],
      agent: (agent) => [
        `Агент ${agent} всё ещё выключен.`,
        'Перед включением можно задать ему пару вопросов «как клиент» — ответы видны сразу, а выключить агента можно в любой момент.',
      ],
      none: [
        'Агент Ketner отвечает клиентам на сайте и в Telegram, когда вы заняты, и передаёт вам заявки.',
        'Начать проще всего с заготовки под вашу сферу — изменить можно всё.',
      ],
    },
    day3: {
      subject: 'Последнее письмо о запуске агента',
      agent: (agent) => [`Агент ${agent} готов, но не включён.`, LAST_RU],
      none: ['Вы зарегистрировались в Ketner, но агента пока нет.', LAST_RU],
    },
    footer: 'Писем о запуске не больше трёх. Больше не присылать: ',
  },
  en: {
    hello: (name) => `Hello${name ? `, ${name}` : ''}!`,
    quote: (name) => `“${name}”`,
    ctaLaunch: (agent) => `Switch on the agent ${agent}`,
    ctaStarter: 'Pick a starter for your field',
    day0: {
      subject: ['Your agent is almost ready', 'Your first agent in 10 minutes'],
      agent: (agent) => [
        `The agent ${agent} is created but not switched on yet, so customers can't see it.`,
        'There is one next step: switch the agent on. It then gets its own page and a button for your website.',
      ],
      none: [
        'Thank you for signing up for Ketner.',
        'There is one next step: pick a starter for your field (salon, clinic, studio, repairs, education, shop). It already has answers to common questions, boundaries and booking, so you only add your prices and address.',
      ],
    },
    day1: {
      subject: [
        (agent) => `The agent ${agent} is waiting to be switched on`,
        "An agent from a starter: what's inside",
      ],
      agent: (agent) => [
        `The agent ${agent} is still switched off.`,
        'Before you switch it on, you can ask it a couple of questions as a customer. You see the answers right away, and you can switch the agent off at any time.',
      ],
      none: [
        "A Ketner agent answers your customers on your website and in Telegram while you're busy, and passes their requests to you.",
        'The easiest start is a starter for your field. You can change everything in it.',
      ],
    },
    day3: {
      subject: 'The last email about launching your agent',
      agent: (agent) => [`The agent ${agent} is ready but not switched on.`, LAST_EN],
      none: ['You signed up for Ketner, but there is no agent yet.', LAST_EN],
    },
    footer: 'No more than three emails about launching. Stop sending these: ',
  },
};

/**
 * Следующий шаг: агента нет — выбрать заготовку под свою сферу; агент есть — включить его.
 * `solution` — последний созданный агент аккаунта, `language` — его язык (по умолчанию русский).
 */
export function activationLetter(input: {
  step: ActivationStep;
  userName?: string;
  solution: Pick<Solution, 'id' | 'name'> | null;
  site: string;
  unsubscribe: string;
  language?: Language;
}): ActivationLetter {
  const t = TEXTS[input.language === 'en' ? 'en' : 'ru'];
  const site = input.site.replace(/\/+$/, '');
  const name = input.userName ? oneLine(input.userName, 60) : '';
  const agent = input.solution ? t.quote(oneLine(input.solution.name, 80)) : '';
  const action = input.solution
    ? {
        link: `${site}/solutions/${encodeURIComponent(input.solution.id)}/launch`,
        cta: t.ctaLaunch(agent),
      }
    : { link: `${site}/solutions/new`, cta: t.ctaStarter };

  let subject: string;
  let body: string[];
  if (input.step === 'day0') {
    subject = input.solution ? t.day0.subject[0] : t.day0.subject[1];
    body = input.solution ? t.day0.agent(agent) : t.day0.none;
  } else if (input.step === 'day1') {
    subject = input.solution ? t.day1.subject[0](agent) : t.day1.subject[1];
    body = input.solution ? t.day1.agent(agent) : t.day1.none;
  } else {
    subject = t.day3.subject;
    body = input.solution ? t.day3.agent(agent) : t.day3.none;
  }
  const paragraphs: string[][] = [
    [t.hello(name)],
    body,
    [`${action.cta}: ${action.link}`],
    [t.footer + input.unsubscribe],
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
  solutions: () => {
    listSolutions(ownerId: string): Promise<Solution[]>;
    /** Для языка письма: версия настроек последнего агента. Нет — письмо на русском. */
    getVersion?(
      ownerId: string,
      solutionId: string,
      number: number,
    ): Promise<SolutionVersion | null>;
  } | null;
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
      const language = latest ? await letterLanguage(solutions, user.id, latest) : 'ru';
      const letter = activationLetter({
        language,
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

/** Язык последнего агента; версию не прочитать — русский, письмо всё равно уходит. */
async function letterLanguage(
  solutions: NonNullable<ReturnType<ActivationDeps['solutions']>>,
  ownerId: string,
  latest: Solution,
): Promise<Language> {
  if (!solutions.getVersion || latest.currentVersion < 1) return 'ru';
  const version = await solutions
    .getVersion(ownerId, latest.id, latest.currentVersion)
    .catch(() => null);
  return version?.config.language === 'en' ? 'en' : 'ru';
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

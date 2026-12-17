/**
 * Письма владельцу об оплате (docs/PAYMENTS_CORE.md, раздел 6). Простой текст (и тот же текст в
 * HTML с экранированием), ссылки — только на наш сайт: страница «Тариф» открывает кабинет Dodo
 * кнопкой (ссылка в кабинет живёт недолго — в письмо её не кладём). Сумм нет: чеки присылает Dodo.
 *
 * Один раз на событие: отметка `pay-mail:<событие>:<вид>` в счётчиках платформы ставится до
 * отправки и снимается при сбое. Для писем обхода (payments/sweep.ts) «событие» — подписка и конец
 * её льготного периода.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import type { CounterStore } from '../billing/cost-counters.js';
import type { Mailer } from '../services/mailer.js';
import type { TierId } from '../services/tiers.js';
import type { PaymentSubscription } from './store.js';

export const PAY_MAIL_PREFIX = 'pay-mail:';
/** Страница «Тариф» (шаг 3, docs/PAYMENTS_CORE.md, раздел 10): подписка, карта, отмена. */
export const BILLING_PATH = '/settings/billing';
const NO_EMAIL = /@telegram\.invalid$/i;

export type PaymentMailKind =
  'activated' | 'payment_failed' | 'grace_ending' | 'grace_ended' | 'cancelled' | 'recovered';

const TIER_NAMES: Record<TierId, string> = {
  start: 'Start',
  growth: 'Growth',
  business: 'Business',
  scale: 'Scale',
};

const GRACE: ReadonlySet<string> = new Set(['past_due', 'on_hold']);
const NOT_STARTED: ReadonlySet<string> = new Set(['pending', 'failed', 'expired']);

/**
 * Какое письмо положено после события: `before` — подписка до события (null — новая), `after` —
 * после. Продление без проблем, повтор того же состояния и прочие переходы — без письма.
 */
export function paymentMailKind(
  before: PaymentSubscription | null,
  after: PaymentSubscription,
): PaymentMailKind | null {
  const troubled = (sub: PaymentSubscription) => GRACE.has(sub.status) || sub.graceUntil !== null;
  if (after.status === 'active' && after.graceUntil === null) {
    if (!before || NOT_STARTED.has(before.status)) return 'activated';
    return troubled(before) ? 'recovered' : null;
  }
  if (after.status === 'cancelled') return before?.status === 'cancelled' ? null : 'cancelled';
  if (troubled(after) && after.graceUntil !== null && (!before || !troubled(before))) {
    return 'payment_failed';
  }
  return null;
}

/** «20.12.2026» по UTC; нет даты — пусто. */
function shortDate(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
}

export interface PaymentLetterInput {
  kind: PaymentMailKind;
  tier: TierId;
  /** Конец льготного периода (`payment_failed`, `grace_ending`) или оплаченного (`cancelled`). */
  until: string | null;
  userName?: string;
  site: string;
}

export interface PaymentLetter {
  subject: string;
  text: string;
  html: string;
}

export function paymentLetter(input: PaymentLetterInput): PaymentLetter {
  const tier = TIER_NAMES[input.tier] ?? input.tier;
  const until = shortDate(input.until);
  const billing = `${input.site}${BILLING_PATH}`;
  const pricing = `${input.site}/pricing`;
  const untilText = (prefix: string) => (until ? `${prefix} ${until}` : '');
  let subject: string;
  let body: string[];
  let link: string;
  switch (input.kind) {
    case 'activated':
      subject = `Тариф ${tier} подключён`;
      body = [
        `Оплата прошла, тариф ${tier} уже действует для всех ваших агентов.`,
        'Чек и счёт пришлёт Dodo Payments — он принимает оплату.',
      ];
      link = `Подписка, карта и отмена: ${billing}`;
      break;
    case 'payment_failed':
      subject = 'Оплата не прошла';
      body = [
        `Не получилось списать оплату за тариф ${tier}.`,
        until
          ? `Тариф продолжит работать до ${until}. Обновите карту, и оплата пройдёт повторно.`
          : 'Обновите карту, и оплата пройдёт повторно.',
      ];
      link = `Обновить карту: ${billing}`;
      break;
    case 'grace_ending':
      subject = `Тариф ${tier} отключится ${until || 'скоро'}`;
      body = [
        `Оплата за тариф ${tier} так и не прошла.${untilText(' Тариф работает до')}${until ? '.' : ''}`,
        'Обновите карту, чтобы агенты продолжили работать с тарифом.',
      ];
      link = `Обновить карту: ${billing}`;
      break;
    case 'grace_ended':
      subject = `Тариф ${tier} отключён`;
      body = [
        `Оплата за тариф ${tier} не прошла, тариф отключён.`,
        'Агенты продолжают работать на бесплатных условиях с их ограничениями. Подключить тариф снова можно в любой момент.',
      ];
      link = `Тарифы: ${pricing}`;
      break;
    case 'cancelled':
      subject = 'Подписка отменена';
      body = [
        until
          ? `Подписка на тариф ${tier} отменена. Тариф работает до ${until}, дальше списаний не будет.`
          : `Подписка на тариф ${tier} отменена, дальше списаний не будет.`,
      ];
      link = `Подключить снова: ${pricing}`;
      break;
    case 'recovered':
      subject = `Оплата прошла, тариф ${tier} работает`;
      body = [`Оплата за тариф ${tier} прошла, всё работает как прежде.`];
      link = `Подписка: ${billing}`;
      break;
  }
  const name = input.userName?.trim().slice(0, 80);
  const paragraphs: string[][] = [
    [name ? `Здравствуйте, ${name}!` : 'Здравствуйте!'],
    body,
    [link],
    ['Ketner AI'],
  ];
  return {
    subject,
    text: paragraphs.map((lines) => lines.join('\n')).join('\n\n'),
    html: paragraphs
      .map((lines) => `<p>${lines.map((line) => linkify(line)).join('<br>')}</p>`)
      .join(''),
  };
}

/** Экранировать строку; ссылку в конце (после «: ») — прямой ссылкой. */
function linkify(line: string): string {
  const match = /^(.*: )(https?:\/\/\S+)$/.exec(line);
  if (!match) return escapeHtml(line);
  const href = escapeHtml(match[2]!);
  return `${escapeHtml(match[1]!)}<a href="${href}">${href}</a>`;
}

export interface PaymentMailDeps {
  mailer: Pick<Mailer, 'kind' | 'send'>;
  /** Отметки в счётчиках платформы; null — хранилищ в Postgres нет, писем нет. */
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  owner: (userId: string) => { email: string; name?: string | null } | null | undefined;
  siteUrl: () => string;
  log?: (message: string) => void;
}

export type PaymentMailResult = 'sent' | 'skipped' | 'failed';

/** Отправить одно письмо; `ref` — событие или «подписка:конец льготного периода». */
export async function sendPaymentMail(
  deps: PaymentMailDeps,
  input: { ref: string; kind: PaymentMailKind; sub: PaymentSubscription; until: string | null },
): Promise<PaymentMailResult> {
  const log = deps.log ?? ((message: string) => console.warn(message));
  if (deps.mailer.kind === 'none') return 'skipped';
  const claims = deps.claims();
  const owner = deps.owner(input.sub.userId);
  if (!claims || !owner?.email || NO_EMAIL.test(owner.email)) return 'skipped';
  const key = `${PAY_MAIL_PREFIX}${input.ref}:${input.kind}`;
  if (!(await claims.claim(key))) return 'skipped';
  try {
    const letter = paymentLetter({
      kind: input.kind,
      tier: input.sub.tier,
      until: input.until,
      ...(owner.name ? { userName: owner.name } : {}),
      site: deps.siteUrl(),
    });
    await deps.mailer.send({ to: owner.email, ...letter });
    return 'sent';
  } catch (error) {
    await claims.release(key).catch(() => undefined);
    const code = (error as { code?: unknown } | null)?.code;
    log(
      `[payments] письмо ${input.kind} не отправлено: ${
        typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error'
      }`,
    );
    return 'failed';
  }
}

/** Письмо после события: вид по переходу `before` → `after`, отметка — по id события. */
export async function mailAfterEvent(
  deps: PaymentMailDeps,
  eventId: string,
  before: PaymentSubscription | null,
  after: PaymentSubscription,
): Promise<PaymentMailResult | null> {
  const kind = paymentMailKind(before, after);
  if (!kind) return null;
  const until = kind === 'cancelled' ? after.currentPeriodEnd : after.graceUntil;
  return sendPaymentMail(deps, { ref: eventId, kind, sub: after, until });
}

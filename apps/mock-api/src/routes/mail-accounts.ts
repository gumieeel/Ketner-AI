/**
 * Почта владельца (docs/PRODUCT_V2.md, 2.3, шаг 2a-5): подключить ящик по паролю приложения, выбрать
 * агента для черновиков, отключить. Только вошедшему владельцу, которому почта открыта
 * (mail/switch.ts); ящики ищутся по `user_id`, агент — через `getSolution(userId, …)`.
 *
 *   GET    /api/mail-accounts        — ящики и агенты для выбора
 *   POST   /api/mail-accounts        — подключить или заменить пароль: сначала вход в ящик
 *   PATCH  /api/mail-accounts/:id    — агент (`solutionId`, `null` — выбрать автоматически)
 *   DELETE /api/mail-accounts/:id    — отключить: пароль стирается сразу
 *   DELETE /api/mail-accounts/letters — стереть письма отключённых ящиков раньше срока
 *   PUT    /api/mail-accounts/digest — час утренней сводки (`hour`, `null` — не присылать)
 *   PUT    /api/mail-accounts/style  — как владелец пишет: заметка и примеры писем для черновиков
 *
 * Пароль не возвращается и не пишется в лог. Попытки входа ограничены: иначе через Ketner можно было
 * бы подбирать пароли к чужим ящикам.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { BuilderStore } from '../builder/store.js';
import { DIGEST_HOURS } from '../mail/digest.js';
import { AUTH_CODE, MailboxError, type Mailbox } from '../mail/mailbox.js';
import {
  MAIL_PROVIDERS,
  type MailAccount,
  type MailProvider,
  type MailStore,
} from '../mail/mail-store.js';
import { STYLE_LIMITS, type MailStyleStore } from '../mail/style.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';

/** Действующих ящиков у владельца. */
export const MAIL_ACCOUNTS_MAX = 3;
const HOUR = 60 * 60_000;
export const CONNECTS_PER_USER = 10;
export const CONNECTS_PER_ADDRESS = 10;
export const CONNECTS_PER_IP = 30;

export interface MailAccountsRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => MailStore | null;
  solutions: () => Pick<BuilderStore, 'getSolution' | 'listSolutions'> | null;
  mailbox: Pick<Mailbox, 'check'>;
  /** Без тарифа письма приходят, но не разбираются. */
  hasTier: (userId: string) => boolean;
  styles: Pick<MailStyleStore, 'of' | 'set'>;
  digest: {
    /** `telegram` — бот Ketner привязан: без него сводке некуда прийти. */
    of: (userId: string) => { hour: number | null; timeZone: string; telegram: boolean };
    setHour: (userId: string, hour: number | null) => void;
    /** Часовой пояс браузера; неверный не запоминается. */
    rememberTimeZone: (userId: string, timeZone: string) => void;
  };
}

/** Домены, у которых почтовый сервис известен: пароль не уйдёт чужому сервису. */
const DOMAINS: ReadonlyArray<[MailProvider, RegExp]> = [
  ['gmail', /^(gmail|googlemail)\.com$/],
  ['yandex', /^(ya\.ru|yandex\.(ru|com|kz|by|uz))$/],
  ['mailru', /^(mail|bk|inbox|list|internet)\.ru$/],
];
const TITLES: Readonly<Record<MailProvider, string>> = {
  gmail: 'Gmail',
  yandex: 'Яндекс Почта',
  mailru: 'Mail.ru',
};

/** Почему сервис мог отказать правильному с виду паролю (справка сервисов, 23.12.2026). */
const AUTH_HINTS: Readonly<Record<MailProvider, string>> = {
  gmail: 'Пароль приложения Google даёт только с двухэтапной проверкой.',
  yandex:
    'Новый пароль приложения Яндекс включает через 2–3 часа: если вы создали его только что, попробуйте позже. В настройках почты должен быть разрешён IMAP.',
  mailru:
    'Нужен пароль для внешних приложений с полным доступом к Почте; части ящиков Mail.ru даёт его только с платной подпиской.',
};

const connectSchema = z
  .object({
    provider: z.enum(MAIL_PROVIDERS),
    // Без символов разметки: адрес попадает в уведомления владельцу.
    address: z
      .string()
      .trim()
      .toLowerCase()
      .max(320)
      .regex(/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    // Google показывает пароль группами по четыре буквы — пробелы не часть пароля.
    password: z
      .string()
      .max(200)
      .transform((value) => value.replace(/\s+/g, ''))
      .pipe(z.string().regex(/^[\x21-\x7e]{8,100}$/)),
    solutionId: z.string().max(100).nullable().optional(),
    timeZone: z.string().max(100).optional(),
  })
  .strict();
const patchSchema = z.object({ solutionId: z.string().max(100).nullable() }).strict();
const styleSchema = z
  .object({
    note: z.string().max(STYLE_LIMITS.note),
    samples: z.array(z.string().max(STYLE_LIMITS.sample)).max(STYLE_LIMITS.samples),
  })
  .strict();
const digestSchema = z
  .object({
    hour: z.number().int().min(DIGEST_HOURS.min).max(DIGEST_HOURS.max).nullable(),
    timeZone: z.string().max(100).optional(),
  })
  .strict();

export function createMailAccountsRouter(deps: MailAccountsRouterDeps): Router {
  const router = Router();
  const base = '/mail-accounts';
  const perUser = new RateLimiter(HOUR, CONNECTS_PER_USER);
  const perAddress = new RateLimiter(HOUR, CONNECTS_PER_ADDRESS);
  const perIp = new RateLimiter(HOUR, CONNECTS_PER_IP);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    response.status(503).json({
      error: {
        code: 'feature_unavailable',
        message: 'Подключение почты пока недоступно.',
        details: { feature: 'mailInbox' },
      },
    });
  });

  const storesOr503 = (response: Response) => {
    const mail = deps.store();
    const solutions = deps.solutions();
    if (mail && solutions) return { mail, solutions };
    sendError(response, 503, 'storage_unavailable', 'Хранилище недоступно.');
    return null;
  };

  const view = (account: MailAccount, names: ReadonlyMap<string, string>) => {
    const name = account.solutionId ? names.get(account.solutionId) : undefined;
    return {
      id: account.id,
      provider: account.provider,
      address: account.address,
      status: account.status,
      /** Последняя попытка чтения не удалась; `auth_failed` — нужен новый пароль. */
      lastErrorCode: account.lastErrorCode,
      lastOkAt: account.lastOkAt,
      agent: name === undefined ? null : { id: account.solutionId!, name },
    };
  };

  const agentsOf = async (
    solutions: Pick<BuilderStore, 'listSolutions'>,
    userId: string,
  ): Promise<Map<string, string>> =>
    new Map(
      (await solutions.listSolutions(userId))
        .filter((solution) => solution.type === 'customer_bot')
        .map((solution) => [solution.id, solution.name]),
    );

  /** `false` — ответ уже отправлен. */
  const checkAgent = async (
    response: Response,
    solutions: Pick<BuilderStore, 'getSolution'>,
    userId: string,
    solutionId: string | null | undefined,
  ): Promise<boolean> => {
    if (!solutionId) return true;
    const solution = await solutions.getSolution(userId, solutionId);
    if (solution?.type === 'customer_bot') return true;
    sendError(response, 404, 'solution_not_found', 'Агент не найден.');
    return false;
  };

  router.get(base, async (request: Request, response: Response) => {
    const stores = storesOr503(response);
    if (!stores) return;
    const userId = request.user!.id;
    const names = await agentsOf(stores.solutions, userId);
    response.json({
      available: true,
      hasTier: deps.hasTier(userId),
      max: MAIL_ACCOUNTS_MAX,
      agents: [...names].map(([id, name]) => ({ id, name })),
      accounts: (await stores.mail.accountsOf(userId)).map((account) => view(account, names)),
      /** Писем, оставшихся от отключённых ящиков. */
      leftover: await stores.mail.leftover(userId),
      digest: deps.digest.of(userId),
      style: deps.styles.of(userId) ?? { note: '', samples: [] },
    });
  });

  router.post(base, async (request: Request, response: Response) => {
    const parsed = connectSchema.safeParse(request.body);
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? '');
      sendError(
        response,
        400,
        field === 'address'
          ? 'invalid_address'
          : field === 'password'
            ? 'invalid_password'
            : 'invalid_request',
        field === 'address'
          ? 'Проверьте адрес почты.'
          : field === 'password'
            ? 'Это не похоже на пароль приложения. Скопируйте его целиком со страницы почтового сервиса.'
            : 'Неверный запрос.',
      );
      return;
    }
    const { provider, address, password, solutionId, timeZone } = parsed.data;
    const domain = address.slice(address.indexOf('@') + 1);
    const known = DOMAINS.find(([, pattern]) => pattern.test(domain))?.[0];
    if (known && known !== provider) {
      sendError(
        response,
        400,
        'provider_mismatch',
        `Адрес ${address} — это ${TITLES[known]}. Выберите ${TITLES[known]}.`,
      );
      return;
    }
    const stores = storesOr503(response);
    if (!stores) return;
    const userId = request.user!.id;
    if (!(await checkAgent(response, stores.solutions, userId, solutionId))) return;
    const accounts = await stores.mail.accountsOf(userId);
    const connected = accounts.some((account) => account.address.toLowerCase() === address);
    if (!connected && accounts.length >= MAIL_ACCOUNTS_MAX) {
      sendError(
        response,
        409,
        'too_many_accounts',
        `Можно подключить не больше ${MAIL_ACCOUNTS_MAX} ящиков. Сначала отключите один из них.`,
      );
      return;
    }
    const limits: Array<[RateLimiter, string]> = [
      [perUser, userId],
      [perAddress, address],
      [perIp, clientIp(request)],
    ];
    const full = limits.find(([limiter, key]) => limiter.isLimited(key));
    if (full) {
      response.setHeader('Retry-After', String(full[0].retryAfterSec(full[1])));
      sendError(
        response,
        429,
        'too_many_attempts',
        'Слишком много попыток подключить почту. Попробуйте через час.',
      );
      return;
    }
    for (const [limiter, key] of limits) limiter.record(key);
    try {
      await deps.mailbox.check({ provider, address, password });
    } catch (error) {
      const code = error instanceof MailboxError ? error.code : 'imap_error';
      if (code === AUTH_CODE) {
        sendError(
          response,
          422,
          'mail_auth_failed',
          `Почтовый сервис (${TITLES[provider]}) не принял вход. Нужен пароль приложения, а не обычный пароль от почты. ${AUTH_HINTS[provider]}`,
        );
        return;
      }
      console.warn(`[mail] подключение ящика аккаунта ${userId} не проверено: ${code}`);
      sendError(
        response,
        502,
        'mail_unavailable',
        `Почтовый сервис (${TITLES[provider]}) сейчас не отвечает. Попробуйте через несколько минут.`,
      );
      return;
    }
    let account = await stores.mail.connect({ userId, provider, address, password });
    if (solutionId !== undefined) {
      account = (await stores.mail.setAgent(userId, account.id, solutionId)) ?? account;
    }
    if (timeZone) deps.digest.rememberTimeZone(userId, timeZone);
    response.status(201).json(view(account, await agentsOf(stores.solutions, userId)));
  });

  router.put(`${base}/digest`, (request: Request, response: Response) => {
    const parsed = digestSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(response, 400, 'invalid_digest', 'Неверный час сводки.');
      return;
    }
    const userId = request.user!.id;
    if (parsed.data.timeZone) deps.digest.rememberTimeZone(userId, parsed.data.timeZone);
    deps.digest.setHour(userId, parsed.data.hour);
    response.json(deps.digest.of(userId));
  });

  router.put(`${base}/style`, async (request: Request, response: Response) => {
    const parsed = styleSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(
        response,
        400,
        'invalid_style',
        `Заметка — до ${STYLE_LIMITS.note} знаков, примеров — до ${STYLE_LIMITS.samples}, каждый до ${STYLE_LIMITS.sample} знаков.`,
      );
      return;
    }
    response.json(await deps.styles.set(request.user!.id, parsed.data));
  });

  router.patch(`${base}/:id`, async (request: Request, response: Response) => {
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(response, 400, 'invalid_solution', 'Неверный агент.');
      return;
    }
    const stores = storesOr503(response);
    if (!stores) return;
    const userId = request.user!.id;
    const { solutionId } = parsed.data;
    if (!(await checkAgent(response, stores.solutions, userId, solutionId))) return;
    const account = await stores.mail.setAgent(userId, String(request.params.id), solutionId);
    if (!account) {
      sendError(response, 404, 'account_not_found', 'Ящик не найден.');
      return;
    }
    response.json(view(account, await agentsOf(stores.solutions, userId)));
  });

  // До `/:id`: иначе «letters» сочли бы номером ящика.
  router.delete(`${base}/letters`, async (request: Request, response: Response) => {
    const stores = storesOr503(response);
    if (!stores) return;
    response.json({ erased: await stores.mail.eraseLeftover(request.user!.id) });
  });

  router.delete(`${base}/:id`, async (request: Request, response: Response) => {
    const stores = storesOr503(response);
    if (!stores) return;
    if (!(await stores.mail.disconnect(request.user!.id, String(request.params.id)))) {
      sendError(response, 404, 'account_not_found', 'Ящик не найден.');
      return;
    }
    response.json({ ok: true });
  });

  return router;
}

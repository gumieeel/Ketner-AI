import { signupAndVerify } from '../testing/signup.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BillingService, createBillingLedger, DAY_MS } from '../billing/billing-service.js';
import { config } from '../config.js';
import { createInvoiceStore } from '../store/invoice-store.js';
import { createSupportStore } from '../store/support-store.js';
import { TelegramSupportBotService } from '../telegram/support-bot.js';
import { createSubscriptionStore } from '../store/subscription-store.js';
import { UsageStore } from '../store/usage-store.js';
import { createUserStore } from '../store/user-store.js';
import { TelegramAuthRequests, telegramAccountEmail } from '../telegram/auth-requests.js';
import type { MailMessage, Mailer } from '../services/mailer.js';
import {
  TelegramBotService,
  decodePayload,
  encodePayload,
  type TelegramUpdate,
  isBotAdmin,
} from '../telegram/bot.js';
import { TRIAL_CREDITS } from '../services/entitlement.js';
import { CREDIT_PACKS } from '../services/pricing.js';
import { TelegramLinkCodes, telegramLinkCodes } from '../telegram/link-codes.js';
import { signInitData, validateInitData } from '../telegram/webapp-auth.js';
import { readJson, startTestServer, type ApiErrorBody } from '../testing/server.js';
import type { AuthSession, Subscription, User } from '../types.js';
import { setProductSwitchForTests } from '../product-switches.js';
import { setTelegramBusinessEnabledForTests } from '../telegram/business-observer.js';
import { BusinessConnections } from '../telegram/business-connections.js';
import { MemoryBusinessConnectionStore } from '../telegram/business-store.js';

// Пакеты кредитов не продаются (задача 0b): тесты ниже проверяют спящий код покупки.
setProductSwitchForTests('packs', true);

// Закрытые возможности (product-switches.ts): здесь проверяется их спящий код.
setProductSwitchForTests('stars', true);

const TOKEN = '123456:TEST_TOKEN_abcdefghijklmnop';
const tgHeaders = {
  'Content-Type': 'application/json',
  'X-Telegram-Bot-Api-Secret-Token': config.telegramWebhookSecret,
};

interface ApiCall {
  method: string;
  body: Record<string, unknown>;
}

/** Бот с подменённым Telegram API: все вызовы записываются. */
class RecordingBot extends TelegramBotService {
  calls: ApiCall[] = [];
  override async callApi<T = unknown>(
    method: string,
    body: Record<string, unknown>,
  ): Promise<T | null> {
    this.calls.push({ method, body });
    if (method === 'createInvoiceLink') return `https://t.me/$inv_${this.calls.length}` as T;
    // Как Telegram: отправленное сообщение с номером (черновик запоминает его, чтобы снять кнопки).
    if (method === 'sendMessage') return { message_id: 1000 + this.calls.length } as T;
    return true as T;
  }
  last(method: string): ApiCall | undefined {
    return [...this.calls].reverse().find((call) => call.method === method);
  }
  all(method: string): ApiCall[] {
    return this.calls.filter((call) => call.method === method);
  }
}

interface MiniState {
  user: { id: string; email: string | null; telegramOnly: boolean; isAdmin: boolean };
  subscription: Subscription;
  autoRenew: { status: string; stars: number; nextChargeAt: string | null } | null;
  credits: { balance: number; trialCredits: number; validDays: number };
  packs: Array<{
    id: string;
    priceUsd: number;
    credits: number;
    stars: number;
    starsUsd: number;
    pricePerThousandUsd: number;
  }>;
  rate: { usdPerStar: number; source: string };
  payments: Array<{
    id: string;
    status: string;
    amount: number;
    refundOption: { kind: string; reason?: string };
  }>;
  prefs: { reminders: boolean; receipts: boolean };
}

async function harness(extra: Partial<Parameters<typeof startTestServer>[1]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-tg-'));
  const userStore = createUserStore(join(dir, 'users.json'));
  const subscriptionStore = createSubscriptionStore(join(dir, 'subs.json'));
  const invoiceStore = createInvoiceStore(join(dir, 'invoices.json'));
  const usageStore = new UsageStore(join(dir, 'usage.json'));
  const billingService = new BillingService({
    userStore,
    subscriptionStore,
    usageStore,
    ledger: createBillingLedger(),
  });
  const authRequests = new TelegramAuthRequests();
  /** Письма не уходят наружу: складываются сюда. */
  const mails: MailMessage[] = [];
  const mailer: Mailer = {
    kind: 'smtp',
    async send(message) {
      mails.push(message);
    },
  };
  const bot = new RecordingBot({
    userStore,
    subscriptionStore,
    invoiceStore,
    botToken: TOKEN,
    botUsername: 'ketner_test_bot',
    // Общие коды: их выдаёт сайт (/api/auth/telegram-link), а принимает бот.
    linkCodes: telegramLinkCodes,
    authRequests,
    billingService,
    webAppUrl: 'https://ketner.org',
  });
  const server = await startTestServer(
    {},
    {
      userStore,
      subscriptionStore,
      invoiceStore,
      usageStore,
      botService: bot,
      billingService,
      mailer,
      ...extra,
    },
  );
  let counter = 0;
  // Свой номер у каждого обновления: два запроса в одну миллисекунду — не повтор.
  let updateId = Date.now();
  const signup = async (): Promise<AuthSession> => {
    counter += 1;
    const response = await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `tg${counter}-${Date.now()}@example.com`,
        password: 'password123',
        name: 'Buyer',
      }),
    });
    return readJson<AuthSession>(response);
  };
  const send = (update: Omit<TelegramUpdate, 'update_id'>) =>
    fetch(`${server.baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: tgHeaders,
      body: JSON.stringify({ update_id: ++updateId, ...update }),
    });
  const message = (chatId: number, text: string) =>
    send({
      message: {
        message_id: 1,
        date: 0,
        chat: { id: chatId, type: 'private' },
        from: { id: chatId, first_name: 'Ivan', username: 'ivan' },
        text,
      },
    });
  const callback = (chatId: number, data: string) =>
    send({
      callback_query: {
        id: 'cb',
        from: { id: chatId, first_name: 'Ivan', username: 'ivan' },
        message: { message_id: 9, chat: { id: chatId } },
        data,
      },
    });
  const initData = (telegramUserId: number, firstName = 'Anna') =>
    signInitData(
      {
        auth_date: String(Math.floor(Date.now() / 1000)),
        user: JSON.stringify({ id: telegramUserId, first_name: firstName, username: 'anna' }),
      },
      TOKEN,
    );
  const mini = async <T>(
    path: string,
    body?: unknown,
    token?: string,
    method?: string,
  ): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${server.baseUrl}/api/telegram/miniapp/${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await readJson<T>(response) };
  };
  /** Telegram сообщает об оплате звёздами. */
  const pay = (
    chatId: number,
    payload: string,
    amount: number,
    charge: string,
    extra: Record<string, unknown> = {},
  ) =>
    send({
      message: {
        message_id: 2,
        date: 0,
        chat: { id: chatId, type: 'private' },
        from: { id: chatId, first_name: 'Ivan' },
        successful_payment: {
          currency: 'XTR',
          total_amount: amount,
          invoice_payload: payload,
          telegram_payment_charge_id: charge,
          ...extra,
        },
      },
    });
  /**
   * Счёт в звёздах на пакет, выставленный до 20.11.2026 (новых счетов нет, задача 0b): запись в
   * хранилище счетов и payload, с которым Telegram пришлёт оплату.
   */
  const issuedPackInvoice = (userId: string, packId: string) => {
    const stars = PACK_STARS[packId]!;
    const invoice = invoiceStore.createTelegramStarsInvoice(
      userId,
      'free',
      stars * 2,
      stars,
      'ketner_test_bot',
      packId,
    );
    return {
      invoice,
      stars,
      payload: encodePayload({ packId, stars, invoiceId: invoice.id, userId }),
    };
  };
  /** Привязанный к Telegram покупатель с токеном кабинета. */
  const linkedBuyer = async (telegramUserId: number) => {
    const buyer = await signup();
    const linked = await mini<{ token: string } & MiniState>('link', {
      initData: initData(telegramUserId),
      email: buyer.user.email,
      password: 'password123',
    });
    return { buyer, token: linked.body.token };
  };
  return {
    server,
    bot,
    userStore,
    subscriptionStore,
    invoiceStore,
    usageStore,
    billingService,
    authRequests,
    signup,
    issuedPackInvoice,
    send,
    message,
    callback,
    initData,
    mini,
    pay,
    linkedBuyer,
    mails,
  };
}

/** Цены пакетов в звёздах, по которым их продавали до 20.11.2026. */
const PACK_STARS: Record<string, number> = {
  'credits-5': 260,
  'credits-10': 510,
  'credits-25': 1260,
  'credits-50': 2510,
  'credits-100': 5010,
};

/** Код из последнего письма о привязке Telegram. */
function codeFromMail(mail: MailMessage | undefined): string {
  const match = /: (\d{6})/.exec(mail?.text ?? '');
  assert.ok(match, 'в письме есть шестизначный код');
  return match[1]!;
}

// ───────────── базовые кирпичики ─────────────

test('initData мини-приложения: подпись и срок действия проверяются', () => {
  const now = Date.parse('2026-10-13T12:00:00Z');
  const signed = signInitData(
    {
      auth_date: String(now / 1000 - 60),
      user: JSON.stringify({ id: 42, first_name: 'Ivan', username: 'ivan' }),
    },
    TOKEN,
  );
  assert.equal(validateInitData(signed, TOKEN, { now })?.user.id, 42);
  assert.equal(validateInitData(signed, 'other:token', { now }), null);
  assert.equal(validateInitData(signed.replace('ivan', 'admin'), TOKEN, { now }), null);
  assert.equal(validateInitData(signed, TOKEN, { now: now + 2 * DAY_MS }), null);
});

test('коды привязки и payload счёта', () => {
  const codes = new TelegramLinkCodes();
  const code = codes.issue('user-1', 0);
  assert.equal(codes.consume(code, 1000), 'user-1');
  assert.equal(codes.consume(code, 1000), null);

  const raw = encodePayload({
    planId: 'pro',
    stars: 1670,
    invoiceId: 'stars_1_ab',
    userId: '7f3c2a10-1111-2222-3333-444455556666',
    recurring: true,
  });
  assert.ok(raw.length <= 128);
  assert.equal(decodePayload(raw)?.recurring, true);
  assert.equal(decodePayload('v1|free|10|x|u'), null);

  const auth = new TelegramAuthRequests();
  const claim = auth.issueClaimCode(7, 'x', 0);
  assert.match(claim.code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.deepEqual(auth.consumeClaimCode(claim.code.toLowerCase(), 1000), {
    telegramUserId: 7,
    username: 'x',
  });
  assert.equal(auth.consumeClaimCode(claim.code, 1000), null);
});

// ───────────── вход и привязка ─────────────

test('входа на сайт через Telegram нет: запрос входа отклоняется, аккаунт не создаётся', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const usersBefore = h.userStore.list().length;
  const site = await h.signup();

  for (const body of [{ mode: 'login' }, {}]) {
    for (const headers of [
      { 'Content-Type': 'application/json' },
      { 'Content-Type': 'application/json', Authorization: `Bearer ${site.token}` },
    ]) {
      const res = await fetch(`${h.server.baseUrl}/api/auth/telegram/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 410);
      assert.equal((await readJson<ApiErrorBody>(res)).error.code, 'telegram_login_disabled');
    }
  }
  assert.equal(h.userStore.list().length, usersBefore + 1, 'создан только аккаунт с сайта');
});

test('привязка из настроек: подтверждение в боте, код из кабинета; ссылок входа из кабинета нет', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const site = await h.signup();
  const auth = { Authorization: `Bearer ${site.token}`, 'Content-Type': 'application/json' };

  const unauthorized = await fetch(`${h.server.baseUrl}/api/auth/telegram/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'link' }),
  });
  assert.equal(unauthorized.status, 401);

  const start = await readJson<{ requestId: string; botUrl: string }>(
    await fetch(`${h.server.baseUrl}/api/auth/telegram/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ mode: 'link' }),
    }),
  );
  const code = start.botUrl.split('start=auth_')[1]!;
  await h.message(7101, `/start auth_${code}`);
  assert.match(
    String(h.bot.last('sendMessage')!.body.text),
    new RegExp(site.user.email.replace(/[.]/g, '\\.')),
  );
  await h.callback(7101, `auth:y:${code}`);
  assert.equal(h.userStore.findByTelegramChatId(7101)?.id, site.user.id);
  const linkPoll = await readJson<{ status: string; mode: string; token?: string }>(
    await fetch(`${h.server.baseUrl}/api/auth/telegram/poll/${start.requestId}`),
  );
  assert.deepEqual(
    [linkPoll.status, linkPoll.mode, linkPoll.token],
    ['approved', 'link', undefined],
  );

  // Код из кабинета для второго аккаунта (например, вход через Google на другом устройстве).
  const other = await h.signup();
  const claim = await h.mini<{ code: string }>('link-code', { initData: h.initData(7202) });
  const claimed = await fetch(`${h.server.baseUrl}/api/auth/telegram/claim`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: claim.body.code }),
  });
  assert.equal(claimed.status, 200);
  assert.equal(h.userStore.findByTelegramChatId(7202)?.id, other.user.id);
  const reused = await fetch(`${h.server.baseUrl}/api/auth/telegram/claim`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: claim.body.code }),
  });
  assert.equal(reused.status, 400);

  // Кабинет не открывает сайт уже войдя: одноразовых ссылок входа больше нет.
  const session = await h.mini<{ token: string }>('session', { initData: h.initData(7202) });
  const magic = await h.mini<ApiErrorBody>('site-login', { next: '/settings' }, session.body.token);
  assert.equal(magic.status, 404);
  const exchange = await fetch(`${h.server.baseUrl}/api/auth/telegram/magic`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'anything' }),
  });
  assert.equal(exchange.status, 404);
});

test('кабинет: регистрации в Telegram нет, привязка по коду из письма', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const guest = await h.mini<{ linked: boolean }>('session', { initData: h.initData(7301) });
  assert.equal(guest.body.linked, false);
  // Создать аккаунт из Telegram больше нельзя.
  const register = await h.mini<ApiErrorBody>('register', { initData: h.initData(7301) });
  assert.equal(register.status, 404);

  const site = await h.signup();
  const bad = await h.mini<ApiErrorBody>('email-code', {
    initData: h.initData(7301),
    email: 'не почта',
  });
  assert.equal(bad.status, 400);

  // Незнакомая почта: ответ тот же, но письма нет (адреса не перебрать).
  const unknown = await h.mini<{ sent: boolean }>('email-code', {
    initData: h.initData(7301),
    email: 'nobody@example.com',
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.sent, true);
  assert.equal(h.mails.length, 0);

  const sent = await h.mini<{ sent: boolean }>('email-code', {
    initData: h.initData(7301, 'Мария'),
    email: ` ${site.user.email.toUpperCase()} `,
  });
  assert.equal(sent.status, 200);
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0]!.to, site.user.email);
  assert.match(h.mails[0]!.text, /@anna/);
  assert.match(h.mails[0]!.text, /Никому не сообщайте/);
  const code = codeFromMail(h.mails[0]);

  // Повторно сразу нельзя.
  const tooSoon = await h.mini<ApiErrorBody>('email-code', {
    initData: h.initData(7301),
    email: site.user.email,
  });
  assert.equal(tooSoon.status, 429);

  // Чужой Telegram этим кодом не воспользуется.
  const foreign = await h.mini<ApiErrorBody>('email-verify', { initData: h.initData(7399), code });
  assert.equal(foreign.status, 400);

  const wrong = await h.mini<ApiErrorBody>('email-verify', {
    initData: h.initData(7301),
    code: code === '000000' ? '111111' : '000000',
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error.code, 'code_invalid');

  const linked = await h.mini<{ linked: boolean; token: string } & MiniState>('email-verify', {
    initData: h.initData(7301),
    code: code.split('').join(' '),
  });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.linked, true);
  assert.equal(linked.body.user.id, site.user.id);
  assert.equal(h.userStore.findByTelegramChatId(7301)?.id, site.user.id);
  // Владелец почты узнаёт о привязке.
  assert.match(h.mails.at(-1)!.subject, /привязан Telegram/);
  // Код одноразовый.
  const reused = await h.mini<ApiErrorBody>('email-verify', { initData: h.initData(7301), code });
  assert.equal(reused.status, 400);

  const forged = await h.mini<ApiErrorBody>('session', {
    initData: h.initData(7301).replace('Anna', 'Eve'),
  });
  assert.equal(forged.status, 401);
});

test('кабинет: код сгорает после 5 неверных попыток, служебные адреса Telegram не принимаются', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const site = await h.signup();
  await h.mini('email-code', { initData: h.initData(7501), email: site.user.email });
  const code = codeFromMail(h.mails.at(-1));
  const wrongCode = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i += 1) {
    const r = await h.mini<ApiErrorBody>('email-verify', {
      initData: h.initData(7501),
      code: wrongCode,
    });
    assert.equal(r.body.error.code, 'code_invalid');
  }
  const burned = await h.mini<ApiErrorBody>('email-verify', {
    initData: h.initData(7501),
    code: wrongCode,
  });
  assert.equal(burned.body.error.code, 'code_attempts');
  const late = await h.mini<ApiErrorBody>('email-verify', { initData: h.initData(7501), code });
  assert.equal(late.body.error.code, 'code_missing');
  assert.equal(h.userStore.findByTelegramChatId(7501), null);

  // Старый аккаунт, созданный когда-то в Telegram: вход работает, из него можно выйти
  // и вернуться, а его служебный адрес не годится для кода.
  const legacy = h.userStore.create(telegramAccountEmail(7601), 'legacy-password-123456', 'Мария');
  h.userStore.linkTelegram(legacy.id, 7601, 'maria');
  const mailsBefore = h.mails.length;
  await h.mini('email-code', { initData: h.initData(7602), email: legacy.email });
  assert.equal(h.mails.length, mailsBefore);
  const legacySession = await h.mini<{ linked: boolean; token: string } & MiniState>('session', {
    initData: h.initData(7601),
  });
  assert.equal(legacySession.body.linked, true);
  assert.equal(legacySession.body.user.telegramOnly, true);
  const unlink = await h.mini<{ ok: boolean }>('unlink', {}, legacySession.body.token);
  assert.equal(unlink.status, 200);
  assert.equal(h.userStore.findByTelegramChatId(7601), null);

  // После выхода новый аккаунт не создаётся: кабинет предлагает вернуться в прежний.
  const usersBefore = h.userStore.list().length;
  const out = await h.mini<{ linked: boolean; previousAccount: { name: string } | null }>(
    'session',
    { initData: h.initData(7601) },
  );
  assert.equal(out.body.linked, false);
  assert.equal(out.body.previousAccount?.name, 'Мария');
  assert.equal(h.userStore.list().length, usersBefore);

  // Чужой Telegram вернуть этот аккаунт не может.
  const stranger = await h.mini<ApiErrorBody>('restore', { initData: h.initData(7603) });
  assert.equal(stranger.status, 404);

  const back = await h.mini<{ linked: boolean } & MiniState>('restore', {
    initData: h.initData(7601),
  });
  assert.equal(back.body.linked, true);
  assert.equal(back.body.user.id, legacy.id);
  assert.equal(h.userStore.list().length, usersBefore);
});

// ───────────── оплата, продление, смена тарифа ─────────────

/** Баланс покупателя в кредитах (пробные кредиты выдаются при первом обращении). */
const creditsOf = (h: Awaited<ReturnType<typeof harness>>, userId: string, plan = 'free') =>
  Math.round(h.billingService.credits.balance(userId, plan as 'free').remainingUsd * 1000);

test('оплата пакета звёздами по счёту, выставленному раньше: чек в журнале, повторная доставка не дублирует, кредиты на год', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(7401);
  const pack = CREDIT_PACKS[1]!;

  const { payload, stars } = h.issuedPackInvoice(buyer.user.id, pack.id);
  assert.equal(decodePayload(payload)?.packId, pack.id);

  // Перед списанием сумма сверяется со счётом.
  await h.send({
    pre_checkout_query: {
      id: 'pc',
      from: { id: 7401, first_name: 'Ivan' },
      currency: 'XTR',
      total_amount: 10,
      invoice_payload: payload,
    },
  });
  assert.equal(h.bot.last('answerPreCheckoutQuery')?.body.ok, false);

  await h.pay(7401, payload, stars, 'ch-1');
  await h.pay(7401, payload, stars, 'ch-1'); // повторная доставка
  const grants = h.billingService.ledger.credits
    .allOf(buyer.user.id)
    .filter((grant) => grant.kind === 'pack');
  assert.equal(grants.length, 1, 'повторная доставка не начисляет второй раз');
  assert.equal(grants[0]?.amountUsd, pack.credits / 1000);
  assert.ok(
    Math.abs(Date.parse(grants[0]!.expiresAt) - (Date.now() + 365 * DAY_MS)) < 60_000,
    'кредиты действуют год',
  );
  assert.equal(creditsOf(h, buyer.user.id), pack.credits + TRIAL_CREDITS);
  assert.equal(
    h.subscriptionStore.get(buyer.user.id).plan,
    'free',
    'подписка не появляется: куплены кредиты, а не тариф',
  );
  assert.match(String(h.bot.last('sendMessage')!.body.text), /Начислили <b>4[  ]700<\/b> кредитов/);

  const state = await h.mini<MiniState>('state', undefined, token);
  assert.equal(state.body.payments.length, 1);
  assert.equal(state.body.payments[0]!.refundOption.kind, 'request');
  assert.equal(state.body.credits.balance, pack.credits + TRIAL_CREDITS);
  assert.equal(state.body.credits.trialCredits, TRIAL_CREDITS);
  assert.equal(state.body.credits.validDays, 365);
  // Пакетов и курса звёзд в кабинете больше нет; новый счёт не выставляется.
  assert.equal('packs' in state.body, false);
  assert.equal('rate' in state.body, false);
  const fresh = await h.mini<ApiErrorBody>('invoice', { packId: pack.id }, token);
  assert.equal(fresh.status, 503);
  assert.equal(fresh.body.error.code, 'feature_unavailable');
  assert.equal(h.bot.all('createInvoiceLink').length, 0);
});

test('прежняя подписка: счёт на тариф, выставленный до перехода на кредиты, засчитывается один раз', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const buyer = await h.signup();
  const invoice = h.invoiceStore.createTelegramStarsInvoice(
    buyer.user.id,
    'plus',
    0,
    460,
    'ketner_test_bot',
  );
  const payload = encodePayload({
    planId: 'plus',
    stars: invoice.starsAmount,
    invoiceId: invoice.id,
    userId: buyer.user.id,
  });
  assert.equal(h.bot.validatePayment('XTR', invoice.starsAmount, payload).ok, true);
  await h.pay(7411, payload, invoice.starsAmount, 'legacy-1');
  await h.pay(7411, payload, invoice.starsAmount, 'legacy-1');
  const sub = h.subscriptionStore.get(buyer.user.id);
  assert.equal(sub.plan, 'plus');
  assert.ok(Math.abs(Date.parse(sub.renewsAt!) - (Date.now() + 30 * DAY_MS)) < 60_000);
  assert.equal(
    h.billingService.ledger.credits.allOf(buyer.user.id).filter((g) => g.kind === 'plan').length,
    1,
  );
  // Оплаченный счёт повторно не принимается.
  assert.equal(h.bot.validatePayment('XTR', invoice.starsAmount, payload).ok, false);
});

test('автопродление звёздами у прежних подписчиков отключается, включить его снова нельзя', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(7501);

  const ends = new Date(Date.now() + 20 * DAY_MS).toISOString();
  h.subscriptionStore.set({ userId: buyer.user.id, plan: 'pro', status: 'active', renewsAt: ends });
  await h.billingService.startStarsSubscription({
    userId: buyer.user.id,
    planId: 'pro',
    telegramUserId: 7501,
    chargeId: 'sub-1',
    invoiceId: 'i',
    stars: 1670,
    nextChargeAt: ends,
  });
  let state = await h.mini<MiniState>('state', undefined, token);
  assert.equal(state.body.autoRenew?.status, 'active');

  // При запуске бот отключает автопродление у всех: оплаченный срок доживает, новых списаний нет.
  await h.bot.stopLegacyAutoRenewals();
  assert.deepEqual(h.bot.last('editUserStarSubscription')!.body, {
    user_id: 7501,
    telegram_payment_charge_id: 'sub-1',
    is_canceled: true,
  });
  state = await h.mini<MiniState>('state', undefined, token);
  assert.equal(state.body.autoRenew?.status, 'canceled');
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro');
  assert.equal(Date.parse(h.subscriptionStore.get(buyer.user.id).renewsAt!), Date.parse(ends));

  // Включить автопродление нельзя: подписок больше нет.
  const enable = await h.mini<ApiErrorBody>('auto-renew', { enabled: true }, token);
  assert.equal(enable.status, 410);
  assert.equal(enable.body.error.code, 'subscriptions_discontinued');
});

// ───────────── возвраты ─────────────

test('возврат звёзд: только после одобрения администратора, затем кредиты пакета снимаются', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(7601);
  const pack = CREDIT_PACKS[2]!;
  const issued = h.issuedPackInvoice(buyer.user.id, pack.id);
  await h.pay(7601, issued.payload, issued.stars, 'rf-1');
  assert.equal(creditsOf(h, buyer.user.id), pack.credits + TRIAL_CREDITS);

  const paymentId = encodeURIComponent('stars:rf-1');
  const refund = await h.mini<{ outcome: string } & MiniState>(
    `payments/${paymentId}/refund`,
    { reason: 'Не подошло' },
    token,
  );
  assert.equal(refund.body.outcome, 'requested');
  assert.equal(
    h.bot.all('refundStarPayment').length,
    0,
    'без решения администратора звёзды не возвращаются',
  );
  assert.equal(creditsOf(h, buyer.user.id), pack.credits + TRIAL_CREDITS, 'кредиты на месте');
  assert.equal(refund.body.payments[0]!.status, 'refund_requested');

  await h.billingService.decideRefund('stars:rf-1', true);
  assert.deepEqual(h.bot.last('refundStarPayment')!.body, {
    user_id: 7601,
    telegram_payment_charge_id: 'rf-1',
  });
  assert.equal(creditsOf(h, buyer.user.id), TRIAL_CREDITS, 'остались только пробные кредиты');
  assert.equal(h.billingService.credits.hasPurchased(buyer.user.id), false, 'полный доступ снят');
  const after = await h.mini<MiniState>('state', undefined, token);
  assert.equal(after.body.payments[0]!.status, 'refunded');
  assert.deepEqual(after.body.payments[0]!.refundOption, { kind: 'none', reason: 'refunded' });

  const again = await h.mini<ApiErrorBody>(`payments/${paymentId}/refund`, {}, token);
  assert.equal(again.body.error.code, 'refund_refunded');
});

/** Запись об ответе модели — так выглядит «использование» для правил возврата. */
function useModel(usageStore: UsageStore, userId: string, status: 'success' | 'error' = 'success') {
  usageStore.recordUsage({
    userId,
    conversationId: 'c1',
    modelId: 'ketner-mini',
    provider: 'openrouter' as never,
    inputTokens: 10,
    outputTokens: 20,
    estimatedCost: 0,
    latencyMs: 100,
    status,
  });
}

test('возврат: только 14 дней и без единого запроса к моделям', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(7650);

  // Оплата 15 дней назад — срок вышел.
  h.billingService.grant(
    buyer.user.id,
    'plus',
    {
      id: 'stars:old-1',
      method: 'stars',
      amount: 600,
      currency: 'XTR',
      chargeId: 'old-1',
      telegramUserId: 7650,
    },
    Date.now() - 15 * DAY_MS,
  );
  const expired = await h.mini<ApiErrorBody>(
    `payments/${encodeURIComponent('stars:old-1')}/refund`,
    { reason: 'Не подошло' },
    token,
  );
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error.code, 'refund_expired');

  // Свежая оплата, но модель уже ответила — вернуть нельзя.
  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'stars:used-1',
    method: 'stars',
    amount: 1670,
    currency: 'XTR',
    chargeId: 'used-1',
    telegramUserId: 7650,
  });
  const fresh = h.billingService.findPayment('stars:used-1')!;
  assert.deepEqual(h.billingService.refundOption(fresh), { kind: 'request' });
  // Ошибка модели использованием не считается.
  useModel(h.usageStore, buyer.user.id, 'error');
  assert.deepEqual(h.billingService.refundOption(fresh), { kind: 'request' });
  useModel(h.usageStore, buyer.user.id);
  assert.deepEqual(h.billingService.refundOption(fresh), { kind: 'none', reason: 'used' });
  const used = await h.mini<ApiErrorBody>(
    `payments/${encodeURIComponent('stars:used-1')}/refund`,
    {},
    token,
  );
  assert.equal(used.body.error.code, 'refund_used');
  assert.match(used.body.error.message, /14 дней/);
  assert.equal(h.bot.all('refundStarPayment').length, 0);
});

test('возврат криптовалюты: заявка администратору, решение кнопкой в боте или в кабинете', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const admin = await h.linkedBuyer(7701);
  h.userStore.setAdmin(admin.buyer.user.id, true);
  const { buyer, token } = await h.linkedBuyer(7702);

  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'crypto:c-1',
    method: 'crypto',
    amount: 25,
    currency: 'USD',
  });
  assert.deepEqual(h.billingService.refundOption(h.billingService.findPayment('crypto:c-1')!), {
    kind: 'request',
  });
  const requested = await h.mini<{ outcome: string }>(
    `payments/${encodeURIComponent('crypto:c-1')}/refund`,
    { reason: 'Ошибся тарифом', comment: 'Хотел Plus' },
    token,
  );
  assert.equal(requested.body.outcome, 'requested');
  const adminMessage = h.bot.all('sendMessage').find((call) => call.body.chat_id === 7701)!;
  assert.match(String(adminMessage.body.text), /Заявка на возврат/);
  assert.match(String(adminMessage.body.text), /Хотел Plus/);
  assert.match(String(adminMessage.body.text), /Запросов к моделям после оплаты: 0/);
  const buttons = (
    adminMessage.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data?: string }>> }
  ).inline_keyboard[0]!;
  const approve = buttons[0]!.callback_data!;
  assert.match(approve, /^rf:y:/);

  // Не администратор нажать не может.
  await h.callback(7702, approve);
  assert.equal(h.billingService.findPayment('crypto:c-1')?.status, 'refund_requested');

  // Кабинет администратора видит заявку и сколько клиент успел воспользоваться.
  const list = await h.mini<{ refunds: Array<{ id: string; usedRequests: number }> }>(
    'admin/refunds',
    undefined,
    admin.token,
  );
  assert.deepEqual(
    list.body.refunds.map((refund) => [refund.id, refund.usedRequests]),
    [['crypto:c-1', 0]],
  );
  const forbidden = await h.mini<ApiErrorBody>('admin/refunds', undefined, token);
  assert.equal(forbidden.status, 403);

  await h.callback(7701, approve);
  assert.equal(h.billingService.findPayment('crypto:c-1')?.status, 'refunded');
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'free');

  // Вторая заявка — отказ из кабинета администратора с пояснением.
  h.billingService.grant(buyer.user.id, 'plus', {
    id: 'crypto:c-2',
    method: 'crypto',
    amount: 9,
    currency: 'USD',
  });
  await h.mini(`payments/${encodeURIComponent('crypto:c-2')}/refund`, { reason: 'Другое' }, token);
  const decided = await h.mini<{ payment: { status: string } }>(
    `admin/refunds/${encodeURIComponent('crypto:c-2')}`,
    { approve: false, note: 'Перевод не найден' },
    admin.token,
  );
  assert.equal(decided.body.payment.status, 'refund_declined');
  assert.match(
    String(
      h.bot
        .all('sendMessage')
        .filter((call) => call.body.chat_id === 7702)
        .at(-1)!.body.text,
    ),
    /Перевод не найден/,
  );
});

test('возврат, оформленный Telegram (refunded_payment), снимает кредиты пакета', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7801);
  const { payload, stars } = h.issuedPackInvoice(buyer.user.id, 'credits-5');
  await h.pay(7801, payload, stars, 'tg-ref');
  assert.equal(creditsOf(h, buyer.user.id), 2300 + TRIAL_CREDITS);
  await h.send({
    message: {
      message_id: 3,
      date: 0,
      chat: { id: 7801, type: 'private' },
      refunded_payment: {
        currency: 'XTR',
        total_amount: stars,
        invoice_payload: payload,
        telegram_payment_charge_id: 'tg-ref',
      },
    },
  });
  assert.equal(h.billingService.findPayment('stars:tg-ref')?.status, 'refunded');
  assert.equal(creditsOf(h, buyer.user.id), TRIAL_CREDITS);
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'free');
});

// ───────────── бот: команды и напоминания ─────────────

test('бот: /start ведёт в кабинет, /paysupport и /terms объясняют возвраты', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  await h.message(7901, '/start');
  const start = h.bot.last('sendMessage')!;
  const button = (
    start.body.reply_markup as { inline_keyboard: Array<Array<{ web_app?: { url: string } }>> }
  ).inline_keyboard[0]![0]!;
  assert.equal(button.web_app?.url, 'https://ketner.org/tg');
  await h.message(7901, '/paysupport');
  assert.match(
    String(h.bot.last('sendMessage')!.body.text),
    /в течение 14 дней, пока ни один кредит пакета не потрачен/,
  );
  await h.message(7901, '/terms');
  const terms = String(h.bot.last('sendMessage')!.body.text);
  assert.match(terms, /оплата не возвращается/);
  assert.match(terms, /Пробные кредиты расходуются первыми/);
  // Задача 0b: тарифы вместо пакетов; условия возврата — для пакетов, купленных раньше.
  assert.match(terms, /Start \$10, Growth \$29, Business \$89, Scale \$235 в месяц/);
  assert.match(terms, /Автоматических списаний нет/);
  assert.match(terms, /Пакеты кредитов больше не продаются/);
  assert.match(terms, /Возвраты за пакеты кредитов/);
  assert.doesNotMatch(terms, /покупаются пакетами|\+15%|Ketner Code открыты/);
});

test('Telegram Business (шаг 1a): бот только наблюдает, клиентам не пишет; /business — владельцу', async (t) => {
  const h = await harness();
  t.after(() => {
    setTelegramBusinessEnabledForTests(null);
    return h.server.close();
  });
  const owner = await h.signup();
  h.userStore.linkTelegram(owner.user.id, 8101, 'owner');
  const connection = {
    id: 'biz-conn-1',
    user: { id: 8101, first_name: 'Owner' },
    user_chat_id: 8101,
    date: 0,
    rights: { can_reply: true },
    is_enabled: true,
  };
  const customerMessage = {
    message_id: 5,
    business_connection_id: 'biz-conn-1',
    from: { id: 8202, first_name: 'Client' },
    chat: { id: 8202, type: 'private' },
    date: 0,
    text: '<a href="https://evil.example">/start</a>',
  };

  // Выключатель выключен (по умолчанию): подписки нет, обновления пропускаются, /business — меню.
  setTelegramBusinessEnabledForTests(false);
  assert.equal((await h.send({ business_connection: connection })).status, 200);
  assert.equal((await h.send({ business_message: customerMessage })).status, 200);
  assert.equal(h.bot.all('sendMessage').length, 0);
  assert.equal(h.bot.all('getBusinessConnection').length, 0);
  await h.message(8101, '/business');
  assert.doesNotMatch(String(h.bot.last('sendMessage')!.body.text), /Что видит бот/);

  setTelegramBusinessEnabledForTests(true);
  const before = h.bot.calls.length;
  await h.send({ business_connection: connection });
  const notice = h.bot.last('sendMessage')!;
  assert.equal(notice.body.chat_id, 8101);
  assert.match(String(notice.body.text), /Бот Ketner подключён/);
  assert.doesNotMatch(String(notice.body.text), /не найден/);
  await h.send({ business_message: customerMessage });
  await h.send({ business_message: { ...customerMessage, from: connection.user, text: 'Да' } });
  // Ни одного сообщения в чат клиента и от имени владельца (business_connection_id).
  const after = h.bot.calls.slice(before);
  assert.equal(after.length, 1);
  assert.ok(after.every((call) => call.body.chat_id !== 8202 && !call.body.business_connection_id));

  await h.message(8101, '/business');
  const report = String(h.bot.last('sendMessage')!.body.text);
  assert.match(report, /Сообщений клиентов: 1/);
  assert.match(report, /Ваших собственных сообщений: 1/);
  assert.doesNotMatch(report, /evil/);
  // «Manage Bot» из чата с клиентом: /start bizChat<id> — тот же отчёт, а не меню.
  await h.message(8101, '/start bizChat8202');
  assert.match(String(h.bot.last('sendMessage')!.body.text), /Что видит бот/);
  // Не владелец: инструкция, как подключить.
  await h.message(8303, '/business');
  assert.match(String(h.bot.last('sendMessage')!.body.text), /не подключён/);
});

test('Telegram Business (шаг 1c-1): подключение в базе, привязка позже, выбор агента кнопкой', async (t) => {
  const h = await harness();
  t.after(() => {
    setTelegramBusinessEnabledForTests(null);
    return h.server.close();
  });
  setTelegramBusinessEnabledForTests(true);
  const owner = await h.signup();
  const { buyer: stranger } = await h.linkedBuyer(8412);
  const store = new MemoryBusinessConnectionStore();
  const agents = [
    { id: 'sol-1', name: 'Салон <b>жирный</b>' },
    { id: 'sol-2', name: 'Доставка' },
  ];
  h.bot.attachBusinessConnections(
    new BusinessConnections({
      store: () => store,
      userByTelegram: (id) => h.userStore.findByTelegramChatId(id),
      agentsOf: async (userId) => (userId === owner.user.id ? agents : []),
      botUsername: () => h.bot.botUsername,
      siteUrl: () => 'https://ketner.org',
      log: () => {},
    }),
  );
  const connection = {
    id: 'biz-conn-9',
    user: { id: 8411, first_name: 'Owner' },
    user_chat_id: 8411,
    date: 0,
    rights: { can_reply: true },
    is_enabled: true,
  };

  // Telegram ещё не привязан: подключение ждёт, бот подсказывает привязать.
  await h.send({ business_connection: connection });
  assert.match(
    String(h.bot.last('sendMessage')!.body.text),
    /Аккаунт Ketner с этим Telegram не найден/,
  );
  assert.equal(store.rows.get('biz-conn-9')?.status, 'pending_link');

  // Привязал — подключение его, бот просит выбрать агента кнопками.
  const sentBefore = h.bot.all('sendMessage').length;
  h.bot.linkTelegram(owner.user.id, 8411, 'owner');
  for (let i = 0; i < 50 && h.bot.all('sendMessage').length === sentBefore; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const ask = h.bot.last('sendMessage')!;
  assert.equal(ask.body.chat_id, 8411);
  assert.match(String(ask.body.text), /Какой агент будет отвечать/);
  const keyboard = (
    ask.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }
  ).inline_keyboard;
  assert.deepEqual(
    keyboard.map((row) => row[0]!.callback_data),
    ['bz:a:sol-1', 'bz:a:sol-2'],
  );
  assert.equal(store.rows.get('biz-conn-9')?.userId, owner.user.id);

  // Чужой аккаунт и непривязанный чат — без выбора.
  await h.callback(8412, 'bz:a:sol-1');
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, 'Агент не найден');
  assert.ok(stranger.user.id);
  await h.callback(1234568, 'bz:a:sol-1');
  assert.match(String(h.bot.last('answerCallbackQuery')?.body.text), /не привязан/);
  assert.equal(store.rows.get('biz-conn-9')?.solutionId, null);

  // Владелец выбирает — агент сохранён, сообщение без кнопок, имя экранировано.
  await h.callback(8411, 'bz:a:sol-1');
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, '✅ Агент выбран');
  const edited = h.bot.last('editMessageText')!;
  assert.equal(edited.body.message_id, 9);
  assert.match(String(edited.body.text), /агент «Салон &lt;b&gt;жирный&lt;\/b&gt;»/);
  assert.equal(edited.body.reply_markup, undefined);
  assert.equal(store.rows.get('biz-conn-9')?.solutionId, 'sol-1');

  // Ни одного сообщения клиентам и от имени владельца.
  assert.ok(h.bot.calls.every((call) => !call.body.business_connection_id));

  // Выключатель выключен — кнопка ничего не меняет.
  setTelegramBusinessEnabledForTests(false);
  await h.callback(8411, 'bz:a:sol-2');
  assert.match(String(h.bot.last('answerCallbackQuery')?.body.text), /Сейчас выбрать нельзя/);
  assert.equal(store.rows.get('biz-conn-9')?.solutionId, 'sol-1');
});

test('Telegram Business (шаг 1c-2a): сообщение клиента — в обработчик ответов; ответ — от имени владельца', async (t) => {
  const h = await harness();
  t.after(() => {
    setTelegramBusinessEnabledForTests(null);
    return h.server.close();
  });
  const received: Array<{ updateId: number; text?: string }> = [];
  h.bot.attachBusinessReplies({
    onMessage: async (updateId: number, message: { text?: string }) => {
      received.push({ updateId, text: message.text });
      return 'accepted';
    },
  } as unknown as Parameters<typeof h.bot.attachBusinessReplies>[0]);
  const customerMessage = {
    message_id: 5,
    business_connection_id: 'biz-conn-2',
    from: { id: 8502, first_name: 'Client' },
    chat: { id: 8502, type: 'private' },
    date: 0,
    text: 'Сколько стоит?',
  };
  setTelegramBusinessEnabledForTests(false);
  await h.send({ business_message: customerMessage });
  assert.equal(received.length, 0, 'выключатель выключен — не обрабатывается');
  setTelegramBusinessEnabledForTests(true);
  assert.equal((await h.send({ business_message: customerMessage })).status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.text, 'Сколько стоит?');
  // Изменённое сообщение — не новый вопрос.
  await h.send({ edited_business_message: { ...customerMessage, text: 'Сколько стоит стрижка?' } });
  assert.equal(received.length, 1);

  assert.equal(await h.bot.sendBusinessMessage('biz-conn-2', 8502, '<b>Цена</b> 2000'), true);
  const sent = h.bot.last('sendMessage')!;
  assert.deepEqual(sent.body, {
    business_connection_id: 'biz-conn-2',
    chat_id: 8502,
    text: '<b>Цена</b> 2000',
    link_preview_options: { is_disabled: true },
  });
  // Простой текст (без parse_mode): HTML клиенту не разбирается.
});

test('напоминания: с автопродлением — о списании, отключённые — не приходят', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(8001);
  const ends = new Date(Date.now() + 2.5 * DAY_MS).toISOString();
  h.subscriptionStore.set({
    userId: buyer.user.id,
    plan: 'plus',
    status: 'active',
    renewsAt: ends,
  });
  await h.billingService.startStarsSubscription({
    userId: buyer.user.id,
    planId: 'plus',
    telegramUserId: 8001,
    chargeId: 'c',
    invoiceId: 'i',
    stars: 600,
    nextChargeAt: ends,
  });
  assert.equal(await h.bot.sendRenewalReminders(), 1);
  assert.match(String(h.bot.last('sendMessage')!.body.text), /автоматически продлим/);
  assert.equal(await h.bot.sendRenewalReminders(), 0);

  const other = await h.linkedBuyer(8002);
  h.subscriptionStore.set({
    userId: other.buyer.user.id,
    plan: 'pro',
    status: 'active',
    renewsAt: ends,
  });
  await h.mini('prefs', { reminders: false }, other.token);
  assert.equal(await h.bot.sendRenewalReminders(), 0);
  void token;
});

test('пакет за звёзды: оплата засчитывается один раз, возврат возможен, пока из пакета ничего не потрачено', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const buyer = await h.signup();
  const pack = CREDIT_PACKS[4]!;

  const { invoice, payload } = h.issuedPackInvoice(buyer.user.id, pack.id);
  assert.equal(h.bot.validatePayment('XTR', invoice.starsAmount, payload).ok, true);
  await h.pay(777001, payload, invoice.starsAmount, 'charge-pack-1');
  await h.pay(777001, payload, invoice.starsAmount, 'charge-pack-1');
  const credits = h.billingService.ledger.credits;
  const packGrants = credits.allOf(buyer.user.id).filter((grant) => grant.kind === 'pack');
  assert.equal(packGrants.length, 1, 'повторная доставка не начисляет второй раз');
  assert.equal(packGrants[0]?.amountUsd, 57.5);
  assert.equal(creditsOf(h, buyer.user.id), 57_500 + TRIAL_CREDITS);
  assert.equal(
    h.bot.validatePayment('XTR', invoice.starsAmount, payload).ok,
    false,
    'счёт оплачен',
  );

  // Возврат: пробные кредиты тратятся первыми и не мешают; как только тронут пакет — нет.
  const payment = h.billingService.findPayment('stars:charge-pack-1')!;
  assert.equal(payment.packId, pack.id);
  assert.deepEqual(h.billingService.refundOption(payment), { kind: 'request' });
  credits.debit(buyer.user.id, 0.1);
  assert.deepEqual(
    h.billingService.refundOption(payment),
    { kind: 'request' },
    'списаны пробные кредиты, пакет цел',
  );
  credits.debit(buyer.user.id, 0.2);
  assert.deepEqual(h.billingService.refundOption(payment), { kind: 'none', reason: 'used' });
});

test('пакет за звёзды: возврат неиспользованного пакета снимает кредиты, подписку не трогает', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const buyer = await h.signup();
  h.billingService.grant(buyer.user.id, 'plus', {
    id: 'crypto:plan-plus',
    method: 'crypto',
    amount: 9,
    currency: 'USD',
  });
  const { payment } = h.billingService.grantPack(buyer.user.id, 'credits-5', {
    id: 'stars:pack-refund',
    method: 'stars',
    amount: 260,
    currency: 'XTR',
    chargeId: 'pack-refund',
    telegramUserId: 777002,
  });
  assert.equal(creditsOf(h, buyer.user.id, 'plus'), 3000 + 200 + 2300);
  const result = await h.billingService.requestRefund(buyer.user.id, payment.id);
  assert.equal(result.outcome, 'requested');
  await h.billingService.decideRefund(payment.id, true);
  assert.equal(h.billingService.findPayment(payment.id)?.status, 'refunded');
  const credits = h.billingService.ledger.credits;
  assert.equal(
    credits.balanceOf(buyer.user.id).remainingUsd,
    3 + 0.2,
    'пакет снят, кредиты тарифа Plus и бонус за крипту на месте',
  );
  assert.equal(credits.get(payment.id)?.status, 'revoked');
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'plus');
});

test('пакет за звёзды: нельзя вернуть пакет, из которого уже тратили кредиты', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(7701);
  const { payment } = h.billingService.grantPack(buyer.user.id, 'credits-10', {
    id: 'stars:pack-used',
    method: 'stars',
    amount: 510,
    currency: 'XTR',
    chargeId: 'pack-used',
    telegramUserId: 7701,
  });
  creditsOf(h, buyer.user.id); // пробные кредиты выдаются при первом обращении
  h.billingService.credits.charge(buyer.user.id, 0.5); // пробные 0.2 и ещё 0.3 из пакета
  const used = await h.mini<ApiErrorBody>(
    `payments/${encodeURIComponent(payment.id)}/refund`,
    {},
    token,
  );
  assert.equal(used.status, 409);
  assert.equal(used.body.error.code, 'refund_used');
  assert.equal(h.bot.all('refundStarPayment').length, 0);
});

test('бонус за крипту: оплата Trybit даёт бонус к кредитам тарифа, звёзды — нет, возврат отзывает оба гранта', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const buyer = await h.signup();
  const credits = h.billingService.ledger.credits;
  const grantsOf = (paymentId: string) =>
    credits
      .allOf(buyer.user.id)
      .filter((grant) => grant.paymentId === paymentId)
      .sort((a, b) => a.kind.localeCompare(b.kind));

  // Оплата звёздами: только кредиты тарифа, бонуса нет.
  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'stars:bonus-1',
    method: 'stars',
    amount: 1350,
    currency: 'XTR',
  });
  assert.deepEqual(
    grantsOf('stars:bonus-1').map((grant) => [grant.kind, grant.amountUsd]),
    [['plan', 11]],
  );

  // Продление криптой: кредиты тарифа и бонус +1 200 кредитов; повторная доставка ничего не добавляет.
  const crypto = { id: 'crypto:bonus-2', method: 'crypto', amount: 25, currency: 'USD' } as const;
  h.billingService.grant(buyer.user.id, 'pro', crypto);
  h.billingService.grant(buyer.user.id, 'pro', crypto);
  assert.deepEqual(
    grantsOf('crypto:bonus-2').map((grant) => [grant.kind, grant.amountUsd]),
    [
      ['bonus', 1.2],
      ['plan', 11],
    ],
  );
  assert.equal(credits.balanceOf(buyer.user.id).remainingUsd, 11 + 11 + 1.2);

  // Бонус и кредиты тарифа живут оплаченный период и ещё один (перенос остатка).
  const [bonus] = grantsOf('crypto:bonus-2');
  const sub = h.subscriptionStore.get(buyer.user.id);
  assert.equal(
    Date.parse(bonus!.expiresAt),
    Date.parse(sub.renewsAt!) + 30 * DAY_MS,
    'кредиты сгорают через период после конца подписки',
  );

  // Возврат криптоплатежа отзывает и тариф, и бонус.
  const payment = h.billingService.findPayment('crypto:bonus-2')!;
  const result = await h.billingService.requestRefund(buyer.user.id, payment.id);
  assert.equal(result.outcome, 'requested');
  await h.billingService.decideRefund(payment.id, true);
  assert.deepEqual(
    grantsOf('crypto:bonus-2').map((grant) => grant.status),
    ['revoked', 'revoked'],
  );
  assert.equal(credits.balanceOf(buyer.user.id).remainingUsd, 11);
});

test('админ: /clearpayments @username очищает историю оплат, тариф не трогает', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const admin = await h.linkedBuyer(7801);
  h.userStore.setAdmin(admin.buyer.user.id, true);
  const { buyer } = await h.linkedBuyer(7802);
  h.userStore.linkTelegram(buyer.user.id, 7802, 'DjksKejd');
  for (const id of ['stars:x-1', 'stars:x-2']) {
    h.billingService.grant(buyer.user.id, 'pro', {
      id,
      method: 'stars',
      amount: 100,
      currency: 'XTR',
    });
  }
  assert.equal(h.billingService.paymentsOf(buyer.user.id).length, 2);

  // Не администратор не может.
  await h.message(7802, '/clearpayments @djkskejd');
  assert.equal(h.billingService.paymentsOf(buyer.user.id).length, 2);

  await h.message(7801, '/clearpayments @djkskejd');
  assert.equal(h.billingService.paymentsOf(buyer.user.id).length, 0);
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro');
  const reply = h.bot
    .all('sendMessage')
    .filter((call) => call.body.chat_id === 7801)
    .at(-1)!;
  assert.match(String(reply.body.text), /удалено записей — 2/);
});

test('админ: /resetplan @username обнуляет тариф только после подтверждения', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const admin = await h.linkedBuyer(7901);
  h.userStore.setAdmin(admin.buyer.user.id, true);
  const { buyer } = await h.linkedBuyer(7902);
  h.userStore.linkTelegram(buyer.user.id, 7902, 'resetme');
  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'stars:r-1',
    method: 'stars',
    amount: 100,
    currency: 'XTR',
  });

  // Не администратор не может.
  await h.message(7902, '/resetplan @resetme');
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro');

  await h.message(7901, '/resetplan @resetme');
  const ask = h.bot
    .all('sendMessage')
    .filter((call) => call.body.chat_id === 7901)
    .at(-1)!;
  assert.match(String(ask.body.text), /Обнулить тариф @resetme/);
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro', 'без подтверждения не меняется');
  const [yes, no] = (
    ask.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
  ).inline_keyboard[0]!;

  await h.callback(7901, no!.callback_data);
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro');

  // Чужая кнопка не сработает.
  await h.callback(7902, yes!.callback_data);
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro');

  await h.callback(7901, yes!.callback_data);
  const sub = h.subscriptionStore.get(buyer.user.id);
  assert.equal(sub.plan, 'free');
  assert.equal(sub.renewsAt, null);
  assert.equal(h.billingService.paymentsOf(buyer.user.id).length, 1, 'история оплат не тронута');
  assert.match(String(h.bot.last('editMessageText')?.body.text), /обнулён/);
});

test('администратор бота — и по флагу, и по адресу из ADMIN_EMAILS; непривязанному — подсказка', async (t) => {
  assert.equal(isBotAdmin({ isAdmin: false, email: 'test-admin@example.com' }), true);
  assert.equal(isBotAdmin({ isAdmin: true, email: 'someone@example.com' }), true);
  assert.equal(isBotAdmin({ isAdmin: false, email: 'someone@example.com' }), false);
  assert.equal(isBotAdmin(null), false);

  const h = await harness();
  t.after(() => h.server.close());
  const before = h.bot.all('sendInvoice').length;
  await h.message(7941, '/topup');
  assert.equal(h.bot.all('sendInvoice').length, before);
  const reply = h.bot
    .all('sendMessage')
    .filter((call) => call.body.chat_id === 7941)
    .at(-1)!;
  assert.match(String(reply.body.text), /не привязан к аккаунту Ketner/);
});

test('админ: /topup выставляет счёт в звёздах на баланс бота, тариф не меняется', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const admin = await h.linkedBuyer(7931);
  h.userStore.setAdmin(admin.buyer.user.id, true);
  await h.linkedBuyer(7932);

  // Не администратор: счёта нет.
  const before = h.bot.all('sendInvoice').length;
  await h.message(7932, '/topup 950');
  assert.equal(h.bot.all('sendInvoice').length, before);

  // Неверное число: подсказка, счёта нет.
  await h.message(7931, '/topup abc');
  assert.equal(h.bot.all('sendInvoice').length, before);

  await h.message(7931, '/topup');
  const invoice = h.bot.last('sendInvoice')!;
  assert.equal(invoice.body.chat_id, 7931);
  assert.equal(invoice.body.currency, 'XTR');
  assert.deepEqual(invoice.body.prices, [{ label: 'Звёзды', amount: 950 }]);
  const payload = String(invoice.body.payload);

  // Окно оплаты: принимается даже при закрытой оплате звёздами, но только у этого администратора.
  await h.send({
    pre_checkout_query: {
      id: 'pcq-topup-other',
      from: { id: 7932, first_name: 'Ivan' },
      currency: 'XTR',
      total_amount: 950,
      invoice_payload: payload,
    },
  });
  assert.equal(h.bot.last('answerPreCheckoutQuery')!.body.ok, false);
  await h.send({
    pre_checkout_query: {
      id: 'pcq-topup-amount',
      from: { id: 7931, first_name: 'Ivan' },
      currency: 'XTR',
      total_amount: 1,
      invoice_payload: payload,
    },
  });
  assert.equal(h.bot.last('answerPreCheckoutQuery')!.body.ok, false);
  await h.send({
    pre_checkout_query: {
      id: 'pcq-topup',
      from: { id: 7931, first_name: 'Ivan' },
      currency: 'XTR',
      total_amount: 950,
      invoice_payload: payload,
    },
  });
  const answer = h.bot.last('answerPreCheckoutQuery')!;
  assert.equal(answer.body.pre_checkout_query_id, 'pcq-topup');
  assert.equal(answer.body.ok, true);

  const planBefore = h.subscriptionStore.get(admin.buyer.user.id).plan;
  await h.pay(7931, payload, 950, 'tg-topup-1');
  assert.equal(h.subscriptionStore.get(admin.buyer.user.id).plan, planBefore);
  assert.equal(h.billingService.paymentsOf(admin.buyer.user.id).length, 0, 'это не покупка');
  const reply = h.bot
    .all('sendMessage')
    .filter((call) => call.body.chat_id === 7931)
    .at(-1)!;
  assert.match(String(reply.body.text), /зачислено 950 ⭐/);
});

test('удалить чек из истории может только администратор', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(8101);
  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'stars:d-1',
    method: 'stars',
    amount: 100,
    currency: 'XTR',
  });
  const path = `payments/${encodeURIComponent('stars:d-1')}`;
  const denied = await h.mini(path, undefined, token, 'DELETE');
  assert.equal(denied.status, 403);
  assert.equal(h.billingService.paymentsOf(buyer.user.id).length, 1);

  h.userStore.setAdmin(buyer.user.id, true);
  const deleted = await h.mini<MiniState>(path, undefined, token, 'DELETE');
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.payments.length, 0);
  assert.equal(h.subscriptionStore.get(buyer.user.id).plan, 'pro', 'тариф не меняется');
  const missing = await h.mini(path, undefined, token, 'DELETE');
  assert.equal(missing.status, 404);
});

/** Бот поддержки с закреплённым чатом администратора; отправленное складывается в массивы. */
function recordingSupportBot(adminChatId: number) {
  const store = createSupportStore(join(mkdtempSync(join(tmpdir(), 'ketner-sup-')), 's.json'));
  const bot = new TelegramSupportBotService({ supportStore: store, botToken: '', adminChatId });
  const sent: Array<{ chatId: number | string; text: string; extra: Record<string, unknown> }> = [];
  const edits: string[] = [];
  bot.sendMessage = async (chatId, text, extra = {}) => {
    sent.push({ chatId, text, extra });
    return { message_id: 5000 + sent.length };
  };
  bot.answerCallbackQuery = async () => true;
  bot.editMessageText = async (_chat, _id, text) => {
    edits.push(text);
    return true;
  };
  return { bot, store, sent, edits };
}

const supportMessage = (
  chatId: number,
  text: string,
  replyTo?: { message_id: number; text?: string },
): TelegramUpdate => ({
  update_id: Date.now(),
  message: {
    message_id: 77,
    date: 0,
    chat: { id: chatId, type: 'private' },
    from: { id: chatId, first_name: 'Admin', username: 'boss' },
    text,
    ...(replyTo ? { reply_to_message: replyTo } : {}),
  },
});

test('возврат: заявка приходит в бот поддержки, ответ Reply доходит клиенту, решение кнопкой', async (t) => {
  const support = recordingSupportBot(9900);
  const h = await harness({ supportBotService: support.bot, supportStore: support.store });
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(9901);
  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'crypto:sup-1',
    method: 'crypto',
    amount: 25,
    currency: 'USD',
  });
  const requested = await h.mini<{ outcome: string }>(
    `payments/${encodeURIComponent('crypto:sup-1')}/refund`,
    { reason: 'Не подошло', comment: 'Медленно отвечает' },
    token,
  );
  assert.equal(requested.body.outcome, 'requested');

  // Заявка — в чат поддержки администратора, с кнопками; в бот оплаты админам не дублируется.
  const notice = support.sent.find((m) => m.chatId === 9900 && /Заявка на возврат/.test(m.text))!;
  assert.ok(notice, 'заявка пришла в бот поддержки');
  assert.match(notice.text, /Медленно отвечает/);
  const ref = /R-([A-Za-z0-9_-]{16})/.exec(notice.text)![1]!;
  const keyboard = (
    notice.extra.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    }
  ).inline_keyboard[0]!;
  assert.equal(keyboard[0]!.callback_data, `rf:y:${ref}`);

  // Клиент пишет из кабинета — сообщение в заявке и в чате поддержки.
  const fromUser = await h.mini<
    MiniState & { payments: Array<{ refund: { messages?: unknown[] } }> }
  >(
    `payments/${encodeURIComponent('crypto:sup-1')}/refund/message`,
    { text: 'Когда вернёте?' },
    token,
  );
  assert.equal(fromUser.status, 200);
  assert.equal(fromUser.body.payments[0]!.refund.messages?.length, 1);
  assert.ok(support.sent.some((m) => m.chatId === 9900 && m.text.includes('Когда вернёте?')));

  // Администратор отвечает Reply на заявку — клиенту в бот оплаты и в кабинет.
  const noticeId = 5000 + support.sent.indexOf(notice) + 1;
  await support.bot.processUpdate(
    supportMessage(9900, 'Проверим и вернём сегодня', { message_id: noticeId, text: 'x' }),
  );
  const toClient = h.bot
    .all('sendMessage')
    .filter((call) => call.body.chat_id === 9901)
    .at(-1)!;
  assert.match(String(toClient.body.text), /Поддержка ответила/);
  assert.match(String(toClient.body.text), /Проверим и вернём сегодня/);
  const state = await h.mini<{
    payments: Array<{ refund: { messages: Array<{ from: string }> } }>;
  }>('state', undefined, token);
  assert.deepEqual(
    state.body.payments[0]!.refund.messages.map((m) => m.from),
    ['user', 'admin'],
  );

  // Reply после перезапуска (связь сообщения потеряна) — номер заявки берётся из текста.
  await support.bot.processUpdate(
    supportMessage(9900, 'Ещё уточнение', { message_id: 1, text: `Заявка · R-${ref}` }),
  );
  assert.ok(
    h.bot.all('sendMessage').some((call) => String(call.body.text).includes('Ещё уточнение')),
  );

  // Посторонний нажать кнопку не может.
  await support.bot.processUpdate({
    update_id: 1,
    callback_query: {
      id: 'x',
      from: { id: 1234, first_name: 'Чужой' },
      message: { message_id: noticeId, chat: { id: 1234 } },
      data: `rf:y:${ref}`,
    },
  });
  assert.equal(h.billingService.findPayment('crypto:sup-1')?.status, 'refund_requested');

  await support.bot.processUpdate({
    update_id: 2,
    callback_query: {
      id: 'y',
      from: { id: 9900, first_name: 'Admin' },
      message: { message_id: noticeId, chat: { id: 9900 }, text: 'Заявка' },
      data: `rf:y:${ref}`,
    },
  });
  assert.equal(h.billingService.findPayment('crypto:sup-1')?.status, 'refunded');
  assert.match(support.edits.at(-1)!, /Возврат оформлен/);

  // /refunds — открытых заявок больше нет.
  await support.bot.processUpdate(supportMessage(9900, '/refunds'));
  assert.match(support.sent.at(-1)!.text, /Открытых заявок на возврат нет/);
});

test('возврат звёзд: заявка с кнопками в бот поддержки, звёзды — только после «Одобрить»', async (t) => {
  const support = recordingSupportBot(9910);
  const h = await harness({ supportBotService: support.bot, supportStore: support.store });
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(9911);
  h.billingService.grant(buyer.user.id, 'pro', {
    id: 'stars:auto-1',
    method: 'stars',
    amount: 1260,
    currency: 'XTR',
    chargeId: 'auto-1',
    telegramUserId: 9911,
  });
  const result = await h.mini<{ outcome: string }>(
    `payments/${encodeURIComponent('stars:auto-1')}/refund`,
    { reason: 'Не подошло' },
    token,
  );
  assert.equal(result.body.outcome, 'requested');
  assert.equal(h.bot.all('refundStarPayment').length, 0);
  const notice = support.sent.find((m) => m.chatId === 9910 && /Заявка на возврат/.test(m.text))!;
  assert.ok(notice);
  const ref = /R-([A-Za-z0-9_-]{16})/.exec(notice.text)![1]!;
  await support.bot.processUpdate({
    update_id: 3,
    callback_query: {
      id: 'z',
      from: { id: 9910, first_name: 'Admin' },
      message: { message_id: 5001, chat: { id: 9910 }, text: 'Заявка' },
      data: `rf:y:${ref}`,
    },
  });
  assert.deepEqual(h.bot.last('refundStarPayment')!.body, {
    user_id: 9911,
    telegram_payment_charge_id: 'auto-1',
  });
  assert.equal(h.billingService.findPayment('stars:auto-1')?.status, 'refunded');
});

test('сообщение по возврату: только своя заявка и только при наличии заявки', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const a = await h.linkedBuyer(9921);
  const b = await h.linkedBuyer(9922);
  h.billingService.grant(a.buyer.user.id, 'pro', {
    id: 'crypto:own-1',
    method: 'crypto',
    amount: 25,
    currency: 'USD',
  });
  const path = `payments/${encodeURIComponent('crypto:own-1')}/refund/message`;
  const noRefund = await h.mini(path, { text: 'Привет' }, a.token);
  assert.equal(noRefund.status, 404);
  await h.mini(`payments/${encodeURIComponent('crypto:own-1')}/refund`, { reason: 'x' }, a.token);
  const stranger = await h.mini(path, { text: 'Привет' }, b.token);
  assert.equal(stranger.status, 404);
  const empty = await h.mini(path, { text: '   ' }, a.token);
  assert.equal(empty.status, 400);
});

test('бот поддержки: уведомления администратору сайта без SUPPORT_ADMIN_CHAT_ID (переживают деплой)', async (t) => {
  const store = createSupportStore(join(mkdtempSync(join(tmpdir(), 'ketner-sup-')), 's.json'));
  const sent: Array<{ chatId: number | string; text: string }> = [];
  const userStoreRef: { current?: { list(): User[] } } = {};
  const support = new TelegramSupportBotService({
    supportStore: store,
    botToken: '',
    userStore: { list: () => userStoreRef.current!.list() },
  });
  support.sendMessage = async (chatId, text) => {
    sent.push({ chatId, text });
    return { message_id: 7000 + sent.length };
  };
  const h = await harness({ supportBotService: support, supportStore: store });
  userStoreRef.current = h.userStore;
  t.after(() => h.server.close());
  const admin = await h.linkedBuyer(9931);
  h.userStore.setAdmin(admin.buyer.user.id, true);
  assert.equal(store.getAdminChatId(), undefined, 'чат поддержки после «деплоя» пуст');

  // Обращение в поддержку приходит администратору сайта.
  await support.processUpdate(supportMessage(5551, 'Не работает вход'));
  assert.ok(sent.some((m) => m.chatId === 9931 && /Новое сообщение в поддержку/.test(m.text)));

  // Новая оплата — тоже.
  const { buyer } = await h.linkedBuyer(9932);
  h.billingService.grant(buyer.user.id, 'plus', {
    id: 'stars:n-1',
    method: 'stars',
    amount: 460,
    currency: 'XTR',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const paid = sent.find((m) => m.chatId === 9931 && /Новая оплата/.test(m.text));
  assert.ok(paid, 'уведомление об оплате');
  assert.match(paid.text, /Plus · 460 ⭐/);

  // Администратор сайта в боте поддержки — оператор, а не клиент.
  const result = await support.processUpdate(supportMessage(9931, '/refunds'));
  assert.equal(result.action, 'admin_refunds_list_sent');
});

// ───────────── звёзды закрыты (product-switches.ts) ─────────────

test('звёзды закрыты: новых счетов и оплат нет, прежняя оплата возвращается как раньше', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  // Оплата прошла, пока звёзды принимались.
  const { buyer, token } = await h.linkedBuyer(7991);
  const { payload, stars } = h.issuedPackInvoice(buyer.user.id, 'credits-5');
  await h.pay(7991, payload, stars, 'tg-closed');
  assert.equal(creditsOf(h, buyer.user.id), 2300 + TRIAL_CREDITS);

  setProductSwitchForTests('stars', false);
  t.after(() => setProductSwitchForTests('stars', true));

  // Сайт и мини-приложение счёт не выставляют: 503 до проверки входа.
  const site = await fetch(`${h.server.baseUrl}/api/billing/telegram-stars/create-invoice`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyer.token}` },
    body: JSON.stringify({ packId: 'credits-5' }),
  });
  assert.equal(site.status, 503);
  assert.equal((await readJson<ApiErrorBody>(site)).error.code, 'feature_unavailable');
  const linksBefore = h.bot.all('createInvoiceLink').length;
  const mini = await h.mini<ApiErrorBody>('invoice', { packId: 'credits-5' }, token);
  assert.equal(mini.status, 503);
  assert.equal(mini.body.error.code, 'feature_unavailable');
  assert.equal(h.bot.all('createInvoiceLink').length, linksBefore, 'ссылка на оплату не создана');

  // Окно оплаты по старому счёту Telegram закрывает отказом.
  await h.send({
    pre_checkout_query: {
      id: 'pcq-closed',
      from: { id: 7991, first_name: 'Ivan' },
      currency: 'XTR',
      total_amount: stars,
      invoice_payload: payload,
    },
  });
  const answer = h.bot.last('answerPreCheckoutQuery')!;
  assert.equal(answer.body.pre_checkout_query_id, 'pcq-closed');
  assert.equal(answer.body.ok, false);
  assert.match(String(answer.body.error_message), /больше не принимается/);

  // Ссылка на оплату с сайта: объяснение вместо счёта.
  const invoicesBefore = h.bot.all('sendInvoice').length;
  await h.message(7992, '/start stars_old');
  const reply = h.bot
    .all('sendMessage')
    .filter((call) => call.body.chat_id === 7992)
    .map((call) => String(call.body.text));
  assert.deepEqual(reply.length, 1);
  assert.match(reply[0]!, /больше не принимается/);
  assert.equal(h.bot.all('sendInvoice').length, invoicesBefore);

  // Возврат прежнего платежа, оформленный Telegram, снимает кредиты пакета как раньше.
  await h.send({
    message: {
      message_id: 3,
      date: 0,
      chat: { id: 7991, type: 'private' },
      refunded_payment: {
        currency: 'XTR',
        total_amount: stars,
        invoice_payload: payload,
        telegram_payment_charge_id: 'tg-closed',
      },
    },
  });
  assert.equal(h.billingService.findPayment('stars:tg-closed')?.status, 'refunded');
  assert.equal(creditsOf(h, buyer.user.id), TRIAL_CREDITS);
});

test('звёзды закрыты: возврат по заявке — после одобрения администратора, как раньше', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer, token } = await h.linkedBuyer(7993);
  const { payload, stars } = h.issuedPackInvoice(buyer.user.id, 'credits-5');
  await h.pay(7993, payload, stars, 'tg-closed-2');

  setProductSwitchForTests('stars', false);
  t.after(() => setProductSwitchForTests('stars', true));

  const refund = await h.mini<{ outcome: string } & MiniState>(
    `payments/${encodeURIComponent('stars:tg-closed-2')}/refund`,
    { reason: 'Не подошло' },
    token,
  );
  assert.equal(refund.body.outcome, 'requested');
  assert.equal(h.bot.all('refundStarPayment').length, 0, 'без решения администратора — ничего');

  await h.billingService.decideRefund('stars:tg-closed-2', true);
  assert.deepEqual(h.bot.last('refundStarPayment')!.body, {
    user_id: 7993,
    telegram_payment_charge_id: 'tg-closed-2',
  });
  assert.equal(creditsOf(h, buyer.user.id), TRIAL_CREDITS);
});

test('пакеты не продаются (задача 0b): в боте нет баланса и покупки кредитов, кнопка ведёт к тарифам', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  await h.linkedBuyer(7995);
  setProductSwitchForTests('packs', false);
  t.after(() => setProductSwitchForTests('packs', true));

  await h.message(7995, '/status');
  const status = h.bot.last('sendMessage')!;
  const text = String(status.body.text);
  assert.match(text, /Ваш аккаунт/);
  assert.doesNotMatch(text, /кредит/i);
  const button = (
    status.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; url?: string }>> }
  ).inline_keyboard[0]![0]!;
  assert.equal(button.text, '💼 Тарифы');
  assert.match(String(button.url), /\/pricing$/);

  await h.message(7995, '/start');
  assert.doesNotMatch(String(h.bot.last('sendMessage')!.body.text), /кредит/i);
});

test('сообщение владельцу в Telegram: только при привязке; сбой Telegram — исключение', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7996);
  assert.equal(h.bot.canNotifyUser(buyer.user.id), true);
  assert.equal(h.bot.canNotifyUser('no-such-user'), false);

  await h.bot.notifyOwner(buyer.user.id, '<b>Ketner: использовано 80%</b>');
  const sent = h.bot.last('sendMessage')!;
  assert.equal(String(sent.body.chat_id), '7996');
  assert.equal(sent.body.text, '<b>Ketner: использовано 80%</b>');

  await assert.rejects(() => h.bot.notifyOwner('no-such-user', 'x'), /не привязан/);

  // Telegram ответил ошибкой (callApi вернул null) — исключение, чтобы предупреждение повторилось.
  h.bot.callApi = async <T>() => null as T | null;
  await assert.rejects(() => h.bot.notifyOwner(buyer.user.id, 'x'), /не принял/);
});

test('запись агента ждёт владельца: кнопки в Telegram, решает только владелец записи', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7997);
  const { buyer: stranger } = await h.linkedBuyer(7998);
  const id = 'bk' + 'a'.repeat(24);
  await h.bot.notifyOwnerDecision(buyer.user.id, 'Новая запись: Стрижка', id);
  const sent = h.bot.last('sendMessage')!;
  const keyboard = (sent.body.reply_markup as { inline_keyboard: { callback_data?: string }[][] })
    .inline_keyboard;
  assert.deepEqual(
    keyboard[0]!.map((button) => button.callback_data),
    [`bk:y:${id}`, `bk:n:${id}`],
  );
  assert.ok(Buffer.byteLength(`bk:y:${id}`) <= 64);

  const decisions: Array<[string, string, boolean]> = [];
  h.bot.attachBookingDecisions({
    decide: async (userId, bookingId, approve) => {
      decisions.push([userId, bookingId, approve]);
      return userId === buyer.user.id
        ? { ok: true, message: 'Подтверждено. Клиенту отправлено сообщение.' }
        : { ok: false, message: 'Запись не найдена' };
    },
  });
  // Чужой аккаунт: решение спрашивается от его имени и получает «не найдена».
  await h.callback(7998, `bk:y:${id}`);
  assert.deepEqual(decisions.at(-1), [stranger.user.id, id, true]);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, 'Запись не найдена');
  // Непривязанный чат — без решения.
  const before = decisions.length;
  await h.callback(1234567, `bk:n:${id}`);
  assert.equal(decisions.length, before);
  assert.match(String(h.bot.last('answerCallbackQuery')?.body.text), /не привязан/);
  // Владелец: решение, кнопки снимаются, итог — в сообщении.
  await h.callback(7997, `bk:n:${id}`);
  assert.deepEqual(decisions.at(-1), [buyer.user.id, id, false]);
  const edited = h.bot.last('editMessageText')!;
  assert.match(String(edited.body.text), /Подтверждено\. Клиенту отправлено сообщение\./);
  assert.equal(edited.body.reply_markup, undefined);
});

test('действие сценария ждёт владельца: кнопки ac:, решает привязанный аккаунт', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7981);
  const id = 'ac' + 'a'.repeat(24);
  await h.bot.notifyScenarioDecision(buyer.user.id, 'Добавить строку?', id);
  const keyboard = (
    h.bot.last('sendMessage')!.body.reply_markup as {
      inline_keyboard: { callback_data?: string }[][];
    }
  ).inline_keyboard;
  assert.deepEqual(
    keyboard[0]!.map((button) => button.callback_data),
    [`ac:y:${id}`, `ac:n:${id}`],
  );

  const decisions: Array<[string, string, boolean]> = [];
  h.bot.attachBookingDecisions({ decide: async () => assert.fail('это не запись') });
  h.bot.attachScenarioDecisions({
    decide: async (...args) => {
      decisions.push(args);
      return { ok: true, message: 'Готово' };
    },
  });
  await h.callback(1234567, `ac:y:${id}`);
  assert.deepEqual(decisions, [], 'чат не привязан');
  await h.callback(7981, `ac:x:${id}`);
  assert.deepEqual(decisions, [], 'незнакомое решение');
  await h.callback(7981, `ac:y:${id}`);
  assert.deepEqual(decisions, [[buyer.user.id, id, true]]);
  assert.match(String(h.bot.last('editMessageText')!.body.text), /Готово/);
});

test('«Запомнить?»: кнопки bf:, решает привязанный аккаунт; цена из настроек — без «Запомнить»', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7982);
  const id = 'bf' + 'a'.repeat(24);
  const link = { text: 'Изменить', url: 'https://ketner.org/solutions/s1/knowledge' };
  const buttons = async (remember: boolean) => {
    await h.bot.notifyFactProposal(buyer.user.id, 'Запомнить?', id, { remember, link });
    const markup = h.bot.last('sendMessage')!.body.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string; url?: string }>>;
    };
    return markup.inline_keyboard.flat().map((button) => button.callback_data ?? button.url);
  };
  assert.deepEqual(await buttons(true), [`bf:y:${id}`, `bf:n:${id}`, link.url]);
  assert.deepEqual(await buttons(false), [link.url, `bf:n:${id}`]);

  const decisions: Array<[string, string, boolean]> = [];
  h.bot.attachBookingDecisions({ decide: async () => assert.fail('это не запись') });
  h.bot.attachFactDecisions({
    decide: async (...args) => {
      decisions.push(args);
      return { ok: true, message: '✅ Запомнил' };
    },
  });
  await h.callback(1234567, `bf:y:${id}`);
  assert.deepEqual(decisions, [], 'чат не привязан');
  await h.callback(7982, `bf:n:${id}`);
  assert.deepEqual(decisions, [[buyer.user.id, id, false]]);
});

test('поручения: только свои слова привязанного аккаунта; закрыто — прежний ответ', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7983);
  const seen: unknown[][] = [];
  const state = { open: true };
  const reply = { html: 'Готово', buttons: [[{ text: 'Вернуть', callback_data: 'cm:e:1' }]] };
  h.bot.attachOwnerCommands({
    text: async (...args) => {
      seen.push(args);
      return state.open ? reply : null;
    },
    button: async (...args) => {
      seen.push(args);
      return reply;
    },
  });
  const last = () => String(h.bot.last('sendMessage')!.body.text);
  await h.message(7983, 'Выключи заявки с сайта');
  assert.deepEqual(seen, [[buyer.user.id, 'Выключи заявки с сайта', 'tg:7983:1']]);
  assert.equal(last(), 'Готово');
  assert.match(JSON.stringify(h.bot.last('sendMessage')!.body.reply_markup), /cm:e:1/);

  // Незнакомый чат, пересланное, команда со слешем — не поручения.
  await h.message(1234568, 'Выключи заявки с сайта');
  await h.message(7983, '/unknown');
  await h.send({
    message: {
      message_id: 2,
      date: 0,
      chat: { id: 7983, type: 'private' },
      from: { id: 7983, first_name: 'Ivan' },
      text: 'Включи всё',
      forward_origin: { type: 'user' },
    },
  });
  assert.match(last(), /Пересланное не выполняю/);
  await h.callback(1234568, 'cm:e:1');
  assert.equal(seen.length, 1);
  await h.callback(7983, 'cm:e:1');
  assert.deepEqual(seen[1], [buyer.user.id, 'cm:e:1']);

  state.open = false;
  await h.message(7983, 'Выключи заявки с сайта');
  assert.match(last(), /Всё управление — в кабинете/);
});

test('кнопка просит текст: вопрос с force_reply, ответ на него — не поручение', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7984);
  const seen: unknown[][] = [];
  h.bot.attachOwnerCommands({
    text: async (...args) => {
      seen.push(['text', ...args]);
      return { html: 'Поручение', buttons: [] };
    },
    button: async () => ({ html: 'Ваш текст?', buttons: [], ask: 'ac1' }),
    asked: async (...args) => {
      seen.push(['asked', ...args]);
    },
    answered: async (...args) => {
      seen.push(['answered', ...args]);
      return args[1] === 41 ? { html: 'Ушло', buttons: [] } : null;
    },
  });
  await h.callback(7984, 'cm:g:e:ac1');
  assert.match(JSON.stringify(h.bot.last('sendMessage')!.body.reply_markup), /force_reply/);
  assert.deepEqual(seen.shift()!.slice(0, 3), ['asked', buyer.user.id, 'ac1']);
  const reply = (to: number) =>
    h.send({
      message: {
        message_id: 50,
        date: 0,
        chat: { id: 7984, type: 'private' },
        from: { id: 7984, first_name: 'Ivan' },
        text: 'Свой текст',
        reply_to_message: { message_id: to, text: 'Ваш текст?' },
      },
    });
  await reply(41);
  assert.deepEqual(seen, [['answered', buyer.user.id, 41, 'Свой текст']]);
  assert.equal(h.bot.last('sendMessage')!.body.text, 'Ушло');
  await reply(40);
  assert.equal(h.bot.last('sendMessage')!.body.text, 'Поручение');
});

test('«Черновик»: кнопки в боте Ketner, «Исправить» — ответом на вопрос бота, решает только владелец', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7987);
  const { buyer: stranger } = await h.linkedBuyer(7988);
  const id = 'dr' + 'a'.repeat(24);
  // Текст уже экранирован (builder/draft-mode.ts) — бот отправляет его как есть, с кнопками.
  const html = 'Клиент: «&#60;a href=&#34;x&#34;&#62;»';
  const sentTo = await h.bot.notifyDraft(
    buyer.user.id,
    html,
    id,
    'https://ketner.org/solutions/s1',
  );
  const sent = h.bot.last('sendMessage')!;
  assert.deepEqual(sentTo, { chatId: 7987, messageId: 1000 + h.bot.calls.length });
  assert.equal(sent.body.text, html);
  assert.equal(sent.body.parse_mode, 'HTML');
  const keyboard = (
    sent.body.reply_markup as {
      inline_keyboard: { callback_data?: string; url?: string; web_app?: { url: string } }[][];
    }
  ).inline_keyboard;
  assert.deepEqual(
    keyboard[0]!.map((button) => button.callback_data),
    [`dr:s:${id}`, `dr:e:${id}`],
  );
  assert.equal(keyboard[1]![0]!.url, 'https://ketner.org/solutions/s1');
  // «Все входящие» — вкладка Mini App (шаг 3a-3).
  assert.equal(keyboard[1]![1]!.web_app?.url, `${h.bot.miniAppUrl}?tab=inbox`);
  assert.match(h.bot.miniAppUrl, /^https:\/\//);
  assert.ok(Buffer.byteLength(`dr:s:${id}`) <= 64);
  // Не привязан — ничего не отправляется.
  assert.equal(await h.bot.notifyDraft('nobody', html, id, 'https://ketner.org'), null);
  // Утренняя сводка по почте: одна кнопка — «Входящие» в Mini App; не привязан — исключение.
  await h.bot.notifyMailDigest(buyer.user.id, html);
  const digest = h.bot.last('sendMessage')!.body;
  assert.equal(digest.text, html);
  assert.deepEqual(digest.reply_markup, {
    inline_keyboard: [
      [{ text: '📥 Все входящие', web_app: { url: `${h.bot.miniAppUrl}?tab=inbox` } }],
    ],
  });
  await assert.rejects(h.bot.notifyMailDigest('nobody', html), /не привязан/);
  // Ссылка не https (локально) — без кнопки-ссылки: Telegram её не примет.
  await h.bot.notifyDraft(buyer.user.id, html, id, 'http://localhost:5173/solutions/s1');
  const local = h.bot.last('sendMessage')!.body.reply_markup as {
    inline_keyboard: { url?: string; web_app?: unknown }[][];
  };
  assert.equal(local.inline_keyboard.length, 2);
  assert.ok(
    local.inline_keyboard[1]!.every((button) => button.url === undefined && button.web_app),
  );

  const calls: string[] = [];
  let prompt: number | null = null;
  h.bot.attachDraftDecisions({
    send: async (userId, draftId) => {
      calls.push(`send:${userId}:${draftId}`);
      return userId === buyer.user.id
        ? { ok: true, message: '✅ Отправлено клиенту' }
        : { ok: false, message: 'Черновик не найден.' };
    },
    editable: async (userId) =>
      userId === buyer.user.id
        ? { ok: true, message: '' }
        : { ok: false, message: 'Черновик не найден.' },
    rememberPrompt: async (userId, draftId, promptMessageId) => {
      calls.push(`prompt:${userId}:${draftId}`);
      prompt = promptMessageId;
      return true;
    },
    edit: async (userId, chatId, promptMessageId, text) => {
      if (userId !== buyer.user.id || chatId !== 7987 || promptMessageId !== prompt) return null;
      calls.push(`edit:${text}`);
      return { ok: true, message: '✏️ Исправленный ответ отправлен клиенту.' };
    },
    awaitingEdit: async (userId) => userId === buyer.user.id && prompt !== null,
  });

  // Чужой аккаунт: решение спрашивается от его имени и получает «не найден».
  await h.callback(7988, `dr:s:${id}`);
  assert.equal(calls.at(-1), `send:${stranger.user.id}:${id}`);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, 'Черновик не найден.');
  await h.callback(7988, `dr:e:${id}`);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.show_alert, true);
  // Непривязанный чат — без решения.
  const before = calls.length;
  await h.callback(1234567, `dr:s:${id}`);
  assert.equal(calls.length, before);
  assert.match(String(h.bot.last('answerCallbackQuery')?.body.text), /не привязан/);

  // «Исправить»: вопрос с force_reply, его номер запомнен.
  await h.callback(7987, `dr:e:${id}`);
  const ask = h.bot.last('sendMessage')!;
  assert.match(String(ask.body.text), /^Напишите ответ клиенту ответом на это сообщение/);
  assert.deepEqual(ask.body.reply_markup, {
    force_reply: true,
    input_field_placeholder: 'Ответ клиенту',
  });
  assert.equal(calls.at(-1), `prompt:${buyer.user.id}:${id}`);
  // Написал не ответом — подсказка, клиенту ничего.
  await h.message(7987, 'Доставка есть <b>завтра</b>');
  assert.match(String(h.bot.last('sendMessage')?.body.text), /ответьте именно на сообщение/);
  assert.ok(!calls.some((call) => call.startsWith('edit:')));
  // Ответ на вопрос бота — исправление уходит.
  await h.send({
    message: {
      message_id: 50,
      date: 0,
      chat: { id: 7987, type: 'private' },
      from: { id: 7987, first_name: 'Ivan' },
      text: 'Доставка есть <b>завтра</b>',
      reply_to_message: { message_id: prompt!, text: String(ask.body.text) },
    },
  });
  assert.equal(calls.at(-1), 'edit:Доставка есть <b>завтра</b>');
  assert.equal(h.bot.last('sendMessage')?.body.text, '✏️ Исправленный ответ отправлен клиенту.');
  // Ответ на старый вопрос «Исправить» (черновик решён или срок вышел) — понятный отказ.
  prompt = -1;
  await h.send({
    message: {
      message_id: 51,
      date: 0,
      chat: { id: 7987, type: 'private' },
      from: { id: 7987, first_name: 'Ivan' },
      text: 'Ещё вариант',
      reply_to_message: { message_id: 4242, text: String(ask.body.text) },
    },
  });
  assert.match(String(h.bot.last('sendMessage')?.body.text), /уже решён или срок вышел/);

  // «Отправить» владельцем — ответ на нажатие; итог в сообщение дописывает сервис (closeDraft).
  await h.callback(7987, `dr:s:${id}`);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, '✅ Отправлено клиенту');
  await h.bot.closeDraft(7987, 9, 'итог <b>✅ Отправлено</b>', 'https://ketner.org/solutions/s1');
  const closed = h.bot.last('editMessageText')!;
  assert.equal(closed.body.text, 'итог <b>✅ Отправлено</b>');
  assert.deepEqual(closed.body.reply_markup, {
    inline_keyboard: [[{ text: 'Открыть в Ketner', url: 'https://ketner.org/solutions/s1' }]],
  });
});

test('напоминание замолчавшему клиенту: кнопки владельцу; решает только он; кнопки снимаются', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7993);
  const { buyer: stranger } = await h.linkedBuyer(7994);
  const id = `fu${'0a'.repeat(12)}`;
  const link = 'https://ketner.org/solutions/s1?conversation=c1#conversations';
  const notice = { id, html: 'Клиент: «1 &#60; 2»', solutionId: 's1', conversationId: 'c1' };
  const rows = () =>
    (
      h.bot.last('sendMessage')!.body.reply_markup as {
        inline_keyboard: { callback_data?: string; url?: string }[][];
      }
    ).inline_keyboard;
  await h.bot.notifyFollowup(buyer.user.id, { ...notice, delivery: 'bot' }, link);
  assert.equal(h.bot.last('sendMessage')!.body.text, notice.html);
  assert.deepEqual(
    rows()[0]!.map((button) => button.callback_data),
    [`fu:s:${id}`, `fu:x:${id}`],
  );
  assert.equal(rows()[1]![0]!.url, link);
  await h.bot.notifyFollowup(buyer.user.id, { ...notice, delivery: 'owner' }, link);
  assert.equal(rows()[0]![0]!.callback_data, `fu:o:${id}`);
  assert.ok(Buffer.byteLength(`fu:o:${id}`) <= 64);
  await assert.rejects(h.bot.notifyFollowup('nobody', { ...notice, delivery: 'bot' }, link));

  // Настоящий обработчик подключён в routes/index.ts: такого напоминания нет.
  await h.callback(7993, `fu:s:${id}`);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, 'Напоминание не найдено');

  const calls: string[] = [];
  const decide = (action: string) => async (userId: string, followupId: string) => {
    calls.push(`${action}:${followupId}`);
    return userId === buyer.user.id
      ? { ok: true as const }
      : { ok: false as const, code: 'not_found' as const };
  };
  h.bot.attachFollowups({ send: decide('s'), ownerSent: decide('o'), dismiss: decide('x') });
  const edits = () => h.bot.calls.filter((call) => call.method === 'editMessageText').length;

  // Чужой аккаунт и непривязанный чат.
  assert.notEqual(stranger.user.id, buyer.user.id);
  await h.callback(7994, `fu:s:${id}`);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, 'Напоминание не найдено');
  assert.equal(edits(), 0);
  const before = calls.length;
  await h.callback(1234568, `fu:s:${id}`);
  await h.callback(7993, `fu:z:${id}`);
  await h.callback(7993, 'fu:s:../../x');
  assert.equal(calls.length, before);

  for (const action of ['s', 'o', 'x']) {
    await h.callback(7993, `fu:${action}:${id}`);
    assert.equal(calls.at(-1), `${action}:${id}`);
    assert.equal(h.bot.last('answerCallbackQuery')?.body.show_alert, false);
  }
  assert.equal(edits(), 3);
  assert.equal(h.bot.last('editMessageText')!.body.reply_markup, undefined);
  assert.match(String(h.bot.last('editMessageText')!.body.text), /Больше не напоминаем/);
});

test('«Ответить самому» из Telegram: кнопки уведомления, ответ на уведомление и на вопрос бота уходит клиенту', async (t) => {
  const h = await harness();
  t.after(() => h.server.close());
  const { buyer } = await h.linkedBuyer(7991);
  const { buyer: stranger } = await h.linkedBuyer(7992);
  const link = 'https://ketner.org/solutions/s1?conversation=c1#conversations';
  // Текст уже экранирован (builder/owner-takeover.ts) — бот отправляет его как есть, с кнопками.
  const html = `Клиент написал в разговоре, который вы ведёте сами («Лиса»):\n«&#60;a href=&#34;x&#34;&#62; 2 &#60; 3»\n\nОтветьте на это сообщение — ответ уйдёт клиенту.\nРазговор: ${link}`;
  await h.bot.notifyTakeover(buyer.user.id, html, link);
  const sent = h.bot.last('sendMessage')!;
  assert.equal(sent.body.text, html);
  assert.equal(sent.body.parse_mode, 'HTML');
  assert.deepEqual(sent.body.reply_markup, {
    inline_keyboard: [
      [
        { text: '✍️ Ответить клиенту', callback_data: 'tk:r' },
        { text: '↩️ Вернуть агенту', callback_data: 'tk:b' },
      ],
      [{ text: 'Открыть в Ketner', url: link }],
    ],
  });
  await assert.rejects(h.bot.notifyTakeover('nobody', html, link), /не привязан/);
  // Текст, каким его вернёт Telegram (`message.text`): без разметки, сущности раскрыты.
  const alertText = `Клиент написал в разговоре, который вы ведёте сами («Лиса»):\n«<a href="x"> 2 < 3»\n\nОтветьте на это сообщение — ответ уйдёт клиенту.\nРазговор: ${link}`;

  const calls: string[] = [];
  h.bot.attachTakeoverReplies({
    prompt: async (userId, botText) => {
      if (!botText?.startsWith('Клиент написал')) return null;
      calls.push(`prompt:${userId}`);
      return userId === buyer.user.id
        ? { ok: true, html: `✍️ Ответ клиенту («Лиса &#60;b&#62;»): напишите…\nРазговор: ${link}` }
        : { ok: false, message: 'Разговор не найден.' };
    },
    reply: async (userId, botText, content, key) => {
      if (!botText?.includes(link)) return null;
      calls.push(`reply:${userId}:${content}:${key.chatId}:${key.messageId}`);
      return userId === buyer.user.id
        ? { ok: true, message: `✅ Отправлено клиенту. <${content}>` }
        : { ok: false, message: 'Разговор не найден.' };
    },
    release: async (userId, botText) => {
      if (!botText?.includes(link)) return null;
      calls.push(`release:${userId}`);
      return { ok: true, message: 'Разговор возвращён агенту, клиенту — уведомление.' };
    },
  });
  const press = (chatId: number, data: string, text = alertText) =>
    h.send({
      callback_query: {
        id: 'cb',
        from: { id: chatId, first_name: 'Ivan' },
        message: { message_id: 9, chat: { id: chatId }, text },
        data,
      },
    });
  const replyTo = (
    chatId: number,
    messageId: number,
    text: string | undefined,
    to: { text: string; fromBot: boolean },
  ) =>
    h.send({
      message: {
        message_id: messageId,
        date: 0,
        chat: { id: chatId, type: 'private' },
        from: { id: chatId, first_name: 'Ivan' },
        ...(text === undefined ? {} : { text }),
        reply_to_message: {
          message_id: 9,
          from: { id: 1, is_bot: to.fromBot, first_name: 'Ketner' },
          text: to.text,
        },
      },
    });

  // «✍️ Ответить клиенту»: вопрос с force_reply, имя в нём уже экранировано сервисом.
  await press(7991, 'tk:r');
  const ask = h.bot.last('sendMessage')!;
  assert.equal(calls.at(-1), `prompt:${buyer.user.id}`);
  assert.equal(
    ask.body.text,
    `✍️ Ответ клиенту («Лиса &#60;b&#62;»): напишите…\nРазговор: ${link}`,
  );
  assert.equal(ask.body.parse_mode, 'HTML');
  assert.deepEqual(ask.body.reply_markup, {
    force_reply: true,
    input_field_placeholder: 'Ответ клиенту',
  });
  // Чужой аккаунт и непривязанный чат — отказ, вопроса нет.
  await press(7992, 'tk:r');
  assert.equal(calls.at(-1), `prompt:${stranger.user.id}`);
  assert.equal(h.bot.last('answerCallbackQuery')?.body.text, 'Разговор не найден.');
  const before = calls.length;
  await press(1234567, 'tk:r');
  assert.equal(calls.length, before);
  assert.match(String(h.bot.last('answerCallbackQuery')?.body.text), /не привязан/);
  // Кнопка у сообщения без ссылки (сервис не узнал его) — понятный отказ.
  await press(7991, 'tk:r', 'Другое сообщение');
  assert.match(String(h.bot.last('answerCallbackQuery')?.body.text), /«Диалогах»/);

  // Ответ на уведомление — уходит клиенту; ответ бота экранирован (в нём текст владельца).
  await replyTo(7991, 60, 'Завтра <b>до 12</b>', { text: alertText, fromBot: true });
  assert.equal(calls.at(-1), `reply:${buyer.user.id}:Завтра <b>до 12</b>:7991:60`);
  assert.equal(
    h.bot.last('sendMessage')?.body.text,
    '✅ Отправлено клиенту. &lt;Завтра &lt;b&gt;до 12&lt;/b&gt;&gt;',
  );
  // Ответ на вопрос «Ответить клиенту» — тоже.
  await replyTo(7991, 61, 'Здравствуйте!', { text: String(ask.body.text), fromBot: true });
  assert.equal(calls.at(-1), `reply:${buyer.user.id}:Здравствуйте!:7991:61`);
  // Фото без подписи — сервис получает пустой текст и отвечает подсказкой.
  await replyTo(7991, 62, undefined, { text: alertText, fromBot: true });
  assert.equal(calls.at(-1), `reply:${buyer.user.id}:undefined:7991:62`);

  // Ответ на СВОЁ сообщение со ссылкой (не бота) — не ответ клиенту.
  const counted = calls.length;
  await replyTo(7991, 63, 'Клиенту', { text: alertText, fromBot: false });
  assert.equal(calls.length, counted);

  // «↩️ Вернуть агенту».
  await press(7991, 'tk:b');
  assert.equal(calls.at(-1), `release:${buyer.user.id}`);
  assert.equal(
    h.bot.last('answerCallbackQuery')?.body.text,
    'Разговор возвращён агенту, клиенту — уведомление.',
  );
});

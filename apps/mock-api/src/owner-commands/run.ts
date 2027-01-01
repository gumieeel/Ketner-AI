/**
 * Поручения владельца (docs/CORE_V3.md, раздел 5.1): выполняет команду и отвечает сообщением бота
 * Ketner. Числа и имена — из базы, модель их не пишет. Читать и ставить на паузу можно сразу, включить
 * и запомнить — после нажатия кнопки. Сделки и деньги — skills/*-commands.ts. Всё — по аккаунту, привязанному к чату.
 */

import { planNeeded, planReply } from '../skills/plan.js';
import { randomUUID } from 'node:crypto';
import type { AIGateway } from '../ai/gateway.js';
import { isOgg, type Speech } from '../ai/speech.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { InboxView } from '../builder/inbox.js';
import type { BuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { readWorkerSettings, type WorkerSettingsBody } from '../builder/worker/settings.js';
import type { Booking, BookingStore } from '../builder/worker/store.js';
import { addDays, businessDayStart, fromWallTime, wallTime } from '../builder/worker/time.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { ACTIVE_FACTS_MAX, type FactStore } from '../knowledge/facts.js';
import { settingsHint } from '../knowledge/learn.js';
import { proposalLinks } from '../knowledge/proposal-notice.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { EnableResult } from '../scenarios/enable.js';
import type { Scenario, ScenarioStore } from '../scenarios/store.js';
import { STAGE_NAME, type DealCommands } from '../skills/deal-commands.js';
import { dayOf, entryLine } from '../skills/ledger.js';
import type { CustomerCommands } from '../skills/customer-commands.js';
import type { DebtCommands } from '../skills/debt-commands.js';
import type { FileCommands } from '../skills/file-commands.js';
import type { LedgerCommands } from '../skills/ledger-commands.js';
import { moneyText } from '../skills/money.js';
import type { Nudges } from '../skills/nudges.js';
import type { OfferCommands } from '../skills/offer-commands.js';
import type { PaperCommands } from '../skills/paper-commands.js';
import type { SkillCommand } from '../skills/skill-parse.js';
import { PERIODS, type OwnerCommand, type Period } from './parse.js';
import { routeCommand, type RoutedCommand } from './route.js';
import type { Reviews } from '../skills/reviews.js';
import type { StaffCommands } from '../skills/staff-commands.js';
import type { StockCommands } from '../skills/stock-commands.js';
import type { SalesSummary } from '../skills/sales-totals.js';
import type { VisitMessages } from './visit-messages.js';
import type { VisitMarks } from './visits.js';
import { discountIn, discountText, type DiscountRule } from '../builder/discount-limit.js';
import { planChange, type SettingsChange } from './settings.js';
import { Waiting } from './waiting.js';

export const COMMAND_PREFIX = 'cm:';
export const COMMANDS_PER_DAY = 100;
export const VOICES_PER_DAY = 40;
export const COMMAND_TIME_ZONE = 'Europe/Moscow';
/** Строк списка в сообщении; остальное — в кабинете. */
const LINES = 10;
const CHOICES = 6;
const ROWS = 200;

interface PendingChange {
  userId: string;
  agentId: string;
  command: SettingsChange;
}
interface PendingDiscount {
  userId: string;
  agentId: string;
  rule: DiscountRule | null;
}
interface Understood {
  found: RoutedCommand;
  /** Списки, по которым модель называла номера. */
  saved: readonly Scenario[];
  agents: readonly Solution[];
}
/** Расслышанное поручение: ждёт «да», потому что в голосе «пятнадцать» и «пятьдесят» путаются. */
interface PendingVoice {
  userId: string;
  /** Деньги, сделки, остатки и поручения: у остального свои кнопки. */
  found: Extract<RoutedCommand, { by: 'ledger' | 'deals' | 'stock' | 'staff' }>;
  /** Номер сообщения: двойное нажатие не запишет деньги дважды. */
  key: string;
}

export type CommandButton = { text: string } & (
  { callback_data: string } | { url: string } | { copy_text: { text: string } }
);
/** `html` уже экранирован. */
export interface CommandReply {
  html: string;
  buttons: CommandButton[][];
  /** Документ вместе с сообщением; текст тогда — подпись, до 1024 знаков. */
  file?: { name: string; content: string | Buffer; type?: string };
  /** Файл, который уже был в этом чате: Telegram пришлёт его снова по номеру. */
  resend?: { fileId: string; photo: boolean };
  /** Ждём текст ответом на это сообщение; номер вопроса вернётся в `asked` вместе с этим id. */
  ask?: string;
  /** Подсказка в поле ответа на `ask`. */
  hint?: string;
}

export interface OwnerCommandsDeps {
  enabledFor: (userId: string) => boolean;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  solutions: () => Pick<BuilderStore, 'listSolutions' | 'listLeadsBetween'> | null;
  bookings: () => Pick<BookingStore, 'listForOwner'> | null;
  scenarios: () => Pick<ScenarioStore, 'list' | 'get' | 'pause' | 'formLeads' | 'journal'> | null;
  enable: (userId: string, scenario: Scenario) => Promise<EnableResult>;
  /** Настройки записи: те же проверки и календарь, что в кабинете. `null` — запись недоступна. */
  saveBooking: (
    userId: string,
    agentId: string,
    body: WorkerSettingsBody,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Предел скидки агента; нет — умения закрыты. */
  discount?: {
    open: (userId: string) => boolean;
    save: (
      userId: string,
      agentId: string,
      rule: DiscountRule | null,
    ) => Promise<{ ok: true } | { ok: false; message: string }>;
  };
  facts: () => Pick<FactStore, 'propose' | 'list' | 'add'> | null;
  inbox: (userId: string) => Promise<Pick<InboxView, 'counts'> | null>;
  timeZoneOf: (userId: string) => string | null;
  /** Отметки «был / не был» (visits.ts). */
  visits?: () => Pick<VisitMarks, 'button'>;
  /** «Напиши всем, кто не пришёл» (visit-messages.ts). */
  noShows?: () => Pick<VisitMessages, 'propose' | 'send'>;
  /** «Кому написать сегодня» (skills/nudges.ts). */
  nudges?: () => Pick<Nudges, 'button' | 'asked' | 'edited'>;
  /** Сделки (skills/deal-commands.ts). */
  deals?: () => Pick<DealCommands, 'open' | 'list' | 'add' | 'move' | 'button'>;
  /** Доходы и расходы (skills/ledger-commands.ts). */
  ledger?: () => Pick<LedgerCommands, 'open' | 'run' | 'button' | 'currencyOf'>;
  /** Фото чеков и документов (skills/paper-commands.ts). */
  papers?: () => Pick<PaperCommands, 'open' | 'file' | 'button' | 'asked' | 'answered'>;
  /** КП (skills/offer-commands.ts). */
  offers?: () => Pick<OfferCommands, 'open' | 'make' | 'button' | 'asked' | 'answered'>;
  /** Вопросы по документам бизнеса (skills/file-commands.ts). */
  files?: () => Pick<FileCommands, 'open' | 'ask'>;
  /** «Кто мне должен?» (skills/debt-commands.ts). */
  debts?: () => Pick<DebtCommands, 'open' | 'list' | 'button'>;
  /** База клиентов (skills/customer-commands.ts). */
  customers?: () => Pick<CustomerCommands, 'open' | 'run'>;
  /** «Как всё прошло?» после визита (skills/reviews.ts). */
  reviews?: () => Pick<Reviews, 'open' | 'propose' | 'button'>;
  /** Поручения сотрудникам (skills/staff-commands.ts). */
  staff?: () => Pick<StaffCommands, 'open' | 'context' | 'run' | 'planned' | 'button'>;
  /** Остатки (skills/stock-commands.ts). */
  stock?: () => Pick<StockCommands, 'open' | 'items' | 'run' | 'planned' | 'button'>;
  /** «Итоги продаж» (skills/sales-totals.ts). */
  sales?: () => Pick<SalesSummary, 'open' | 'show'>;
  /** Голос в текст (ai/speech.ts). */
  speech?: Speech;
  /** На тарифе ли аккаунт (skills/plan.ts); нет — открыто всё. */
  fullPlan?: (userId: string) => boolean;
  /** Пробный период ещё можно начать (billing/trials.ts). */
  trialAvailable?: (userId: string) => boolean;
  siteUrl: () => string;
  now?: () => number;
}

/** Без тарифа их нет: ни поручением, ни кнопкой. Кнопки остатков и поручений правят уже созданное. */
const PLAN_COMMANDS: readonly RoutedCommand['by'][] = [
  'offer',
  'files',
  'reviews',
  'stock',
  'staff',
];
const PLAN_BUTTONS = ['g', 'h', 'i', 'o'];

const CANNOT = 'Такого я пока не умею. Вот что могу:';

/** Кнопка-ссылка на кабинет. Только https: localhost Telegram не принимает. */
export function siteLink(siteUrl: string, path: string): CommandButton[] {
  const url = `${siteUrl}${path}`;
  return url.startsWith('https://') ? [{ text: 'Открыть в Ketner', url }] : [];
}

const PERIOD_NAME: Record<Period, string> = {
  yesterday: 'вчера',
  today: 'сегодня',
  tomorrow: 'завтра',
  week: 'за 7 дней',
};

const cut = (value: string, max: number) => {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/u, '')}…` : text;
};
const safe = (value: string, max: number) => escapeHtml(cut(value, max));

/** Сутки владельца. Неделя — прошедшая для заявок и будущая для записей; обе с сегодняшним днём. */
export function periodRange(
  period: Period,
  now: number,
  timeZone: string,
  ahead: boolean,
): { from: number; to: number } {
  const today = wallTime(now, timeZone);
  const day = (offset: number) => {
    const at = { ...addDays(today, offset), hour: 12, minute: 0 };
    return businessDayStart(fromWallTime(at, timeZone) ?? now, timeZone);
  };
  const [from, to] = {
    yesterday: [-1, 0],
    today: [0, 1],
    tomorrow: [1, 2],
    week: ahead ? [0, 7] : [-6, 1],
  }[period] as [number, number];
  return { from: day(from), to: day(to) };
}

export class OwnerCommands {
  private readonly now: () => number;
  private readonly calls: RateLimiter;

  private readonly voices: RateLimiter;
  private readonly pending: Waiting<PendingChange>;
  private readonly heard: Waiting<PendingVoice>;
  private readonly limits: Waiting<PendingDiscount>;

  constructor(private readonly deps: OwnerCommandsDeps) {
    this.now = deps.now ?? Date.now;
    this.calls = new RateLimiter(24 * 60 * 60_000, COMMANDS_PER_DAY, this.now);
    this.voices = new RateLimiter(24 * 60 * 60_000, VOICES_PER_DAY, this.now);
    this.pending = new Waiting(this.now);
    this.heard = new Waiting(this.now);
    this.limits = new Waiting(this.now);
  }

  /**
   * `null` — поручения этому аккаунту не открыты: бот отвечает как раньше. `key` — номер сообщения:
   * по нему повтор от Telegram не записывает деньги второй раз.
   */
  async text(
    userId: string,
    message: string,
    key: string | null = null,
  ): Promise<CommandReply | null> {
    const asked = await this.understand(userId, message);
    return asked && ('html' in asked ? asked : this.perform(userId, asked, key, 'text'));
  }

  /** Понимает ли бот голос этого владельца. */
  voiceOpen(userId: string): boolean {
    return (
      this.deps.enabledFor(userId) &&
      this.deps.scenarios() !== null &&
      (this.deps.speech?.available() ?? false)
    );
  }

  /**
   * Голосовое: бот показывает, что расслышал. Вопрос — сразу ответ; изменение — после кнопки.
   * `question` — на какое сообщение бота отвечают.
   */
  async voice(
    userId: string,
    { audio, key, question }: { audio: Buffer; key: string; question: number | undefined },
  ): Promise<CommandReply | null> {
    const say = (html: string): CommandReply => ({ html, buttons: [] });
    if (!this.voiceOpen(userId)) return null;
    if (!isOgg(audio)) return say('Не получилось открыть запись. Напишите текстом.');
    if (this.voices.hit(userId)) {
      return say('Сегодня голосовых уже много. Напишите текстом — это работает.');
    }
    const heard = await this.deps.speech!.hear(userId, audio);
    if (!heard.ok) {
      return say(
        heard.reason === 'empty'
          ? 'Не расслышал слов. Скажите ещё раз поближе к микрофону или напишите.'
          : heard.reason === 'limit'
            ? 'Голос сегодня больше не разбираю: дневной предел. Напишите текстом.'
            : 'Не получилось разобрать запись. Попробуйте ещё раз или напишите.',
      );
    }
    const quote = `🎙 «${safe(heard.text, 400)}»`;
    const quoted = (reply: CommandReply) => ({ ...reply, html: `${quote}\n\n${reply.html}` });
    // Ответ на вопрос бота сам показывает, что получилось, и ждёт кнопки.
    const answer =
      question === undefined ? null : await this.answered(userId, question, heard.text);
    if (answer) return quoted(answer);
    const asked = await this.understand(userId, heard.text);
    if (!asked) return null;
    if ('html' in asked) return quoted(asked);
    const { found, saved, agents } = asked;
    if (found.by === 'owner') {
      // Пауза словами — сразу, голосом — кнопкой этого же сценария.
      const paused =
        found.command.do === 'pause' && found.command.scenario !== null
          ? saved[found.command.scenario - 1]
          : null;
      if (paused) {
        return quoted({
          html: `Поставить на паузу «${safe(paused.name, 100)}»?`,
          buttons: [[{ text: '⏸ На паузу', callback_data: `cm:p:${paused.id}` }]],
        });
      }
    } else if (
      found.by === 'ledger' ||
      found.by === 'deals' ||
      found.by === 'stock' ||
      found.by === 'staff'
    ) {
      const plan = await this.planned(userId, found, agents);
      if (plan) {
        const token = this.heard.keep({ userId, found, key });
        return quoted({
          html: plan,
          buttons: [
            [
              {
                text: found.by === 'deals' || found.by === 'staff' ? '✅ Выполнить' : '✅ Записать',
                callback_data: `cm:v:y:${token}`,
              },
              { text: 'Не то', callback_data: `cm:v:n:${token}` },
            ],
          ],
        });
      }
    }
    return quoted(await this.perform(userId, asked, key, 'voice'));
  }

  /** Что изменит поручение, словами; `null` — ничего. */
  private async planned(
    userId: string,
    found: PendingVoice['found'],
    agents: readonly Solution[],
  ): Promise<string | null> {
    if (found.by === 'deals') {
      const { command } = found;
      if (command.do !== 'deal_add' && command.do !== 'deal_move') return null;
      const money = async (value: number) =>
        moneyText(
          value,
          (command.do === 'deal_add' && command.currency) ||
            (await this.deps.ledger!().currencyOf(userId)),
        );
      const words =
        command.do === 'deal_add'
          ? ['Новая сделка?', command.customer, command.title]
          : ['Перенести сделку?', command.who, `в «${STAGE_NAME[command.stage]}»`];
      const [title, ...rest] = [...words, command.amount && (await money(command.amount))].filter(
        (part): part is string => Boolean(part),
      );
      return `${title}\n${rest.map((part) => safe(part, 160)).join(' · ')}`;
    }
    if (found.by === 'staff') return this.deps.staff!().planned(userId, found.command);
    if (found.by === 'stock') {
      const plan = await this.deps.stock!().planned(userId, found.command);
      const money =
        found.money && (await this.planned(userId, { by: 'ledger', command: found.money }, agents));
      return plan && [plan, ...(money ? [money.split('\n').slice(1).join('\n')] : [])].join('\n');
    }
    if (found.command.do !== 'entries') return null;
    const today = this.today(userId, agents);
    const currency = await this.deps.ledger!().currencyOf(userId);
    const lines = found.command.entries.map((entry) =>
      entryLine({ ...entry, currency: entry.currency ?? currency }, today),
    );
    return `Записать?\n${lines.join('\n')}`;
  }

  private async confirmed(userId: string, answer: string, token: string): Promise<CommandReply> {
    const item = this.heard.take(userId, token);
    if (!item) return { html: 'Кнопка устарела. Скажите ещё раз или напишите.', buttons: [] };
    if (answer !== 'y') {
      return { html: 'Не записал. Скажите ещё раз или напишите текстом.', buttons: [] };
    }
    const context = { found: item.found, saved: [], agents: await this.agents(userId) };
    return this.perform(userId, context, item.key, 'voice');
  }

  /** Что просит владелец; не понял — сразу ответ с подсказкой. */
  private async understand(
    userId: string,
    message: string,
  ): Promise<Understood | CommandReply | null> {
    const { gateway, callerOf } = this.deps;
    const scenarios = this.deps.scenarios();
    const solutions = this.deps.solutions();
    if (!this.deps.enabledFor(userId) || !scenarios || !solutions) return null;
    const caller = callerOf(userId);
    if (!caller) return null;
    // «Скидка до 10% от 50 000» — форма простая: разбирает код, без модели.
    const limit = this.deps.discount?.open(userId) ? discountIn(message) : undefined;
    if (limit !== undefined) return this.limit(userId, limit, await this.agents(userId));
    if (this.calls.hit(userId)) {
      return this.menu('Сегодня поручений уже много. Кнопки ниже работают, а текстом — завтра.');
    }
    const [saved, agents] = await Promise.all([scenarios.list(userId), this.agents(userId)]);
    const skills = this.deps.deals?.().open(userId) ?? false;
    const found = await routeCommand({
      gateway,
      caller,
      taskId: `command-${randomUUID()}`,
      message,
      context: { scenarios: saved.map(({ name }) => name), agents: agents.map(({ name }) => name) },
      ledger: this.deps.ledger?.().open(userId) ? this.today(userId, agents) : null,
      deals: skills,
      offers: this.deps.offers?.().open(userId) ?? false,
      files: this.deps.files?.().open(userId) ?? false,
      debts: this.deps.debts?.().open(userId) ?? false,
      customers: this.deps.customers?.().open(userId) ?? false,
      reviews: this.deps.reviews?.().open(userId) || (skills && !this.full(userId)),
      sales: this.deps.sales?.().open(userId) ?? false,
      staff: this.deps.staff?.().open(userId) ? () => this.deps.staff!().context(userId) : null,
      stock: this.deps.stock?.().open(userId) ? () => this.deps.stock!().items(userId) : null,
    });
    for (const code of [...found.failed, ...(found.ok ? [] : [found.code])]) {
      console.warn(`[commands] поручение не разобрано (${code})`);
    }
    if (found.ok && PLAN_COMMANDS.includes(found.by) && !this.full(userId))
      return this.needsPlan(userId);
    return found.ok
      ? { found, saved, agents }
      : this.menu('Не получилось разобрать. Напишите ещё раз или выберите:');
  }

  private async perform(
    userId: string,
    { found, saved, agents }: Understood,
    key: string | null,
    source: 'text' | 'voice',
  ): Promise<CommandReply> {
    const reply = await this.performed(userId, found, { saved, agents }, key, source);
    return reply ?? this.menu(CANNOT, userId);
  }

  private async performed(
    userId: string,
    found: RoutedCommand,
    { saved, agents }: Pick<Understood, 'saved' | 'agents'>,
    key: string | null,
    source: 'text' | 'voice',
  ): Promise<CommandReply | null> {
    const today = this.today(userId, agents);
    switch (found.by) {
      case 'owner':
        return this.run(userId, found.command, saved, agents);
      case 'ledger':
        return this.deps.ledger!().run(userId, found.command, today, key, source);
      case 'deals':
        return this.deal(userId, this.deps.deals!(), found.command);
      case 'offer':
        return this.deps.offers!().make(userId, found.words, key, found.kind);
      case 'files':
        return this.deps.files!().ask(userId, found.words, found.named);
      case 'debts':
        return this.deps.debts!().list(userId, found.words, today);
      case 'customers':
        return this.deps.customers!().run(userId, found.ask);
      case 'reviews':
        return this.deps.reviews!().propose(userId);
      case 'sales':
        return this.deps.sales!().show(userId, found.period);
      case 'stock':
        return this.goods(userId, found, today, key, source);
      case 'staff':
        return this.deps.staff!().run(userId, found.command, key);
    }
  }

  /** Остатки, а если в той же фразе названа оплата — и деньги: одним ответом. */
  private async goods(
    userId: string,
    { command, money }: Extract<RoutedCommand, { by: 'stock' }>,
    today: string,
    key: string | null,
    source: 'text' | 'voice',
  ): Promise<CommandReply | null> {
    const moved = await this.deps.stock!().run(userId, command, key);
    const paid = money && (await this.deps.ledger!().run(userId, money, today, key, source));
    if (!moved || !paid) return moved ?? paid;
    return {
      html: `${moved.html}\n\n${paid.html}`,
      buttons: [...moved.buttons, ...paid.buttons],
    };
  }

  /** Вопрос с `ask` ушёл владельцу под этим номером. */
  async asked(userId: string, ask: string, messageId: number): Promise<void> {
    // Номера у предложений и документов разные: чужой вопрос никто не примет за свой.
    await this.deps.nudges?.().asked(userId, ask, messageId);
    await this.deps.papers?.().asked(userId, ask, messageId);
    await this.deps.offers?.().asked(userId, ask, messageId);
  }

  /** Ответ владельца на сообщение бота; `null` — оно ни о чём не спрашивало. */
  async answered(userId: string, messageId: number, text: string): Promise<CommandReply | null> {
    const edited = await this.deps.nudges?.().edited(userId, messageId, text);
    if (edited) return edited;
    const today = this.today(userId, await this.agents(userId));
    return (
      (await this.deps.papers?.().answered(userId, messageId, text, today)) ??
      (await this.deps.offers?.().answered(userId, messageId, text, today)) ??
      null
    );
  }

  /** Читает ли бот документы этого владельца. */
  papersOpen(userId: string): boolean {
    return this.deps.papers?.().open(userId) ?? false;
  }

  async paper(
    userId: string,
    file: { content: Buffer; fileId: string },
  ): Promise<CommandReply | null> {
    if (!this.full(userId)) return this.needsPlan(userId);
    const today = this.today(userId, await this.agents(userId));
    return (await this.deps.papers?.().file(userId, file, today)) ?? null;
  }

  /** Кнопка: данные — от бота, а право — по владельцу сценария. */
  async button(userId: string, data: string): Promise<CommandReply | null> {
    const [, action, value = '', ...rest] = data.split(':');
    const remind = action === 'u' && value === 'r';
    if ((remind || PLAN_BUTTONS.includes(action ?? '')) && !this.full(userId)) {
      return this.needsPlan(userId);
    }
    // У «Продаж» свой выключатель: сценарии могут быть закрыты.
    if (action === 'd') return (await this.deps.deals?.().button(userId, [value, ...rest])) ?? null;
    if (action === 'k') {
      const today = this.today(userId, await this.agents(userId));
      return (await this.deps.ledger?.().button(userId, [value, ...rest], today)) ?? null;
    }
    if (action === 'i') {
      const today = this.today(userId, await this.agents(userId));
      return (await this.deps.papers?.().button(userId, [value, ...rest], today)) ?? null;
    }
    if (action === 'o') {
      const today = this.today(userId, await this.agents(userId));
      return (await this.deps.offers?.().button(userId, [value, ...rest], today)) ?? null;
    }
    if (action === 'u') {
      const today = this.today(userId, await this.agents(userId));
      return (await this.deps.debts?.().button(userId, [value, ...rest], today)) ?? null;
    }
    if (action === 'h') return (await this.deps.reviews?.().button(userId, value)) ?? null;
    if (action === 'y') return (await this.deps.staff?.().button(userId, [value, ...rest])) ?? null;
    if (action === 'j') return (await this.deps.stock?.().button(userId, [value, ...rest])) ?? null;
    if (action === 't') return (await this.deps.sales?.().show(userId, value)) ?? null;
    if (action === 'v') return this.confirmed(userId, value, rest[0] ?? '');
    if (action === 'g') {
      return (await this.deps.nudges?.().button(userId, [value, ...rest])) ?? null;
    }
    const scenarios = this.deps.scenarios();
    if (!this.deps.enabledFor(userId) || !scenarios) return null;
    const period = PERIODS.find((item) => item === value);
    if (action === 'l' && period) return this.leads(userId, period);
    if (action === 'b' && period) return this.bookings(userId, period);
    if (action === 'w') return this.waiting(userId);
    if (action === 's') return this.apply(userId, value);
    if (action === 'q') return this.limited(userId, value);
    if (action === 'm') return (await this.deps.noShows?.().send(userId, value)) ?? null;
    if (action === 'n' || action === 'c' || action === 'a') {
      return (await this.deps.visits?.().button(userId, action, value)) ?? null;
    }
    if (action !== 'p' && action !== 'e') return null;
    const scenario = await scenarios.get(userId, value);
    if (!scenario) return this.menu('Такого сценария уже нет.');
    return action === 'p' ? this.pause(userId, scenario) : this.enable(userId, scenario);
  }

  private async run(
    userId: string,
    command: OwnerCommand,
    saved: readonly Scenario[],
    agents: readonly Solution[],
  ): Promise<CommandReply> {
    switch (command.do) {
      case 'leads':
        return this.leads(userId, command.period);
      case 'bookings':
        return this.bookings(userId, command.period);
      case 'waiting':
        return this.waiting(userId);
      case 'pause':
      case 'enable': {
        const scenario = command.scenario === null ? null : saved[command.scenario - 1];
        if (!scenario) return this.choose(command.do, saved);
        return command.do === 'pause' ? this.pause(userId, scenario) : this.confirm(scenario);
      }
      case 'remember':
        return this.remember(userId, command, agents);
      case 'service':
      case 'closed':
        return this.change(userId, command, agents);
      case 'no_shows': {
        const zone = this.zone(userId, agents);
        const range = periodRange(command.period, this.now(), zone, false);
        const reply = await this.deps.noShows?.().propose(userId, range, command.text);
        return reply ?? this.menu(CANNOT);
      }
      case 'unknown':
        return this.menu(CANNOT, userId);
    }
  }

  private async deal(
    userId: string,
    deals: Pick<DealCommands, 'list' | 'add' | 'move'>,
    command: SkillCommand,
  ): Promise<CommandReply | null> {
    if (command.do === 'deals') return deals.list(userId, command.stage);
    if (command.do === 'deal_add') return deals.add(userId, command);
    return command.do === 'deal_move' ? deals.move(userId, command) : null;
  }

  private async agents(userId: string): Promise<Solution[]> {
    const all = (await this.deps.solutions()?.listSolutions(userId)) ?? [];
    return all.filter(({ type }) => type === 'customer_bot');
  }

  private url(path: string): CommandButton[] {
    return siteLink(this.deps.siteUrl(), path);
  }

  /** Сегодня по часам владельца, `2027-01-13`. */
  private today(userId: string, agents: readonly Solution[]): string {
    return dayOf(this.now(), this.zone(userId, agents));
  }

  private full(userId: string): boolean {
    return this.deps.fullPlan?.(userId) ?? true;
  }

  private needsPlan(userId: string): CommandReply {
    return planReply(planNeeded(this.deps.trialAvailable?.(userId) ?? false), this.url('/pricing'));
  }

  /** `userId` — добавить примеры об умениях, если они открыты. */
  private menu(lead: string, userId?: string): CommandReply {
    const deals = userId !== undefined && this.deps.deals?.().open(userId);
    const ledger = userId !== undefined && this.deps.ledger?.().open(userId);
    const full = userId !== undefined && this.full(userId);
    const offers = full && this.deps.offers?.().open(userId);
    const stock = full && this.deps.stock?.().open(userId);
    const staff = full && this.deps.staff?.().open(userId);
    return {
      html: [
        escapeHtml(lead),
        '• «Сколько заявок сегодня?»\n• «Кто записан на завтра?»\n• «Что ждёт меня?»\n• «Выключи заявки с сайта»\n• «Напиши всем, кто не пришёл»\n• «Запомни: парковка бесплатная»' +
          (deals ? '\n• «Покажи сделки»\n• «Сделка Марата: договорились»' : '') +
          (userId !== undefined && this.deps.customers?.().open(userId)
            ? '\n• «Клиент Марат»\n• «Новый клиент: Асель, 8 700 123-45-67»'
            : '') +
          (offers
            ? '\n• «Сделай КП для Марата»\n• «Выстави счёт Марату»\n• «Скидка до 10% от 50 000»'
            : '') +
          (ledger
            ? '\n• «Потратил 15 000 на материалы»\n• «Сколько заработали за неделю?»\n• «Кто мне должен?»\n• «Итоги продаж за месяц»'
            : '') +
          (stock ? '\n• «Пришло 20 шампуней»\n• «Что осталось?»' : '') +
          (staff ? '\n• «Асель, перезвони Марату до 15:00»\n• «Кто что не сделал?»' : ''),
      ].join('\n\n'),
      buttons: [
        [
          { text: 'Заявки сегодня', callback_data: 'cm:l:today' },
          { text: 'Записи на завтра', callback_data: 'cm:b:tomorrow' },
        ],
        [{ text: 'Что ждёт меня', callback_data: 'cm:w' }],
      ],
    };
  }

  private zone(userId: string, agents: readonly Solution[]): string {
    const working = agents.find(({ bot }) => bot?.worker?.enabled)?.bot?.worker?.timeZone;
    return this.deps.timeZoneOf(userId) ?? working ?? COMMAND_TIME_ZONE;
  }

  private async leads(userId: string, period: Period): Promise<CommandReply> {
    if (period === 'tomorrow') return this.menu('Завтрашних заявок ещё нет.');
    const agents = await this.agents(userId);
    const zone = this.zone(userId, agents);
    const range = periodRange(period, this.now(), zone, false);
    const [from, to] = [range.from, range.to].map((ms) => new Date(ms).toISOString()) as [
      string,
      string,
    ];
    const store = this.deps.solutions();
    const [forms, ...lists] = await Promise.all([
      this.deps.scenarios()?.formLeads(userId, from, to) ?? 0,
      ...agents.map(async ({ id }) => (await store?.listLeadsBetween(id, from, to, ROWS)) ?? []),
    ]);
    const chats = lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const when = PERIOD_NAME[period];
    if (forms + chats.length === 0) {
      return { html: `Заявок ${when} нет.`, buttons: [] };
    }
    const lines = chats
      .slice(0, LINES)
      .map(
        ({ name, question }) =>
          `• ${safe(name || 'Без имени', 40)}${question ? `: ${safe(question, 80)}` : ''}`,
      );
    return {
      html: [
        `<b>Заявки ${when}</b>`,
        `С форм сайта: ${forms}\nОставили контакт в чате: ${chats.length}${chats.length >= ROWS ? '+' : ''}`,
        ...(lines.length > 0 ? [lines.join('\n')] : []),
        ...(chats.length > LINES ? [`И ещё ${chats.length - LINES}.`] : []),
      ].join('\n\n'),
      buttons: [this.url(forms > 0 ? '/scenarios/journal' : '/inbox')].filter((row) => row[0]),
    };
  }

  private async bookings(userId: string, period: Period): Promise<CommandReply> {
    const agents = await this.agents(userId);
    const zone = this.zone(userId, agents);
    const { from, to } = periodRange(period, this.now(), zone, true);
    const store = this.deps.bookings();
    const found = await Promise.all(
      agents.map(async ({ id }) => (await store?.listForOwner(userId, id, from, ROWS)) ?? []),
    );
    const open = (booking: Booking) =>
      (booking.status === 'confirmed' || booking.status === 'awaiting_owner') &&
      Date.parse(booking.startsAt) >= from &&
      Date.parse(booking.startsAt) < to;
    const rows = found
      .flat()
      .filter(open)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    const when = period === 'week' ? 'на 7 дней' : `на ${PERIOD_NAME[period]}`;
    const title = period === 'yesterday' ? 'Записи за вчера' : `Записи ${when}`;
    if (rows.length === 0) {
      const none = period === 'yesterday' ? 'Вчера записей не было.' : `Записей ${when} нет.`;
      return { html: none, buttons: [] };
    }
    const time = new Intl.DateTimeFormat('ru-RU', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      ...(period === 'week' ? { day: 'numeric', month: 'short' } : {}),
    });
    const lines = rows
      .slice(0, 2 * LINES)
      .map(
        ({ startsAt, customerName, serviceName, status }) =>
          `• ${time.format(new Date(startsAt))} — ${safe(customerName, 40)}, ${safe(serviceName, 60)}${status === 'awaiting_owner' ? ' (ждёт вашего решения)' : ''}`,
      );
    return {
      html: [
        `<b>${title}: ${rows.length}</b>`,
        lines.join('\n'),
        ...(rows.length > lines.length ? [`И ещё ${rows.length - lines.length}.`] : []),
      ].join('\n\n'),
      buttons: [],
    };
  }

  private async waiting(userId: string): Promise<CommandReply> {
    const [inbox, actions] = await Promise.all([
      this.deps.inbox(userId),
      this.deps.scenarios()?.journal(userId, { limit: LINES, waiting: true }) ?? [],
    ]);
    const counts = inbox?.counts;
    const lines = (
      [
        ['Ответы на проверку', counts?.draft],
        ['Записи на решение', counts?.booking],
        ['Клиенты ждут вашего ответа', counts?.reply],
        ['Напоминания клиентам', counts?.followup],
        ['Заявки', counts?.lead],
        ['Письма', counts?.mail],
        ['Действия ИИ ждут согласия', actions.length],
      ] as const
    ).flatMap(([label, count]) => (count ? [`• ${label}: ${count}`] : []));
    if (lines.length === 0) return { html: 'Вас ничего не ждёт. 👌', buttons: [] };
    const path = actions.length > 0 && lines.length === 1 ? '/scenarios/journal' : '/inbox';
    return {
      html: ['<b>Ждёт вас</b>', lines.join('\n')].join('\n\n'),
      buttons: [this.url(path)].filter((row) => row[0]),
    };
  }

  private choose(action: 'pause' | 'enable', saved: readonly Scenario[]): CommandReply {
    const fits = saved.filter(({ status }) =>
      action === 'pause' ? status === 'active' : status !== 'active',
    );
    if (fits.length === 0) {
      const html = action === 'pause' ? 'Работающих сценариев нет.' : 'Включать нечего.';
      return { html, buttons: [this.url('/scenarios')].filter((row) => row[0]) };
    }
    const code = action === 'pause' ? 'p' : 'e';
    return {
      html: action === 'pause' ? 'Что поставить на паузу?' : 'Что включить?',
      buttons: fits
        .slice(0, CHOICES)
        .map(({ id, name }) => [{ text: cut(name, 50), callback_data: `cm:${code}:${id}` }]),
    };
  }

  private confirm({ id, name, status }: Scenario): CommandReply {
    if (status === 'active') return { html: `«${safe(name, 80)}» уже работает.`, buttons: [] };
    return {
      html: `Включить «${safe(name, 80)}»? Дальше он будет работать сам.`,
      buttons: [[{ text: '▶️ Включить', callback_data: `cm:e:${id}` }]],
    };
  }

  private async pause(userId: string, { id, name }: Scenario): Promise<CommandReply> {
    const paused = await this.deps.scenarios()!.pause(userId, id, 'owner');
    if (!paused) return { html: `«${safe(name, 80)}» и так не работает.`, buttons: [] };
    return {
      html: `⏸ «${safe(name, 80)}» на паузе. Новые события он не обработает.`,
      buttons: [[{ text: '↩️ Вернуть', callback_data: `cm:e:${id}` }]],
    };
  }

  private async enable(userId: string, scenario: Scenario): Promise<CommandReply> {
    if (scenario.status === 'active') return this.confirm(scenario);
    const result = await this.deps.enable(userId, scenario);
    const name = safe(scenario.name, 80);
    if (!result.ok) {
      return {
        html: `«${name}» не включён. ${escapeHtml(result.message)}`,
        buttons: [this.url(`/scenarios/${scenario.id}`)].filter((row) => row[0]),
      };
    }
    return {
      html: `▶️ «${name}» работает.`,
      buttons: [[{ text: '⏸ На паузу', callback_data: `cm:p:${scenario.id}` }]],
    };
  }

  /** «Добавь услугу», «по субботам не работаем»: показываем, что изменится, и ждём кнопки. */
  private async change(
    userId: string,
    command: Extract<OwnerCommand, { do: 'service' | 'closed' }>,
    agents: readonly Solution[],
  ): Promise<CommandReply> {
    const { agent: number } = command;
    const named = number === null ? agents : agents.slice(number - 1, number);
    const working = named.flatMap((agent) => {
      const worker = readWorkerSettings(agent.bot?.worker);
      return worker?.enabled ? [{ agent, worker }] : [];
    });
    if (working.length === 0) {
      if (command.do === 'closed') {
        return this.remember(userId, { ...command, do: 'remember', kind: 'fact' }, agents);
      }
      const agent = named.length === 1 ? named[0]! : null;
      const path = agent ? `/solutions/${encodeURIComponent(agent.id)}#bookings` : '/solutions';
      return {
        html: 'Услуги нужны для записи, а она выключена. Включите запись и напишите ещё раз.',
        buttons: [this.url(path)].filter((row) => row[0]),
      };
    }
    const plans = working
      .slice(0, CHOICES)
      .map(({ agent, worker }) => ({ agent, plan: planChange(worker, command) }));
    const ready = plans.flatMap(({ agent, plan }) => (plan.ok ? [{ agent, plan }] : []));
    const [first] = ready;
    if (!first) {
      const [{ plan }] = plans as [(typeof plans)[number]];
      return { html: escapeHtml(plan.ok ? '' : plan.message), buttons: [] };
    }
    const one = ready.length === 1;
    const text = ready
      .map(({ agent, plan }) =>
        [`<b>${safe(agent.name, 60)}</b>`, ...plan.lines.map((line) => safe(line, 300))].join('\n'),
      )
      .join('\n\n');
    return {
      html: one ? text : `${text}\n\nДля какого агента?`,
      buttons: ready.map(({ agent, plan }) => [
        {
          text: one ? plan.button : cut(agent.name, 50),
          callback_data: `cm:s:${this.pending.keep({ userId, agentId: agent.id, command })}`,
        },
      ]),
    };
  }

  /** «Скидка до 10%»: покажем правило и ждём кнопки. */
  private limit(
    userId: string,
    rule: DiscountRule | null,
    agents: readonly Solution[],
  ): CommandReply {
    if (agents.length === 0) {
      return { html: 'Сначала создайте агента: скидки обсуждает он.', buttons: [] };
    }
    const one = agents.length === 1;
    const text = rule
      ? `Агент сможет сам дать скидку ${discountText(rule)}. Больше — сначала спросит вас.`
      : 'Агент не будет сам давать скидок. Попросят — спросит вас.';
    return {
      html: [
        ...(one ? [`<b>${safe(agents[0]!.name, 60)}</b>`] : []),
        safe(text, 900),
        ...(one ? [] : ['Для какого агента?']),
      ].join('\n\n'),
      buttons: agents.slice(0, CHOICES).map((agent) => [
        {
          text: one ? '✅ Да' : cut(agent.name, 50),
          callback_data: `cm:q:${this.limits.keep({ userId, agentId: agent.id, rule })}`,
        },
      ]),
    };
  }

  private async limited(userId: string, token: string): Promise<CommandReply> {
    const item = this.limits.take(userId, token);
    if (!item) return { html: 'Кнопка устарела. Напишите ещё раз.', buttons: [] };
    if (!this.deps.discount?.open(userId)) return this.menu(CANNOT, userId);
    const saved = await this.deps.discount.save(userId, item.agentId, item.rule);
    const text = item.rule ? `Скидка ${discountText(item.rule)}.` : 'Скидок агент не даёт.';
    return {
      html: saved.ok
        ? `✅ Готово. ${safe(text, 900)}`
        : `Не сохранено. ${escapeHtml(saved.message)}`,
      buttons: [this.url(`/solutions/${encodeURIComponent(item.agentId)}`)].filter((row) => row[0]),
    };
  }

  private async apply(userId: string, token: string): Promise<CommandReply> {
    const change = this.pending.take(userId, token);
    if (!change) return { html: 'Кнопка устарела. Напишите ещё раз.', buttons: [] };
    // Настройки могли измениться, пока владелец думал: считаем от нынешних.
    const agent = (await this.agents(userId)).find(({ id }) => id === change.agentId);
    const worker = readWorkerSettings(agent?.bot?.worker);
    if (!agent || !worker?.enabled) return { html: 'Запись уже выключена.', buttons: [] };
    const plan = planChange(worker, change.command);
    if (!plan.ok) return { html: escapeHtml(plan.message), buttons: [] };
    const saved = await this.deps.saveBooking(userId, agent.id, plan.body);
    const link = [this.url(`/solutions/${encodeURIComponent(agent.id)}#bookings`)];
    return {
      html: saved.ok
        ? `✅ Готово. ${safe(plan.lines[0]!, 300)}`
        : `Не сохранено. ${escapeHtml(saved.message)}`,
      buttons: link.filter((row) => row[0]),
    };
  }

  private async remember(
    userId: string,
    { kind, text, agent: number }: Extract<OwnerCommand, { do: 'remember' }>,
    agents: readonly Solution[],
  ): Promise<CommandReply> {
    const facts = this.deps.facts();
    if (agents.length === 0 || !facts) {
      return { html: 'Сначала создайте агента: запоминать будет он.', buttons: [] };
    }
    const agent = number === null ? (agents.length === 1 ? agents[0]! : null) : agents[number - 1]!;
    if (!agent) {
      const names = agents.slice(0, CHOICES).map(({ name }) => `• ${safe(name, 60)}`);
      const example = `Напишите ещё раз с именем, например: «Запомни для «${safe(agents[0]!.name, 60)}»: ${safe(text, 150)}»`;
      return { html: ['Какому агенту?', names.join('\n'), example].join('\n\n'), buttons: [] };
    }
    const hint = settingsHint(text, agent.bot);
    const links = proposalLinks(this.deps.siteUrl(), { agentId: agent.id, hint });
    const link = links.link.url.startsWith('https://') ? [links.link] : [];
    if (hint) {
      return {
        html: `«${safe(text, 300)}» — это из настроек записи. Поправьте там: агент записывает по ним.`,
        buttons: [link].filter((row) => row[0]),
      };
    }
    const who = { userId, agentId: agent.id };
    const same = (item: { text: string }) => item.text.toLowerCase() === text.toLowerCase();
    const fact =
      (await facts.propose({
        ...who,
        kind,
        text,
        source: 'command',
        ref: 'telegram',
        replaces: null,
      })) ?? (await facts.list(userId, agent.id)).find(same);
    // Раньше было «Нет», а теперь владелец говорит сам теми же словами.
    const added = fact ?? (await facts.add({ ...who, kind, text, source: 'command' }));
    if (added === 'full') {
      const html = `Агент помнит до ${ACTIVE_FACTS_MAX} фактов. Удалите ненужные и напишите ещё раз.`;
      return { html, buttons: [link].filter((row) => row[0]) };
    }
    if (fact?.status !== 'proposed') {
      const done = fact ? 'уже знает' : 'запомнил';
      return { html: `${safe(agent.name, 60)} ${done}: ${safe(text, 300)}`, buttons: [] };
    }
    return {
      html: `Запомнить для «${safe(agent.name, 60)}»?\n\n<b>${safe(fact.text, 300)}</b>`,
      buttons: [
        [
          { text: '✅ Запомнить', callback_data: `bf:y:${fact.id}` },
          { text: 'Нет', callback_data: `bf:n:${fact.id}` },
        ],
        link,
      ].filter((row) => row[0]),
    };
  }
}

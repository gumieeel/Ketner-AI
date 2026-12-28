/**
 * «Кому написать сегодня» в боте Ketner (docs/SKILLS_V4.md, 2.2): утром рабочего дня — до пяти сделок,
 * каждая отдельным сообщением, с готовым текстом клиенту. Без нажатия владельца не уходит ничего.
 *
 * - «Отправить» есть только там, где мессенджер даёт написать; иначе — текст, чтобы скопировать, и
 *   ссылка на чат.
 * - Перед отправкой всё проверяется заново: сделку могли закрыть, а клиент — ответить.
 * - Строка журнала берётся до отправки: второе нажатие и обрыв второго сообщения не дадут.
 */

import { randomUUID } from 'node:crypto';
import type { AIGateway } from '../ai/gateway.js';
import { escapeHtml } from '../builder/lead-notify.js';
import { humanReplying } from '../builder/owner-takeover.js';
import type { BuilderStore } from '../builder/store.js';
import type { BotConversation, Solution } from '../builder/types.js';
import { WEEKDAYS, hasWorkingHours, readWorkerSettings } from '../builder/worker/settings.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { digestPeriod } from '../mail/digest.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { chatLinks } from '../scenarios/chat-links.js';
import { bookingTimeZone } from '../scenarios/day-counts.js';
import type { ScenarioStore } from '../scenarios/store.js';
import { NOT_SENT, SILENT } from '../scenarios/visit-message.js';
import { followupLanguage } from '../telegram/business-followups.js';
import type { Language } from '../types.js';
import { dealLine } from './deal-commands.js';
import type { DealStore } from './deal-store.js';
import { isClosed, type Deal } from './deals.js';
import { askedSum, reminderText, type Debt } from './debts.js';
import { dayOf, dayText, shiftDay } from './ledger.js';
import type { NudgeCandidate, NudgeDraft, NudgeStore } from './nudge-store.js';
import {
  NUDGES_PER_DAY,
  SNOOZE_DAYS,
  nudgeTemplate,
  pickNudges,
  whyText,
  type Nudge,
} from './nudge.js';
import { NUDGE_TURNS, writeNudge } from './nudge-writer.js';
import type { WinbackStore } from './winback-store.js';
import {
  WINBACK_PER_DAY,
  isWinback,
  pickWinbacks,
  winbackText,
  winbackWhy,
  type Winback,
} from './winback.js';

export const NUDGE_BUTTON = 'cm:g:';
export const NUDGE_HOUR = 9;
const CHECK_EVERY = 10 * 60_000;
const ACCOUNTS = 500;
const DAY = 24 * 60 * 60_000;
/** Предел Telegram для кнопки «Скопировать». */
const COPY_MAX = 256;
const EDITED_MAX = 1_000;

type Channel = 'telegram' | 'whatsapp' | 'telegram_business';
const channelOf = (visitorId: string): Channel | null =>
  visitorId.startsWith('tgb:')
    ? 'telegram_business'
    : visitorId.startsWith('tg:')
      ? 'telegram'
      : visitorId.startsWith('wa:')
        ? 'whatsapp'
        : null;

export interface NudgesDeps {
  enabledFor: (userId: string) => boolean;
  deals: () => Pick<DealStore, 'get' | 'edit' | 'snooze' | 'settings' | 'turns'> | null;
  nudges: () => NudgeStore | null;
  /** Прошлые клиенты (winback.ts); нет — только открытые сделки. */
  winback?: () => Pick<WinbackStore, 'settings' | 'people'> | null;
  journal: () => Pick<ScenarioStore, 'settleAction'> | null;
  solutions: () => Pick<BuilderStore, 'getConversation' | 'addBotMessage'> | null;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  /** Чем занимается агент, его язык и правила владельца; `null` — агента уже нет. */
  agentOf: (
    userId: string,
    agentId: string,
  ) => Promise<{ purpose: string; language: Language; rules: string[] } | null>;
  /** Часовой пояс и рабочие дни бизнеса: 0 — воскресенье. */
  calendarOf: (userId: string) => Promise<{ timeZone: string; days: readonly number[] }>;
  /** Клиенту в мессенджер; с `check` — только узнать, можно ли. */
  customers: (
    channel: Channel,
    agentId: string,
    visitorId: string,
    text: string,
    options: { check?: boolean },
  ) => Promise<string>;
  /** Кто не заплатил (debt-commands.ts). */
  debts?: () => {
    all: (userId: string, today: string) => Promise<Debt[]>;
    of: (userId: string, dealId: string, today: string) => Promise<Debt | null>;
  };
  /** Итоги прошлой недели (sales-totals.ts); `null` — рассказывать не о чем. */
  weekly?: (userId: string) => Promise<CommandReply | null>;
  /** Не кончились ли действия месяца (scenarios/limits.ts). */
  allowed: (userId: string) => Promise<boolean>;
  canNotify: (userId: string) => boolean;
  send: (userId: string, message: CommandReply) => Promise<void>;
  /** Кнопка-ссылка на кабинет; пусто — адрес не https. */
  link: (path: string) => CommandButton[];
  now?: () => number;
}

/**
 * Часы и рабочие дни бизнеса — из настроек записи агента, который её ведёт; нет такого — пояс браузера
 * владельца и будни.
 */
export function businessCalendar(
  agents: ReadonlyArray<Pick<Solution, 'bot' | 'status'>>,
  ownerZone: string | null,
): { timeZone: string; days: number[] } {
  for (const agent of agents) {
    const settings = agent.status === 'active' ? readWorkerSettings(agent.bot?.worker) : null;
    if (!settings?.enabled || !hasWorkingHours(settings)) continue;
    // WEEKDAYS — с понедельника, у даты 0 — воскресенье.
    const days = WEEKDAYS.flatMap((day, index) =>
      settings.hours[day].length > 0 ? [(index + 1) % 7] : [],
    );
    return { timeZone: settings.timeZone, days };
  }
  return { timeZone: ownerZone ?? bookingTimeZone(null), days: [1, 2, 3, 4, 5] };
}

/** Кому пишем: клиент сделки или прошлый клиент. */
type Recipient = Pick<Deal, 'userId' | 'agentId' | 'conversationId' | 'customerContact'>;

/** О какой сумме текст: изменилась — старый не отправляем. */
const sumKey = (debt: Debt) => `${askedSum(debt)} ${debt.currency}`;
const byHandButtons = (contact: string | null, text: string): CommandButton[][] => {
  const row: CommandButton[] = [
    ...(text.length <= COPY_MAX ? [{ text: '📋 Скопировать', copy_text: { text } }] : []),
    ...chatLinks(contact, text).map(({ app, url }) => ({
      text: app === 'whatsapp' ? 'WhatsApp' : 'Telegram',
      url,
    })),
  ];
  return row.length > 0 ? [row] : [];
};
const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');
const plain = (html: string): CommandReply => ({ html, buttons: [] });
const GONE = 'Это сообщение уже решено или устарело. Клиенту ничего не ушло.';

export class Nudges {
  private readonly now: () => number;
  private checkedAt = 0;
  private busy = false;

  constructor(private readonly deps: NudgesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Владелец получает этот список: напоминания через 3 и 7 дней ему отдельно не нужны. */
  async active(userId: string): Promise<boolean> {
    const deals = this.deps.deals();
    if (!deals || !this.deps.enabledFor(userId) || !this.deps.canNotify(userId)) return false;
    const { enabled, digest } = await deals.settings(userId);
    return enabled && digest;
  }

  // ─── Утро ───────────────────────────────────────────────────────────────────

  /** Сколько сообщений ушло владельцам. */
  async sweep(): Promise<number> {
    const store = this.deps.nudges();
    const now = this.now();
    if (!store || this.busy || now - this.checkedAt < CHECK_EVERY) return 0;
    this.busy = true;
    this.checkedAt = now;
    let sent = 0;
    try {
      for (const { userId, lastDigestOn } of await store.accounts(ACCOUNTS)) {
        if (!this.deps.enabledFor(userId) || !this.deps.canNotify(userId)) continue;
        try {
          const { timeZone, days } = await this.deps.calendarOf(userId);
          const today = digestPeriod(now, NUDGE_HOUR, timeZone)?.today;
          if (!today || lastDigestOn === today) continue;
          if (!days.includes(new Date(`${today}T00:00:00Z`).getUTCDay())) continue;
          if (!(await store.claimDay(userId, today))) continue;
          const totals = await this.weekTotals(userId, lastDigestOn, today);
          const result = await this.morning(store, userId, today, timeZone);
          sent += result.sent;
          if (!totals && result.sent === 0 && result.failed > 0)
            await store.releaseDay(userId, today);
        } catch (error) {
          console.error(`[skills] утренний список не собран: ${errorName(error)}`);
        }
      }
    } finally {
      this.busy = false;
    }
    return sent;
  }

  /** С первым списком недели — итоги прошлой. Первый в жизни список приходит без них. */
  private async weekTotals(userId: string, before: string | null, today: string) {
    const day = new Date(`${today}T00:00:00Z`);
    const monday = shiftDay(today, -((day.getUTCDay() + 6) % 7));
    if (!this.deps.weekly || before === null || before >= monday) return false;
    try {
      const message = await this.deps.weekly(userId);
      if (message) await this.deps.send(userId, message);
      return message !== null;
    } catch (error) {
      console.error(`[skills] итоги недели не отправлены: ${errorName(error)}`);
      return false;
    }
  }

  private async morning(store: NudgeStore, userId: string, today: string, timeZone: string) {
    const found = await store.candidates(userId);
    const debts = found.length > 0 ? ((await this.deps.debts?.().all(userId, today)) ?? []) : [];
    const candidates = found.map((item) => ({
      ...item,
      debt: debts.find(({ dealId }) => dealId === item.deal.id) ?? null,
    }));
    let [sent, failed] = [0, 0];
    for (const nudge of pickNudges(candidates, today, this.now())) {
      if (sent + failed >= NUDGES_PER_DAY) break;
      const candidate = candidates.find(({ deal }) => deal.id === nudge.deal.id)!;
      let draft: NudgeDraft | null = null;
      try {
        const conversation = await this.conversation(nudge.deal);
        if (conversation && this.busyWith(conversation)) continue;
        const reach = await this.reach(nudge.deal, conversation);
        if (SILENT.has(reach)) continue;
        const text = await this.write(userId, nudge, candidate, today);
        draft = await store.propose(userId, {
          deal: nudge.deal,
          reason: nudge.reason,
          text,
          ...(nudge.debt ? { sum: sumKey(nudge.debt) } : {}),
        });
        const why = whyText(nudge, today, this.now());
        const line = dealLine(nudge.deal);
        await this.deps.send(
          userId,
          this.message(line, nudge.deal, draft, reach, conversation, why),
        );
        sent += 1;
      } catch (error) {
        failed += 1;
        console.error(`[skills] сделка ${nudge.deal.id} не предложена: ${errorName(error)}`);
        if (draft) await store.drop(userId, draft.id).catch(() => undefined);
      }
    }
    // Открытые сделки важнее: прошлые клиенты — на оставшиеся места.
    const past = await this.pastCustomers(
      store,
      userId,
      timeZone,
      Math.min(WINBACK_PER_DAY, NUDGES_PER_DAY - sent - failed),
    ).catch((error: unknown) => {
      console.error(`[skills] прошлые клиенты не собраны: ${errorName(error)}`);
      return { sent: 0, failed: 0 };
    });
    return { sent: sent + past.sent, failed: failed + past.failed };
  }

  /** «Давно не был» и «после услуги — другая»: до трёх, каждому — своё сообщение с кнопками. */
  private async pastCustomers(store: NudgeStore, userId: string, timeZone: string, places: number) {
    let [sent, failed] = [0, 0];
    const winback = this.deps.winback?.();
    if (!winback || places <= 0) return { sent, failed };
    const settings = await winback.settings(userId);
    if (!settings.enabled) return { sent, failed };
    const now = this.now();
    for (const item of pickWinbacks(await winback.people(userId), settings, now)) {
      if (sent + failed >= places) break;
      const { person } = item;
      const to: Recipient = {
        userId,
        agentId: person.agentId,
        conversationId: person.conversationId,
        customerContact: person.contact,
      };
      let draft: NudgeDraft | null = null;
      try {
        const conversation = await this.conversation(to);
        if (!conversation || this.busyWith(conversation)) continue;
        const reach = await this.reach(to, conversation);
        if (SILENT.has(reach)) continue;
        // Клиент страницы без телефона: написать некуда.
        if (reach === 'web' && chatLinks(person.contact, '').length === 0) continue;
        const text = winbackText(item, timeZone, await this.languageOf(userId, item));
        draft = await store.proposeWinback(userId, item, text);
        const line = escapeHtml(person.name ?? 'Клиент');
        const why = winbackWhy(item, timeZone, now);
        await this.deps.send(userId, this.message(line, to, draft, reach, conversation, why));
        sent += 1;
      } catch (error) {
        failed += 1;
        console.error(`[skills] прошлый клиент не предложен: ${errorName(error)}`);
        if (draft) await store.drop(userId, draft.id).catch(() => undefined);
      }
    }
    return { sent, failed };
  }

  /** Разговор ведёт сам владелец. */
  private busyWith = (conversation: BotConversation) =>
    humanReplying(conversation, new Date(this.now()));

  private async languageOf(userId: string, { person }: Winback): Promise<Language> {
    const turns =
      (await this.deps.deals()?.turns(userId, person.conversationId, NUDGE_TURNS)) ?? [];
    const agent = await this.deps.agentOf(userId, person.agentId);
    const said = turns.filter(({ role }) => role === 'customer').at(-1)?.text;
    return followupLanguage(said ?? '', agent?.language ?? 'ru');
  }

  private async write(
    userId: string,
    { deal, reason, debt }: Nudge,
    { last }: Pick<NudgeCandidate, 'last'>,
    today: string,
  ): Promise<string> {
    const agent = deal.agentId ? await this.deps.agentOf(userId, deal.agentId) : null;
    const turns = deal.conversationId
      ? ((await this.deps.deals()?.turns(userId, deal.conversationId, NUDGE_TURNS)) ?? [])
      : [];
    const said = turns.filter(({ role }) => role === 'customer').at(-1)?.text ?? last?.text;
    const language = followupLanguage(said ?? deal.title, agent?.language ?? 'ru');
    if (reason === 'debt') return reminderText(debt!, today, language);
    const caller = this.deps.callerOf(userId);
    if (caller) {
      const { text, code } = await writeNudge({
        gateway: this.deps.gateway,
        caller,
        taskId: `nudge-${randomUUID()}`,
        reason,
        deal,
        purpose: agent?.purpose ?? '',
        rules: agent?.rules ?? [],
        turns,
        today,
        language,
      });
      if (text) return text;
      console.warn(`[skills] сделка ${deal.id}: шаблон вместо текста модели (${code})`);
    }
    return nudgeTemplate(reason, deal.customerName, language);
  }

  /** «Напомнить» в «Кто должен»: то же предложение с кнопками, но по просьбе владельца. */
  async remind(userId: string, debt: Debt, today: string): Promise<CommandReply> {
    const store = this.deps.nudges();
    const deal = debt.dealId ? await this.deps.deals()?.get(userId, debt.dealId) : null;
    if (!store || !deal) {
      const text = reminderText(debt, today, 'ru');
      return {
        html: `<code>${escapeHtml(text)}</code>\n\nСам написать не могу: у счёта нет разговора с клиентом. Скопируйте текст.`,
        buttons: byHandButtons(debt.contact, text),
      };
    }
    const before = await store.debtRemindedAt(userId, deal.id);
    if (before) {
      const { timeZone } = await this.deps.calendarOf(userId);
      return plain(
        `Об оплате уже напоминали: ${dayText(dayOf(Date.parse(before), timeZone), today)}. Чаще раза в три дня не пишем.`,
      );
    }
    const conversation = await this.conversation(deal);
    const reach = await this.reach(deal, conversation);
    if (SILENT.has(reach)) {
      return plain('Клиент просил не писать или закрыл чат. Свяжитесь с ним сами.');
    }
    const nudge: Nudge = { deal, reason: 'debt', since: '', debt };
    const text = await this.write(userId, nudge, { last: null }, today);
    await store.replaceDebt(userId, deal.id);
    const draft = await store.propose(userId, { deal, reason: 'debt', text, sum: sumKey(debt) });
    return this.message(dealLine(deal), deal, draft, reach, conversation, null);
  }

  // ─── Сообщение владельцу ────────────────────────────────────────────────────

  /** `line` — кто и о чём, уже экранировано. */
  private message(
    line: string,
    to: Recipient,
    { id, text }: Pick<NudgeDraft, 'id' | 'text'>,
    reach: string,
    conversation: BotConversation | null,
    why: string | null,
  ): CommandReply {
    const act = (action: string, label: string): CommandButton => ({
      text: label,
      callback_data: `${NUDGE_BUTTON}${action}:${id}`,
    });
    const chat = /^tgb:(\d{1,20})$/u.exec(conversation?.visitorId ?? '')?.[1];
    const byHand = reach !== 'can_send';
    const html = [
      `<b>${line}</b>${why ? `\n${escapeHtml(why)}` : ''}`,
      `<code>${escapeHtml(text)}</code>`,
      ...(byHand
        ? [
            `${
              reach === 'outside_window'
                ? 'Прошло больше 24 часов, мессенджер не даёт мне написать.'
                : 'Сам написать здесь не могу.'
            } Скопируйте текст${chat ? ` и откройте <a href="tg://user?id=${chat}">чат</a>` : ''}.`,
          ]
        : []),
    ].join('\n\n');
    const open = conversation
      ? this.deps.link(
          `/solutions/${conversation.solutionId}?conversation=${encodeURIComponent(conversation.id)}#conversations`,
        )
      : this.deps.link('/sales');
    const later = act('l', 'Не сейчас');
    const buttons: CommandButton[][] = byHand
      ? [...byHandButtons(to.customerContact, text), [act('w', '✅ Написал'), later]]
      : [[act('s', '✉️ Отправить'), act('e', '✏️ Исправить')], [later]];
    return { html, buttons: [...buttons, open].filter((row) => row.length > 0) };
  }

  private async conversation(to: Recipient): Promise<BotConversation | null> {
    if (!to.conversationId || !to.agentId) return null;
    const found = await this.deps.solutions()?.getConversation(to.agentId, to.conversationId);
    return found?.ownerId === to.userId ? found : null;
  }

  /** `can_send` или почему нельзя. */
  private async reach(
    { agentId }: Recipient,
    conversation: BotConversation | null,
  ): Promise<string> {
    if (!conversation) return 'no_conversation';
    if (conversation.followupsOptOutAt) return 'stopped';
    const channel = channelOf(conversation.visitorId);
    if (!channel) return 'web';
    return this.deps.customers(channel, agentId!, conversation.visitorId, '', { check: true });
  }

  // ─── Решение владельца ──────────────────────────────────────────────────────

  /** Кнопки `cm:g:<действие>:<id>`. `null` — «Продажи» этому аккаунту не открыты. */
  async button(userId: string, [action, id = '']: readonly string[]): Promise<CommandReply | null> {
    const store = this.deps.nudges();
    const deals = this.deps.deals();
    if (!store || !deals || !this.deps.enabledFor(userId)) return null;
    const draft = await store.waiting(userId, id);
    if (!draft || (!draft.dealId && !isWinback(draft.reason))) return plain(GONE);
    if (action === 's') return this.deliver(userId, draft, draft.text);
    if (action === 'e') {
      return {
        html: 'Ответьте на это сообщение своим текстом — он сразу уйдёт клиенту.',
        buttons: [],
        ask: draft.id,
      };
    }
    if (action === 'l') {
      if (!(await store.decide(userId, id, 'declined'))) return plain(GONE);
      if (!draft.dealId) return plain('Хорошо, месяц об этом клиенте не напоминаю.');
      await deals.snooze(userId, draft.dealId, new Date(this.now() + SNOOZE_DAYS * DAY));
      return plain('Хорошо, напомню через неделю.');
    }
    if (action === 'w') {
      if (!(await store.decide(userId, id, 'done'))) return plain(GONE);
      if (!draft.dealId) return plain('✅ Отмечено. Месяц об этом клиенте не напоминаю.');
      await this.started(userId, draft.dealId);
      return plain('✅ Отмечено. Три дня об этом клиенте не напоминаю.');
    }
    return null;
  }

  /** Вопрос «Исправить» отправлен: ответ на него — новый текст. */
  async asked(userId: string, id: string, messageId: number): Promise<void> {
    await this.deps.nudges()?.asked(userId, id, messageId);
  }

  /** Ответ владельца на вопрос «Исправить»; `null` — это ответ не на него. */
  async edited(userId: string, messageId: number, message: string): Promise<CommandReply | null> {
    const store = this.deps.nudges();
    if (!store || !this.deps.enabledFor(userId)) return null;
    const draft = await store.byPrompt(userId, messageId);
    if (draft === null) return null;
    if (draft === 'decided') return plain(GONE);
    const text = message.trim();
    if (!text) return plain('Нужен текст. Клиенту пока ничего не ушло.');
    if (text.length > EDITED_MAX) {
      return plain(`Не больше ${EDITED_MAX} знаков. Клиенту пока ничего не ушло.`);
    }
    return this.deliver(userId, draft, text);
  }

  private async deliver(userId: string, draft: NudgeDraft, text: string): Promise<CommandReply> {
    const store = this.deps.nudges()!;
    const journal = this.deps.journal();
    const deal = draft.dealId ? await this.deps.deals()!.get(userId, draft.dealId) : null;
    const past: Recipient | null = isWinback(draft.reason)
      ? {
          userId,
          agentId: draft.agentId,
          conversationId: draft.conversationId,
          customerContact: null,
        }
      : null;
    const to = past ?? (deal && !isClosed(deal.stage) ? deal : null);
    const conversation = to ? await this.conversation(to) : null;
    if (!journal || !to || !conversation) {
      await store.decide(userId, draft.id, 'declined');
      return plain('Сделка уже закрыта или разговора больше нет. Клиенту ничего не ушло.');
    }
    if (draft.reason === 'debt' && deal) {
      const { timeZone } = await this.deps.calendarOf(userId);
      const debt = await this.deps.debts?.().of(userId, deal.id, dayOf(this.now(), timeZone));
      const asked = debt ? sumKey(debt) : null;
      const reminded = asked && (await store.debtRemindedAt(userId, deal.id));
      if (asked !== draft.sum || reminded) {
        await store.decide(userId, draft.id, 'declined');
        return plain(
          !asked
            ? 'Здесь уже всё оплачено. Клиенту ничего не ушло.'
            : reminded
              ? 'Об этой оплате недавно уже напоминали. Клиенту ничего не ушло.'
              : 'Сумма долга с тех пор изменилась. Клиенту ничего не ушло — спросите «кто мне должен?» и возьмите новый текст.',
        );
      }
    }
    const wrote = await store.customerWroteAt(userId, conversation.id);
    if (wrote !== null && Date.parse(wrote) > Date.parse(draft.createdAt)) {
      await store.decide(userId, draft.id, 'declined');
      return {
        html: 'Клиент уже написал сам — этот текст не отправляю. Посмотрите разговор.',
        buttons: [
          this.deps.link(
            `/solutions/${conversation.solutionId}?conversation=${encodeURIComponent(conversation.id)}#conversations`,
          ),
        ].filter((row) => row.length > 0),
      };
    }
    const reach = await this.reach(to, conversation);
    if (SILENT.has(reach)) {
      await store.decide(userId, draft.id, 'declined');
      return plain('Клиент просил не писать или закрыл чат. Ничего не отправляю.');
    }
    if (reach !== 'can_send') {
      const line = deal ? dealLine(deal) : 'Прошлый клиент';
      return this.message(line, to, { id: draft.id, text }, reach, conversation, null);
    }
    if (!(await this.deps.allowed(userId))) {
      return plain('Действия этого месяца закончились. Скопируйте текст и отправьте сами.');
    }
    if (!(await store.decide(userId, draft.id, 'running', text))) return plain(GONE);
    const result = await this.deps
      .customers(channelOf(conversation.visitorId)!, to.agentId!, conversation.visitorId, text, {})
      .catch(() => 'error');
    const status = result === 'sent' ? 'done' : NOT_SENT.has(result) ? 'failed' : 'unknown';
    await journal.settleAction(
      draft.id,
      status === 'done'
        ? { status }
        : { status, errorCode: /^[a-z0-9_]{1,40}$/u.test(result) ? result : 'error' },
      true,
    );
    if (status === 'failed') return plain('Не отправлено. Напишите клиенту сами.');
    if (status === 'unknown') return plain('Не знаю, дошло ли. Проверьте переписку.');
    await this.deps.solutions()!.addBotMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      solutionId: conversation.solutionId,
      ownerId: userId,
      role: 'assistant',
      content: text,
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
      createdAt: new Date(this.now()).toISOString(),
    });
    if (deal) await this.started(userId, deal.id);
    return plain('✅ Отправлено.');
  }

  /** Новой заявке написали — это уже разговор. */
  private async started(userId: string, dealId: string): Promise<void> {
    const deals = this.deps.deals()!;
    const deal = await deals.get(userId, dealId);
    if (deal?.stage === 'new') await deals.edit(userId, dealId, { stage: 'talking' });
  }
}

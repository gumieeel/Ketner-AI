/**
 * Сообщения клиентам о прошедших визитах: «напиши всем, кто не пришёл» (docs/CORE_V3.md, 5.2) и «Как
 * всё прошло?» (docs/SKILLS_V4.md, 2.5). Список — по отметкам владельца, текст и кнопка «Отправить».
 * Без нажатия не уходит ничего.
 *
 * - Текст собирает код: имя, услуга и время — из записи, слова владельца — одной фразой, которую он
 *   видит до отправки.
 * - Не больше 30 человек за раз и одно такое сообщение человеку в неделю; «не пишите» и «стоп»
 *   исключают. Кто не пришёл, но уже записался снова, в список не попадает.
 * - Мессенджер написать не даёт (окно 24 часа, запись с сайта) — ссылка, чтобы владелец написал сам.
 * - Каждое сообщение — строка журнала до отправки: обрыв второй раз его не отправит.
 */

import { randomUUID } from 'node:crypto';
import { escapeHtml } from '../builder/lead-notify.js';
import type { BotConversation } from '../builder/types.js';
import { formatSlot } from '../builder/worker/slots.js';
import type { Booking, BookingStore, VisitOutcome } from '../builder/worker/store.js';
import { clip } from '../mail/letter-text.js';
import { chatLinks } from '../scenarios/chat-links.js';
import type { ScenarioStore } from '../scenarios/store.js';
import { NOT_SENT, SILENT } from '../scenarios/visit-message.js';
import type { Language } from '../types.js';
import type { CommandReply } from './run.js';

export const PEOPLE_MAX = 30;
const VISITS_MAX = 100;
const LINES = 10;
const PENDING_MS = 60 * 60_000;

/** О чём пишем: кому, что и какими словами рассказать об этом владельцу. */
export interface VisitTopic {
  outcome: VisitOutcome;
  /** Кнопка «Отправить»: `cm:<буква>:<номер>`. */
  button: string;
  /** Записался снова — не пишем. */
  skipBooked: boolean;
  none: string;
  title: (people: number) => string;
  recent: (people: number) => string;
  skipped: (people: number) => string;
  text: (
    booking: Pick<Booking, 'customerName' | 'serviceName' | 'startsAt'>,
    note: string | null,
    zone: string,
    language: Language,
  ) => string;
  /** Что ещё записать в журнал. */
  details?: (booking: Booking) => Record<string, string>;
  /** Не писали ли об этом человеку недавно — кроме общего «раз в неделю». */
  asked?: (userId: string, agentId: string, visitorId: string) => Promise<boolean>;
}

export interface VisitMessagesDeps {
  topic: VisitTopic;
  bookings: () => Pick<BookingStore, 'markedVisits' | 'activeForVisitor' | 'get'> | null;
  conversation: (agentId: string, id: string) => Promise<BotConversation | null>;
  journal: () => Pick<
    ScenarioStore,
    'startMessage' | 'settleAction' | 'writtenRecently' | 'newBatch'
  > | null;
  /** `can_send` или почему нельзя; ничего не отправляет. */
  reach: (booking: Booking) => Promise<string>;
  write: (booking: Booking, text: string) => Promise<string>;
  languageOf: (userId: string, agentId: string) => Promise<Language>;
  timeZoneOf: (userId: string, agentId: string) => Promise<string>;
  /** Не кончились ли действия месяца (scenarios/limits.ts). */
  allowed: (userId: string) => Promise<boolean>;
  tell: (userId: string, message: CommandReply) => Promise<void>;
  now?: () => number;
}

interface Pending {
  userId: string;
  note: string | null;
  bookings: Booking[];
  until: number;
}

/** `chatId` — чат личного Telegram: ссылка открывает его, даже если номера нет. */
interface ByHand {
  visit: Booking;
  chatId: string | null;
}

const oneLine = (value: string, max: number) => clip(value.replace(/\s+/g, ' ').trim(), max);
const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');
const plain = (html: string): CommandReply => ({ html, buttons: [] });

export function noShowText(
  booking: Pick<Booking, 'customerName' | 'serviceName' | 'startsAt'>,
  note: string | null,
  zone: string,
  language: Language,
): string {
  const name = oneLine(booking.customerName, 60);
  const service = oneLine(booking.serviceName, 80);
  const when = formatSlot(Date.parse(booking.startsAt), zone, language);
  const parts =
    language === 'en'
      ? [
          `Hello, ${name}! You had a booking: ${service}, ${when}. It looks like you could not make it.`,
          note,
          'Would you like another time? Write when it suits you.',
        ]
      : [
          `Здравствуйте, ${name}! Вы были записаны: ${service}, ${when}. Похоже, прийти не получилось.`,
          note,
          'Подобрать другое время? Напишите, когда вам удобно.',
        ];
  return parts.filter(Boolean).join(' ');
}

export const NO_SHOW: VisitTopic = {
  outcome: 'no_show',
  button: 'm',
  skipBooked: true,
  none: 'Отмеченных «не был» за это время нет. Отметить можно в разделе «Записи» агента или вечером, когда бот спросит.',
  title: (people) => `Не пришли: ${people}`,
  recent: (people) => `Уже писали за последние 7 дней: ${people}.`,
  skipped: (people) => `Не пишем (записались снова или просили не писать): ${people}.`,
  text: noShowText,
};

export class VisitMessages {
  private readonly now: () => number;
  /** Ждут кнопки. Сервер один; после перезапуска владелец напишет ещё раз. */
  private readonly pending = new Map<string, Pending>();
  private readonly sending = new Map<string, Promise<void>>();

  constructor(private readonly deps: VisitMessagesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Тесты: дождаться отправки. */
  async drain(): Promise<void> {
    await Promise.all(this.sending.values());
  }

  async propose(
    userId: string,
    range: { from: number; to: number },
    note: string | null,
  ): Promise<CommandReply> {
    const store = this.deps.bookings();
    const journal = this.deps.journal();
    if (!store || !journal) return plain('Запись клиентов сейчас недоступна.');
    const { topic } = this.deps;
    const { from, to } = range;
    const visits = await store.markedVisits(userId, topic.outcome, from, to, VISITS_MAX);
    if (visits.length === 0) return plain(topic.none);
    const people = new Set<string>();
    const ready: Booking[] = [];
    const byHand: ByHand[] = [];
    let skipped = 0;
    let recent = 0;
    // Новые первыми: у человека с двумя визитами говорим о последнем.
    for (const visit of visits) {
      const conversation = visit.conversationId
        ? await this.deps.conversation(visit.solutionId, visit.conversationId)
        : null;
      const person = `${visit.solutionId}:${conversation?.visitorId ?? visit.customerContact ?? visit.id}`;
      if (people.has(person)) continue;
      people.add(person);
      if (conversation) {
        const { visitorId } = conversation;
        const next = topic.skipBooked
          ? await store.activeForVisitor(visit.solutionId, visitorId, this.now())
          : [];
        if (next.length > 0 || conversation.followupsOptOutAt) {
          skipped += 1;
          continue;
        }
        if (
          (await journal.writtenRecently(userId, visit.solutionId, visitorId)) ||
          (await topic.asked?.(userId, visit.solutionId, visitorId))
        ) {
          recent += 1;
          continue;
        }
      }
      const reach = await this.deps.reach(visit);
      if (reach === 'can_send') ready.push(visit);
      else if (SILENT.has(reach)) skipped += 1;
      else {
        const chatId = /^tgb:(\d{1,20})$/.exec(conversation?.visitorId ?? '')?.[1] ?? null;
        byHand.push({ visit, chatId });
      }
    }
    const now = ready.slice(0, PEOPLE_MAX);
    const blocks = [
      `<b>${topic.title(people.size)}</b>`,
      ...(await this.preview(now, byHand, note)),
      ...(ready.length > now.length
        ? [`За раз пишу ${PEOPLE_MAX} людям. Остальным — после этих, той же фразой.`]
        : []),
      ...(recent > 0 ? [topic.recent(recent)] : []),
      ...(skipped > 0 ? [topic.skipped(skipped)] : []),
    ];
    if (now.length === 0) return plain(blocks.join('\n\n'));
    for (const [token, { until }] of this.pending) {
      if (until <= this.now()) this.pending.delete(token);
    }
    const token = randomUUID();
    this.pending.set(token, { userId, note, bookings: now, until: this.now() + PENDING_MS });
    return {
      html: blocks.join('\n\n'),
      buttons: [
        [{ text: `✉️ Отправить: ${now.length}`, callback_data: `cm:${topic.button}:${token}` }],
      ],
    };
  }

  private async preview(ready: readonly Booking[], byHand: readonly ByHand[], note: string | null) {
    const example = ready[0] ?? byHand[0]?.visit;
    const names = ready.slice(0, LINES).map((visit) => `• ${escapeHtml(this.name(visit))}`);
    if (ready.length > LINES) names.push(`И ещё ${ready.length - LINES}.`);
    const own = byHand.slice(0, LINES).map(({ visit, chatId }) => {
      const links = [
        ...(chatId ? [`<a href="tg://user?id=${chatId}">чат</a>`] : []),
        // Ссылки без текста: на десять человек с текстом сообщение не поместилось бы.
        ...chatLinks(visit.customerContact, '').map(
          ({ app, url }) => `<a href="${url}">${app === 'whatsapp' ? 'WhatsApp' : 'Telegram'}</a>`,
        ),
      ];
      return `• ${escapeHtml(this.name(visit))}${links.length ? ` — ${links.join(' · ')}` : ''}`;
    });
    if (byHand.length > LINES) own.push(`И ещё ${byHand.length - LINES}.`);
    return [
      ...(names.length > 0 ? [`Напишу сам:\n${names.join('\n')}`] : []),
      ...(own.length > 0
        ? [`Напишите сами — мессенджер не даёт мне написать первым:\n${own.join('\n')}`]
        : []),
      ...(example ? [`Текст:\n<code>${escapeHtml(await this.textFor(example, note))}</code>`] : []),
      ...(ready.length + byHand.length > 1
        ? ['Остальным — то же, со своим именем, услугой и временем.']
        : []),
    ];
  }

  private name = (visit: Booking) =>
    `${oneLine(visit.customerName, 40)}, ${oneLine(visit.serviceName, 50)}`;

  private async textFor(visit: Booking, note: string | null): Promise<string> {
    const { userId, solutionId } = visit;
    const [zone, language] = await Promise.all([
      this.deps.timeZoneOf(userId, solutionId),
      this.deps.languageOf(userId, solutionId),
    ]);
    return this.deps.topic.text(visit, note, zone, language);
  }

  /** Кнопка «Отправить»: отвечаем сразу, пишем в фоне, итог — вторым сообщением. */
  async send(userId: string, token: string): Promise<CommandReply> {
    const pending = this.pending.get(token);
    if (!pending || pending.userId !== userId || pending.until <= this.now()) {
      return plain('Кнопка устарела. Напишите ещё раз.');
    }
    if (this.sending.has(userId)) return plain('Прошлые сообщения ещё отправляются.');
    this.pending.delete(token);
    const work = (async () => {
      await this.deps.tell(userId, plain(await this.deliver(pending)));
    })()
      .catch((error: unknown) => {
        console.error(`[commands] сообщения о визитах: ${errorName(error)}`);
      })
      .finally(() => this.sending.delete(userId));
    this.sending.set(userId, work);
    return plain(`Отправляю: ${pending.bookings.length}. Напишу, когда закончу.`);
  }

  private async deliver({ userId, note, bookings }: Pending): Promise<string> {
    const { topic } = this.deps;
    const journal = this.deps.journal();
    const store = this.deps.bookings();
    if (!journal || !store) return 'Не отправлено: база недоступна. Напишите ещё раз.';
    const batchId = journal.newBatch();
    let sent = 0;
    const failed: string[] = [];
    const unclear: string[] = [];
    let left = 0;
    for (const [at, { id, solutionId }] of bookings.entries()) {
      if (!(await this.deps.allowed(userId))) {
        left = bookings.length - at;
        break;
      }
      // Пока владелец думал, отметку могли снять, а запись — удалить.
      const visit = await store.get(solutionId, id);
      if (visit?.userId !== userId || visit.status !== 'confirmed') continue;
      if (visit.visitOutcome !== topic.outcome || !visit.conversationId) continue;
      const conversation = await this.deps.conversation(solutionId, visit.conversationId);
      if (!conversation) continue;
      const text = await this.textFor(visit, note);
      const action = await journal.startMessage({
        userId,
        agentId: solutionId,
        conversationId: conversation.id,
        visitorId: conversation.visitorId,
        batchId,
        // `booking` — чтобы при удалении записи стереть и это (builder/worker/store.ts).
        details: {
          booking: id,
          to: oneLine(visit.customerName, 100),
          text,
          ...topic.details?.(visit),
        },
      });
      if (!action) continue;
      const result = await this.deps.write(visit, text).catch(() => 'error');
      const status = result === 'sent' ? 'done' : NOT_SENT.has(result) ? 'failed' : 'unknown';
      await journal.settleAction(
        action,
        status === 'done'
          ? { status }
          : { status, errorCode: /^[a-z0-9_]{1,40}$/.test(result) ? result : 'error' },
        true,
      );
      if (status === 'done') sent += 1;
      else
        (status === 'failed' ? failed : unclear).push(escapeHtml(oneLine(visit.customerName, 40)));
    }
    return [
      sent > 0 ? `✅ Отправлено: ${sent}.` : 'Никому не отправлено.',
      ...(failed.length > 0 ? [`Не дошло: ${failed.join(', ')}. Напишите сами.`] : []),
      ...(unclear.length > 0
        ? [`Не знаю, дошло ли: ${unclear.join(', ')}. Проверьте переписку.`]
        : []),
      ...(left > 0 ? [`Действия этого месяца закончились, осталось людей: ${left}.`] : []),
    ].join('\n\n');
  }
}

/**
 * «Как всё прошло?» после визита (docs/SKILLS_V4.md, 2.5). Вопрос отправляет владелец кнопкой
 * (owner-commands/visit-messages.ts). Ответ клиента сразу видит владелец, разговор продолжает агент, а
 * ссылку на отзыв добавляет код — каждому, кто ответил: просить отзыв только у довольных Google
 * запрещает.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import type { Booking } from '../builder/worker/store.js';
import { clip } from '../mail/letter-text.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { VisitMessages, type VisitMessagesDeps } from '../owner-commands/visit-messages.js';
import type { VisitTopic } from '../owner-commands/visit-messages.js';
import type { Language } from '../types.js';
import type { ReviewStore } from './review-store.js';

const DAY = 24 * 60 * 60_000;
/** За сколько дней назад спрашиваем: позже вопрос уже странный. */
const ASK_DAYS = 3;
export const REVIEW_LINKS_MAX = 3;
export const REVIEW_BUTTON: CommandButton = {
  text: '💬 Спросить, как всё прошло',
  callback_data: 'cm:h:ask',
};

const oneLine = (value: string, max: number) => clip(value.replace(/\s+/g, ' ').trim(), max);
const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export function reviewText(
  { customerName, serviceName }: Pick<Booking, 'customerName' | 'serviceName'>,
  language: Language,
): string {
  const name = oneLine(customerName, 60);
  const service = oneLine(serviceName, 80);
  return language === 'en'
    ? `Hello, ${name}! Thank you for coming to us: ${service}. How did it go? Reply here — if something was wrong, we will sort it out.`
    : `Здравствуйте, ${name}! Спасибо, что были у нас: ${service}. Как всё прошло? Ответьте здесь — если что-то было не так, мы разберёмся.`;
}

/** «Спроси клиентов, как всё прошло», «попроси отзывы». */
export const asksReviews = (message: string): boolean =>
  /(?:^|[^\p{L}])(?:спроси|узнай)\p{L}*\s(?:[^\s]+\s){0,5}?как\s(?:вс[её]\s)?прош(?:л[оаи]|[её]л)|(?:^|[^\p{L}])(?:попроси|собери|запроси)\p{L}*\s(?:[^\s]+\s){0,3}?отзыв|\bask\s(?:\S+\s){0,4}?(?:how\s(?:it|everything)\swent|for\s(?:a\s)?reviews?)\b/iu.test(
    message,
  );

/** Ссылка на страницу отзывов; `null` — не годится: только https, без логина и пробелов. */
export function reviewLink(value: string): string | null {
  const text = value.trim();
  if (text.length > 500 || /\s/.test(text) || !URL.canParse(text)) return null;
  const { protocol, hostname, username, password } = new URL(text);
  return protocol === 'https:' && hostname.includes('.') && !username && !password ? text : null;
}

/** К ответу агента — ссылки на отзыв. */
export function withReviewLinks(reply: string, links: readonly string[], language: Language) {
  if (links.length === 0) return reply;
  const ask =
    language === 'en'
      ? 'You can leave a review of the visit here:'
      : 'Отзыв о визите можно оставить здесь:';
  return `${reply.trimEnd()}\n\n${ask} ${links.join(' ')}`;
}

/** Агенту: о чём клиента спросили. Имя услуги — из записи, она уже без разметки. */
export function visitRules(service: string, language: Language): string {
  const about = oneLine(service, 80).replaceAll('<', '‹').replaceAll('>', '›');
  return language === 'en'
    ? `- The customer visited the business recently (${about}) and was just asked how it went. If they are happy, say thank you in one short sentence. If something was wrong, apologise in one sentence and say that their words have already been passed to the manager. If they gave no reason, always end with a question about what exactly was wrong. Do not argue, justify or blame; do not promise a refund, a discount, a redo or a time of reply unless the owner's data says so. Do not ask for a contact: the customer can be reached right here. Do not mention reviews: the system adds the link itself. If they ask about something else, answer as usual.`
    : `- Клиент недавно был у бизнеса (${about}), и его только что спросили, как всё прошло. Доволен — скажи спасибо одной короткой фразой. Что-то было не так — извинись одной фразой и скажи, что его слова уже переданы руководителю. Причину не назвал — обязательно закончи вопросом, что именно было не так. Не спорь, не оправдывайся и не ищи виноватых; не обещай возврата, скидки, переделки и срока ответа, если этого нет в данных владельца. Контакт не проси: с клиентом уже есть связь здесь. Об отзывах не пиши: ссылку добавит система. Спрашивает о другом — отвечай как обычно.`;
}

export interface ReviewsDeps extends Omit<VisitMessagesDeps, 'topic'> {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<ReviewStore, 'askedRecently' | 'take' | 'links'> | null;
  /** Кнопка-ссылка на кабинет; пусто — адрес не https. */
  link: (path: string) => CommandButton[];
}

/** Ответ клиента на «Как всё прошло?». */
export interface ReviewAnswer {
  service: string;
  /** Ссылки — только к первому ответу. */
  links: string[];
  first: boolean;
}

export class Reviews {
  private readonly messages: VisitMessages;
  private readonly now: () => number;

  constructor(private readonly deps: ReviewsDeps) {
    this.now = deps.now ?? Date.now;
    const topic: VisitTopic = {
      outcome: 'came',
      button: 'h',
      skipBooked: false,
      none: `За последние ${ASK_DAYS} дня нет записей с отметкой «был». Отметить можно в разделе «Записи» агента или вечером, когда бот спросит.`,
      title: (people) => `Были у вас: ${people}`,
      recent: (people) => `Недавно уже писали: ${people}.`,
      skipped: (people) => `Не пишем (просили не писать): ${people}.`,
      text: (booking, _note, _zone, language) => reviewText(booking, language),
      details: ({ serviceName }) => ({ why: 'review', service: oneLine(serviceName, 80) }),
      asked: async (...person) => (await deps.store()?.askedRecently(...person)) ?? false,
    };
    this.messages = new VisitMessages({ ...deps, topic });
  }

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  /** Тесты: дождаться отправки. */
  drain = () => this.messages.drain();

  async propose(userId: string): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const now = this.now();
    const reply = await this.messages.propose(
      userId,
      { from: now - ASK_DAYS * DAY, to: now },
      null,
    );
    const links = await this.deps.store()!.links(userId);
    if (reply.buttons.length === 0 || links.length > 0) return reply;
    return {
      html: `${reply.html}\n\nСсылка на отзывы не указана. Добавьте её в «Продажах» — бот даст её каждому, кто ответит.`,
      buttons: [...reply.buttons, this.deps.link('/sales')].filter((row) => row.length > 0),
    };
  }

  /** `cm:h:ask` и `cm:h:<номер>`. */
  async button(userId: string, value: string): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    return value === 'ask' ? this.propose(userId) : this.messages.send(userId, value);
  }

  /**
   * Клиент написал: ответ ли это на «Как всё прошло?». Первый ответ сразу уходит владельцу. Сбой ответу
   * клиенту не мешает.
   */
  async answer(input: {
    userId: string;
    agentId: string;
    conversationId: string;
    text: string;
  }): Promise<ReviewAnswer | null> {
    const { userId, agentId, conversationId, text } = input;
    try {
      const store = this.deps.store();
      if (!store || !this.deps.enabledFor(userId)) return null;
      const asked = await store.take(userId, conversationId);
      if (!asked) return null;
      const { service, first, name } = asked;
      if (!first) return { service, first, links: [] };
      const path = `/solutions/${agentId}?conversation=${encodeURIComponent(conversationId)}#conversations`;
      void this.deps
        .tell(userId, {
          html: `💬 <b>${escapeHtml(name || 'Клиент')}</b> — как всё прошло (${escapeHtml(service)}):\n«${escapeHtml(oneLine(text, 600))}»`,
          buttons: [this.deps.link(path)].filter((row) => row.length > 0),
        })
        .catch((error: unknown) => {
          console.error(`[reviews] владельцу не сообщили: ${errorName(error)}`);
        });
      return { service, first, links: await store.links(userId) };
    } catch (error) {
      console.error(`[reviews] ответ о визите не разобран: ${errorName(error)}`);
      return null;
    }
  }
}

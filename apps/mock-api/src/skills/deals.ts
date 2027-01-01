/**
 * Сделка и её этапы (docs/SKILLS_V4.md, 2.1; таблица 0033). Здесь только правила, без базы и модели:
 * что случилось с клиентом → какая сделка создаётся и куда сдвигается. Одно и то же событие можно
 * подать дважды: второй раз ничего не изменится.
 */

import { newDraftId } from '../builder/draft-mode.js';
import { phoneDigits } from '../scenarios/chat-links.js';

export const DEAL_STAGES = ['new', 'talking', 'offered', 'agreed', 'won', 'lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];
export type DealSource =
  'web' | 'telegram' | 'telegram_personal' | 'whatsapp' | 'form' | 'mail' | 'manual';
export type DealActor = 'code' | 'ai' | 'owner';
export const LOST_REASONS = [
  'price',
  'timing',
  'competitor',
  'no_reply',
  'not_available',
  'opt_out',
  'other',
  'not_a_deal',
] as const;
export type LostReason = (typeof LOST_REASONS)[number];
/** Что исправил владелец: дальше это поле не меняет никто, кроме него. */
export type OwnerField = 'title' | 'customer' | 'amount' | 'next_step';

export interface Deal {
  id: string;
  userId: string;
  agentId: string | null;
  conversationId: string | null;
  source: DealSource;
  sourceKey: string | null;
  title: string;
  customerName: string | null;
  customerContact: string | null;
  contactKey: string | null;
  stage: DealStage;
  stageBy: DealActor;
  stageAt: string;
  reached: Partial<Record<DealStage, string>>;
  amount: number | null;
  currency: string | null;
  ownerFields: OwnerField[];
  nextStep: string | null;
  /** День, `2027-01-14`. */
  nextStepOn: string | null;
  lostReason: LostReason | null;
  readUntil: string | null;
  snoozedUntil: string | null;
  crm: 'amocrm' | 'bitrix24' | null;
  crmRef: string | null;
  /** Карточка клиента (customer-store.ts). */
  customerId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

/**
 * Что случилось. `lead`, `form`, `letter`, `price`, `booking` начинают сделку, если открытой нет;
 * `message` и `opt_out` только двигают открытую.
 */
export interface DealEvent {
  kind: 'lead' | 'form' | 'letter' | 'price' | 'booking' | 'message' | 'opt_out';
  at: string;
  agentId: string | null;
  conversationId: string | null;
  /** Событие без разговора: ключ, по которому повтор узнаётся. */
  sourceKey: string | null;
  source: DealSource;
  title: string;
  name: string | null;
  contact: string | null;
}

const STAGE_OF: Record<DealEvent['kind'], DealStage> = {
  lead: 'new',
  form: 'new',
  letter: 'new',
  message: 'talking',
  price: 'offered',
  booking: 'agreed',
  opt_out: 'lost',
};
const STARTS = new Set<DealEvent['kind']>(['lead', 'form', 'letter', 'price', 'booking']);

export const isClosed = (stage: DealStage) => stage === 'won' || stage === 'lost';
export const stageRank = (stage: DealStage) => DEAL_STAGES.indexOf(stage);

/** Строка из слов клиента: без переносов, не длиннее поля. Пусто — `null`. */
export function dealText(value: string | null | undefined, max: number): string | null {
  const line = (value ?? '').replace(/\s+/gu, ' ').trim();
  return line ? [...line].slice(0, max).join('').trim() : null;
}
export const TITLE_MAX = 160;
export const CUSTOMER_MAX = 200;
export const NEXT_STEP_MAX = 200;

/** Имя в мессенджере, когда кроме него в контакте ничего нет: «@marat». */
const NICK = /^@[a-z0-9_.]{4,32}$/iu;
export const nickKey = (contact: string): string | null =>
  NICK.test(contact.trim()) ? contact.trim().toLowerCase() : null;

/** Телефон, почта или имя в мессенджере в одном виде: по нему видно, что клиент тот же. */
export function contactKey(contact: string | null): string | null {
  if (!contact) return null;
  const phone = phoneDigits(contact);
  if (phone) return phone;
  const mail = /[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+/u.exec(contact)?.[0]?.toLowerCase();
  return mail && mail.length <= 200 ? mail : nickKey(contact);
}

/** Этап назад не едет; после руки владельца его двигает только то, что случилось позже. */
export function canMove(
  deal: Pick<Deal, 'stage' | 'stageBy' | 'stageAt'>,
  to: DealStage,
  at: string,
): boolean {
  if (isClosed(deal.stage) || stageRank(to) <= stageRank(deal.stage)) return false;
  return deal.stageBy !== 'owner' || Date.parse(at) > Date.parse(deal.stageAt);
}

/** Новый этап вместе с датами; что можно и нельзя — решает вызывающий. */
export function moved(
  deal: Deal,
  stage: DealStage,
  by: DealActor,
  at: string,
  lostReason: LostReason | null = null,
): Deal {
  return {
    ...deal,
    stage,
    stageBy: by,
    stageAt: at,
    reached: { ...deal.reached, [stage]: deal.reached[stage] ?? at },
    closedAt: isClosed(stage) ? at : null,
    lostReason: stage === 'lost' ? lostReason : null,
  };
}

export function newDeal(
  userId: string,
  event: Omit<DealEvent, 'kind'>,
  stage: DealStage,
  by: DealActor = 'code',
): Deal {
  const customerContact = dealText(event.contact, CUSTOMER_MAX);
  return {
    id: `dl${newDraftId().slice(-24)}`,
    userId,
    agentId: event.agentId,
    conversationId: event.conversationId,
    source: event.source,
    sourceKey: event.sourceKey,
    title: dealText(event.title, TITLE_MAX) ?? 'Обращение',
    customerName: dealText(event.name, CUSTOMER_MAX),
    customerContact,
    contactKey: contactKey(customerContact),
    stage,
    stageBy: by,
    stageAt: event.at,
    reached: { [stage]: event.at },
    amount: null,
    currency: null,
    ownerFields: [],
    nextStep: null,
    nextStepOn: null,
    lostReason: null,
    readUntil: null,
    snoozedUntil: null,
    crm: null,
    crmRef: null,
    customerId: null,
    version: 1,
    createdAt: event.at,
    updatedAt: event.at,
    closedAt: null,
  };
}

export interface OwnerChange {
  title?: string | undefined;
  customerName?: string | null | undefined;
  customerContact?: string | null | undefined;
  amount?: number | null | undefined;
  currency?: string | undefined;
  nextStep?: string | null | undefined;
  nextStepOn?: string | null | undefined;
  stage?: DealStage | undefined;
  lostReason?: LostReason | undefined;
}

/**
 * Правка владельца. Изменённые поля дальше меняет только он. Вернул этап назад — значит, до
 * следующих сделка не доходила: в итогах их быть не должно.
 */
export function ownerEdited(deal: Deal, change: OwnerChange, at: string, currency: string): Deal {
  const next: Deal = { ...deal, title: dealText(change.title, TITLE_MAX) ?? deal.title };
  if (change.customerName !== undefined) {
    next.customerName = dealText(change.customerName, CUSTOMER_MAX);
  }
  if (change.customerContact !== undefined) {
    next.customerContact = dealText(change.customerContact, CUSTOMER_MAX);
    next.contactKey = contactKey(next.customerContact);
  }
  if (change.amount !== undefined) next.amount = change.amount;
  next.currency = next.amount === null ? null : (change.currency ?? deal.currency ?? currency);
  if (change.nextStep !== undefined) next.nextStep = dealText(change.nextStep, NEXT_STEP_MAX);
  if (change.nextStepOn !== undefined) next.nextStepOn = change.nextStepOn;
  if (next.nextStep === null) next.nextStepOn = null;
  const touched: Array<[OwnerField, boolean]> = [
    ['title', next.title !== deal.title],
    [
      'customer',
      next.customerName !== deal.customerName || next.customerContact !== deal.customerContact,
    ],
    ['amount', next.amount !== deal.amount || next.currency !== deal.currency],
    ['next_step', next.nextStep !== deal.nextStep || next.nextStepOn !== deal.nextStepOn],
  ];
  next.ownerFields = [
    ...new Set([
      ...deal.ownerFields,
      ...touched.flatMap(([field, changed]) => (changed ? [field] : [])),
    ]),
  ];
  const { stage } = change;
  if (stage === undefined) return next;
  if (stage === deal.stage) {
    return stage === 'lost' && change.lostReason
      ? { ...next, lostReason: change.lostReason }
      : next;
  }
  const reached = Object.fromEntries(
    Object.entries(deal.reached).filter(([key]) => stageRank(key as DealStage) < stageRank(stage)),
  );
  // «Не купили» после «Оплачено» — оплаты не было.
  if (stage === 'lost') delete reached.won;
  return moved({ ...next, reached }, stage, 'owner', at, change.lostReason ?? 'other');
}

/** Имя и контакт, которых в сделке ещё нет. */
function withCustomer(deal: Deal, event: DealEvent): Deal {
  if (deal.ownerFields.includes('customer')) return deal;
  const customerName = deal.customerName ?? dealText(event.name, CUSTOMER_MAX);
  const customerContact = deal.customerContact ?? dealText(event.contact, CUSTOMER_MAX);
  if (customerName === deal.customerName && customerContact === deal.customerContact) return deal;
  return { ...deal, customerName, customerContact, contactKey: contactKey(customerContact) };
}

function advance(deal: Deal, event: DealEvent): Deal {
  const next = withCustomer(deal, event);
  const to = STAGE_OF[event.kind];
  // Сообщение, с которого сделка началась, — ещё не разговор о ней.
  if (event.kind === 'message' && Date.parse(event.at) <= Date.parse(deal.createdAt)) return next;
  // Договорились — «не пишите» относится к напоминаниям, а не к записи.
  if (event.kind === 'opt_out' && deal.stage === 'agreed') return next;
  if (!canMove(deal, to, event.at)) return next;
  return moved(next, to, 'code', event.at, event.kind === 'opt_out' ? 'opt_out' : null);
}

/** Одна ли это история: тот же разговор или тот же ключ; письма одного клиента — тоже одна. */
export function sameThread(deal: Deal, event: DealEvent): boolean {
  if (event.sourceKey !== null && deal.sourceKey === event.sourceKey) return true;
  if (event.conversationId !== null) return deal.conversationId === event.conversationId;
  if (event.kind !== 'letter' || deal.source !== 'mail') return false;
  const key = contactKey(event.contact);
  return key !== null && deal.contactKey === key;
}

/**
 * Разложить события по сделкам. `existing` — сделки тех же разговоров, ключей и адресов. Возвращает
 * только новые и изменённые.
 */
export function applyEvents(
  userId: string,
  existing: readonly Deal[],
  events: readonly DealEvent[],
): { created: Deal[]; changed: Deal[] } {
  const deals = [...existing];
  const fresh = new Set<string>();
  const touched = new Set<string>();
  const ordered = [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const event of ordered) {
    const thread = deals.filter((deal) => sameThread(deal, event));
    const open = thread.find((deal) => deal.closedAt === null);
    if (open) {
      const next = advance(open, event);
      if (next === open) continue;
      deals[deals.indexOf(open)] = next;
      touched.add(next.id);
      continue;
    }
    if (!STARTS.has(event.kind)) continue;
    const seen = thread.some(
      (deal) =>
        // «Это не сделка» — про весь разговор; остальное — уже учтено в закрытой.
        deal.lostReason === 'not_a_deal' ||
        (event.sourceKey !== null && deal.sourceKey === event.sourceKey) ||
        Date.parse(deal.closedAt!) >= Date.parse(event.at),
    );
    if (seen) continue;
    const created = newDeal(userId, event, STAGE_OF[event.kind]);
    deals.push(created);
    fresh.add(created.id);
  }
  return {
    created: deals.filter((deal) => fresh.has(deal.id)),
    changed: deals.filter((deal) => touched.has(deal.id) && !fresh.has(deal.id)),
  };
}

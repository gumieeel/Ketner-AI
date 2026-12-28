/**
 * Этапы Ketner ↔ этапы воронки в CRM владельца (docs/SKILLS_V4.md, 2.1). Только правила, без базы и
 * сети. Ketner предлагает соответствие по названиям, владелец один раз проверяет.
 */

import type { Deal, DealStage } from './deals.js';

export type CrmKind = 'amocrm' | 'bitrix24';
/** Этапы, которые выбирает владелец; «Оплачено» и «Не купили» в каждой CRM свои и одни. */
export const CRM_STAGES = ['new', 'talking', 'offered', 'agreed'] as const;
export type CrmStage = (typeof CRM_STAGES)[number];

export interface CrmPipeline {
  id: number;
  name: string;
  /** Открытые этапы по порядку. */
  stages: Array<{ id: string; name: string }>;
  won: string;
  lost: string;
}

const NAMES: Record<CrmStage, RegExp> = {
  new: /нов|заявк|первичн|входящ|new|lead/iu,
  talking: /контакт|перегов|выясн|квалиф|потребн|contact|discuss|qualif/iu,
  offered:
    /предлож|(?<!\p{L})кп(?!\p{L})|расч[её]т|смет|презент|принима\p{L}*\s+решен|offer|quote|proposal/iu,
  agreed: /соглас|договор|сч[её]т|предоплат|запис|контракт|agreed|invoice|contract/iu,
};

/**
 * Соответствие по названиям, а где название ничего не сказало — предыдущий этап. Назад по воронке не
 * идёт: «Договорились» не может стоять раньше «Предложили».
 */
export function suggestStages(stages: CrmPipeline['stages']): Record<CrmStage, string> {
  let at = 0;
  const pick = (stage: CrmStage): string => {
    if (stage !== 'new') {
      const found = stages.findIndex(({ name }, index) => index > at && NAMES[stage].test(name));
      if (found > at) at = found;
    }
    return stages[at]!.id;
  };
  return {
    new: pick('new'),
    talking: pick('talking'),
    offered: pick('offered'),
    agreed: pick('agreed'),
  };
}

export interface CrmSettings {
  enabled: boolean;
  kind: CrmKind;
  /** Адрес аккаунта CRM: подключили другой — прежнее соответствие к нему не относится. */
  account: string;
  pipelineId: number;
  stages: Record<DealStage, string>;
  /** С какого времени сделки уходят в CRM: прежние там, скорее всего, уже есть. */
  since: string;
}

/** Что Ketner последний раз видел или записал в CRM. */
export interface CrmMark {
  /** Этап и сумма сделки Ketner, уже переданные. */
  stage: DealStage;
  amount: number | null;
  contact: string | null;
  /** Что при этом стояло в CRM. */
  pipelineId: number;
  crmStage: string;
  crmAmount: number;
  /** Этап или сумму в CRM поменяли руками: дальше их меняет только владелец. */
  hands?: Array<'stage' | 'amount'>;
  /** Сделки в CRM больше нет. */
  gone?: true;
  /** Не раньше этого времени пробовать снова. */
  after?: string;
}

export interface CrmState {
  pipelineId: number;
  stage: string;
  amount: number;
}

export interface CrmChange {
  place?: { pipelineId: number; stage: string };
  amount?: number;
  contact?: string;
}

/** Сумма для CRM: валюта там одна, поэтому только в валюте бизнеса. В amoCRM сумма — целое число. */
export function crmAmount(
  deal: Pick<Deal, 'amount' | 'currency'>,
  currency: string,
  kind: CrmKind,
): number | null {
  if (deal.amount === null || deal.currency !== currency) return null;
  return kind === 'amocrm' ? Math.round(deal.amount) : deal.amount;
}

/** Есть ли что передать — до запроса к CRM. */
export function differs(deal: Deal, mark: CrmMark, currency: string, kind: CrmKind): boolean {
  const hands = mark.hands ?? [];
  const amount = crmAmount(deal, currency, kind);
  return (
    !mark.gone &&
    ((deal.stage !== mark.stage && !hands.includes('stage')) ||
      (amount !== null && amount !== mark.amount && !hands.includes('amount')) ||
      (mark.contact === null && deal.customerContact !== null))
  );
}

/**
 * Что изменить в CRM. То, что там с прошлого раза поменяли, больше не трогаем: в CRM работают люди, и
 * Ketner не должен возвращать их сделку назад.
 */
export function crmChange(
  deal: Deal,
  mark: CrmMark,
  now: CrmState,
  settings: Pick<CrmSettings, 'kind' | 'pipelineId' | 'stages'>,
  currency: string,
): { change: CrmChange; mark: CrmMark } {
  const hands = new Set(mark.hands ?? []);
  const change: CrmChange = {};
  const { kind } = settings;
  const place = { pipelineId: settings.pipelineId, stage: settings.stages[deal.stage] };
  const amount = crmAmount(deal, currency, kind);
  const at = (stage: string, pipelineId: number) =>
    now.stage === stage && now.pipelineId === pipelineId;
  // Уже там, куда ведём, — это прошлая попытка, ответ на которую не дошёл.
  if (!at(mark.crmStage, mark.pipelineId) && !at(place.stage, place.pipelineId)) hands.add('stage');
  if (now.amount !== mark.crmAmount && now.amount !== amount) hands.add('amount');
  const next: CrmMark = {
    stage: deal.stage,
    amount,
    contact: mark.contact ?? deal.customerContact,
    pipelineId: now.pipelineId,
    crmStage: now.stage,
    crmAmount: now.amount,
    ...(hands.size > 0 ? { hands: [...hands] } : {}),
  };
  if (deal.stage !== mark.stage && !hands.has('stage')) {
    if (place.stage !== now.stage || place.pipelineId !== now.pipelineId) change.place = place;
    next.pipelineId = place.pipelineId;
    next.crmStage = place.stage;
  }
  if (amount !== null && amount !== now.amount && !hands.has('amount')) {
    change.amount = amount;
    next.crmAmount = amount;
  }
  if (mark.contact === null && deal.customerContact !== null) change.contact = deal.customerContact;
  return { change, mark: next };
}

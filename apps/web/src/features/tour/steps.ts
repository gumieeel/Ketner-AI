import type { TranslationKey } from '@/i18n';

/** Открытые аккаунту разделы: о закрытых обзор молчит. */
export interface TourSections {
  /** «Продажи», «Деньги», «Клиенты», «Документы»… */
  skills: boolean;
  /** Сценарии, а с ними и поручения боту словами. */
  scenarios: boolean;
}

export interface TourStep {
  id: string;
  /** Раздел, который открывается на этом шаге. */
  to: string;
  title: TranslationKey;
  text: TranslationKey;
  /** Что можно написать боту вместо того, чтобы идти в раздел. */
  says: readonly TranslationKey[];
}

/**
 * Шаги обзора: настоящие разделы в порядке меню и в конце — бот. Одна мысль на шаг, весь обзор —
 * около минуты, поэтому «Остатки» и «Сотрудники» показаны фразами боту, без своего шага.
 */
export function tourSteps({ skills, scenarios }: TourSections): TourStep[] {
  const step = (
    id: string,
    title: TranslationKey,
    says: readonly TranslationKey[] = [],
  ): TourStep => ({
    id,
    to: `/${id}`,
    title,
    text: `tour.${id}` as TranslationKey,
    says: scenarios ? says : [],
  });
  return [
    step('today', 'today.title'),
    step('inbox', 'nav.inbox'),
    ...(skills
      ? [
          step('sales', 'sales.title', ['tour.say.deal']),
          step('money', 'money.title', ['tour.say.spent']),
          step('customers', 'customers.title', ['tour.say.customer']),
          step('documents', 'documents.title', ['tour.say.invoice']),
        ]
      : []),
    step('solutions', 'nav.solutions'),
    ...(skills ? [] : [step('analyses', 'nav.analyses')]),
    {
      id: 'bot',
      to: '/today',
      title: scenarios ? 'tour.bot.title' : 'tour.bot.titleShort',
      text: scenarios ? 'tour.bot' : 'tour.bot.short',
      says: !scenarios
        ? []
        : skills
          ? ['tour.say.leads', 'tour.say.debts', 'tour.say.stock', 'tour.say.task']
          : ['tour.say.leads', 'tour.say.tomorrow', 'tour.say.remember'],
    },
  ];
}

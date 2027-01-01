import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { buttonClasses } from '@/components/ui/button-classes';
import { STARTING_PRICE } from '@/features/billing/tiers';
import type { AnalysisView, LaunchStatus } from '@/features/discovery/api';
import { useTranslation } from '@/i18n';

/** Без тарифа работают клиенты, сделки и учёт денег; остальное — с тарифом (сервер: skills/plan.ts). */
const FREE_TO_TRY: readonly string[] = ['own_crm', 'own_money'];

/** Кнопка раздела: вошедшему — сразу раздел, гостю — вход и тот же раздел. */
export function SectionLink({
  section,
  guest,
  primary = false,
}: {
  section: { name: string; path: string };
  guest: boolean;
  primary?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Link
      to={guest ? `/login?redirect=${encodeURIComponent(section.path)}` : section.path}
      aria-label={t(guest ? 'analysis.own.loginToOpenNamed' : 'analysis.own.openNamed', {
        name: section.name,
      })}
      className={buttonClasses({
        variant: primary ? 'primary' : 'outline',
        size: 'sm',
        className: 'self-start',
      })}
    >
      {t(guest ? 'analysis.own.loginToOpen' : 'analysis.own.open')}
    </Link>
  );
}

/** Строка о цене под возможностью, которую решает раздел Ketner. */
export function SectionNote({
  name,
  launch,
  paidTier,
}: {
  name: string;
  launch: LaunchStatus;
  paidTier: boolean;
}) {
  const { t } = useTranslation();
  return (
    <p data-testid="section-note" className="mt-3 text-[15px] leading-6 text-muted">
      <span className="font-medium text-text">{t('analysis.own.section', { name })}</span>{' '}
      {launch !== 'now'
        ? t('analysis.own.noteSoon', { price: STARTING_PRICE })
        : paidTier
          ? t('analysis.own.noteIncluded')
          : t('analysis.own.notePrice', { price: STARTING_PRICE })}
    </p>
  );
}

/**
 * «Что можно вести прямо в Ketner»: разделы, которые подходят бизнесу, но не попали в возможности.
 * Список, причины и статус считает сервер (discovery/own-services.ts); здесь — показ и цена.
 */
export function OwnServices({ analysis, paidTier }: { analysis: AnalysisView; paidTier: boolean }) {
  const { t } = useTranslation();
  const items = analysis.ownServices ?? [];
  if (items.length === 0) return null;
  const open = items.every((item) => item.launch === 'now');
  const tryFree = open && !paidTier && items.some((item) => FREE_TO_TRY.includes(item.id));
  return (
    <section aria-labelledby="own-services-title" data-testid="own-services">
      <h2 id="own-services-title" className="t-section">
        {t('analysis.own.title')}
      </h2>
      <p className="mt-2 max-w-[44rem] text-[15px] leading-6 text-muted">
        {open && paidTier ? (
          t('analysis.own.leadIncluded')
        ) : (
          <>
            {t(open ? 'analysis.own.lead' : 'analysis.own.leadSoon', { price: STARTING_PRICE })}{' '}
            {tryFree ? `${t('analysis.own.tryFree')} ` : null}
            <Link to="/pricing" className="text-accent underline underline-offset-4">
              {t('analysis.own.pricing')}
            </Link>
          </>
        )}
      </p>
      <ul className="ruled mt-3">
        {items.map((item) => (
          <li
            key={item.id}
            aria-labelledby={`own-${item.id}`}
            className="flex flex-col gap-4 py-5 md:flex-row md:items-start"
          >
            <div className="min-w-0 max-w-[44rem] flex-1">
              <h3 id={`own-${item.id}`} className="text-[18px] leading-6 font-semibold text-text">
                {item.name}
              </h3>
              <p className="mt-1 text-[15px] leading-6 text-success">{item.reason}</p>
              <p className="mt-1 text-[15px] leading-6 text-muted">{item.does}</p>
            </div>
            <div className="flex shrink-0">
              {item.launch === 'now' ? (
                <SectionLink section={item} guest={analysis.guest} />
              ) : (
                <Badge tone="neutral">{t('analysis.launch.soon')}</Badge>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

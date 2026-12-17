import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { buttonClasses } from '@/components/ui/button-classes';
import { useAuth } from '@/features/auth/auth-store';
import { STARTING_PRICE, TIERS } from '@/features/billing/tiers';
import {
  findNiche,
  nicheList,
  nichePath,
  starterPath,
  type NicheFacts,
} from '@/features/content/niches';
import { useTranslation, type TranslationKey } from '@/i18n';
import { pluralForm } from '@/lib/format-date';
import { NotFoundPage } from '@/pages/not-found-page';
import { NicheDemo } from './niche-demo';

/**
 * Страница ниши `/for/<id>` (очередь K, docs/NICHE_PAGES.md): что делает агент из заготовки, демо-чат,
 * тарифы и кнопка «Создать агента» — сразу к заготовке этой ниши. Всё, что сказано об агенте, — из
 * заготовки (niche-facts.json), о тарифах — из plan-facts.json. Отзывов и клиентов здесь нет: их нет
 * и в продукте, придумывать нельзя.
 */
export function NichePage() {
  const { niche: id } = useParams();
  const { t, language } = useTranslation();
  const niche = findNiche(id, language);
  const status = useAuth((state) => state.status);
  if (!niche) return <NotFoundPage />;

  // Гость регистрируется и попадает к той же заготовке; при отрисовке для поисковиков — гость.
  const create =
    status === 'authenticated'
      ? starterPath(niche.id)
      : `/signup?redirect=${encodeURIComponent(starterPath(niche.id))}`;
  const cta = { to: create, label: t('niche.cta') };

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-14 py-4 text-left md:gap-20 md:py-8">
      <header className="flex flex-col gap-5">
        <p className="text-[14px] font-medium text-muted">{niche.label}</p>
        <h1 className="t-display text-[clamp(2.25rem,3.5vw+0.75rem,3.75rem)] text-text">
          {t(`niche.${niche.id}.title` as TranslationKey)}
        </h1>
        <p className="max-w-[60ch] text-[17px] leading-relaxed text-muted">{niche.purpose}</p>
        <p className="max-w-[60ch] text-[15px] leading-7 text-muted">{t('niche.lead')}</p>
        <div className="flex flex-wrap items-center gap-3">
          <Link to={create} className={buttonClasses({ variant: 'primary', size: 'md' })}>
            {cta.label}
          </Link>
          <a href="#demo" className={buttonClasses({ variant: 'outline', size: 'md' })}>
            {t('niche.tryDemo')}
          </a>
        </div>
        <p className="text-[13px] text-subtle">{t('niche.free')}</p>
      </header>

      <WhatItDoes niche={niche} />
      <NicheDemo id={niche.id} cta={cta} />
      <Steps />
      <Pricing />

      <section aria-labelledby="niche-cta-title" className="flex flex-col gap-4">
        <h2 id="niche-cta-title" className="t-title text-text">
          {t('niche.finalTitle')}
        </h2>
        <p className="max-w-[60ch] text-[15px] leading-7 text-muted">{t('niche.finalText')}</p>
        <div>
          <Link to={create} className={buttonClasses({ variant: 'primary', size: 'md' })}>
            {cta.label}
          </Link>
        </div>
      </section>

      <OtherNiches current={niche.id} />
    </div>
  );
}

function WhatItDoes({ niche }: { niche: NicheFacts }) {
  const { t, language } = useTranslation();
  const bookingTiers = TIERS.filter((tier) => tier.bookingWorker).map((tier) => tier.name);
  const list = (items: readonly string[]) =>
    new Intl.ListFormat(language === 'ru' ? 'ru' : 'en', {
      style: 'long',
      type: 'conjunction',
    }).format(items);
  return (
    <section aria-labelledby="niche-does-title" className="flex flex-col gap-6">
      <h2 id="niche-does-title" className="t-title text-text">
        {t('niche.doesTitle')}
      </h2>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title={t('niche.answersTitle')}>
          <p>{t('niche.answersText')}</p>
          {niche.quickReplies.length > 0 ? (
            <p className="mt-2">
              {t('niche.quickReplies', {
                replies: niche.quickReplies.map((reply) => `«${reply}»`).join(', '),
              })}
            </p>
          ) : null}
        </Card>
        {niche.bookingServices.length > 0 ? (
          <Card title={t('niche.bookingTitle')}>
            <p>{t('niche.bookingText', { services: list(niche.bookingServices) })}</p>
            {bookingTiers.length > 0 ? (
              <p className="mt-2">{t('niche.bookingTiers', { tiers: list(bookingTiers) })}</p>
            ) : null}
          </Card>
        ) : (
          <Card title={t('niche.ordersTitle')}>
            <p>{t('niche.ordersText')}</p>
          </Card>
        )}
        <Card title={t('niche.handoffTitle')}>
          <Bullets items={niche.handoff} />
          <p className="mt-2">{t('niche.handoffNote')}</p>
        </Card>
        <Card title={t('niche.neverTitle')}>
          <Bullets items={niche.restrictions} />
          <p className="mt-3 font-medium text-text">{t('niche.criticalTitle')}</p>
          <Bullets items={niche.critical} />
        </Card>
      </div>
      <p className="max-w-[70ch] text-[14px] leading-6 text-muted">{t('niche.editable')}</p>
    </section>
  );
}

function Steps() {
  const { t } = useTranslation();
  const steps: { title: TranslationKey; text: TranslationKey }[] = [
    { title: 'niche.step1Title', text: 'niche.step1Text' },
    { title: 'niche.step2Title', text: 'niche.step2Text' },
    { title: 'niche.step3Title', text: 'niche.step3Text' },
  ];
  return (
    <section aria-labelledby="niche-steps-title" className="flex flex-col gap-6">
      <h2 id="niche-steps-title" className="t-title text-text">
        {t('niche.stepsTitle')}
      </h2>
      <ol className="grid gap-4 md:grid-cols-3">
        {steps.map((step, index) => (
          <li key={step.title} className="rounded-2xl border border-stroke bg-surface p-5">
            <p className="text-[13px] text-subtle tabular-nums">{index + 1}</p>
            <h3 className="mt-1 text-[16px] font-medium text-text">{t(step.title)}</h3>
            <p className="mt-2 text-[14px] leading-6 text-muted">{t(step.text)}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Pricing() {
  const { t, language } = useTranslation();
  const number = (value: number) => value.toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US');
  return (
    <section aria-labelledby="niche-pricing-title" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h2 id="niche-pricing-title" className="t-title text-text">
          {t('niche.pricingTitle')}
        </h2>
        <p className="max-w-[70ch] text-[15px] leading-7 text-muted">
          {t('niche.pricingText', { price: STARTING_PRICE })}
        </p>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {TIERS.map((tier) => (
          <li
            key={tier.id}
            data-testid={`niche-tier-${tier.id}`}
            className="flex flex-col gap-1 rounded-2xl border border-stroke bg-surface p-5"
          >
            <h3 className="text-[16px] font-semibold text-text">{tier.name}</h3>
            <p className="text-text">
              <span className="text-[24px] font-semibold tracking-tight tabular-nums">
                ${tier.priceUsd}
              </span>{' '}
              <span className="text-sm text-muted">{t('pricing.perMonth')}</span>
            </p>
            <p className="text-[14px] leading-6 text-muted">
              {t(
                `pricing.tier.solutions.${pluralForm(tier.activeSolutions, language)}` as TranslationKey,
                { count: number(tier.activeSolutions) },
              )}
              <br />
              {t('pricing.tier.requests', { count: number(tier.monthlyRequests) })}
            </p>
          </li>
        ))}
      </ul>
      <div>
        <Link to="/pricing" className={buttonClasses({ variant: 'outline', size: 'md' })}>
          {t('niche.pricingLink')}
        </Link>
      </div>
    </section>
  );
}

function OtherNiches({ current }: { current: string }) {
  const { t, language } = useTranslation();
  const others = nicheList(language).filter((item) => item.id !== current);
  return (
    <nav
      aria-labelledby="niche-other-title"
      className="flex flex-col gap-3 border-t border-stroke pt-8"
    >
      <h2 id="niche-other-title" className="text-[16px] font-medium text-text">
        {t('niche.otherTitle')}
      </h2>
      <ul className="flex flex-wrap gap-2">
        {others.map((item) => (
          <li key={item.id}>
            <Link
              to={nichePath(item.id)}
              className="inline-flex min-h-9 items-center rounded-full border border-stroke bg-surface px-3.5 py-1.5 text-[14px] text-text hover:border-stroke-strong"
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-2xl border border-stroke bg-surface p-5 text-[14px] leading-6 text-muted">
      <h3 className="mb-2 text-[16px] font-medium text-text">{title}</h3>
      {children}
    </div>
  );
}

function Bullets({ items }: { items: readonly string[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

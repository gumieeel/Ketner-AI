import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Accordion } from '@/components/ui/accordion';
import { buttonClasses } from '@/components/ui/button-classes';
import { HOME_FAQ, HOW_IT_WORKS, IMPLEMENTATION } from '@/features/discovery/home-content';
import { INDUSTRIES } from '@/features/discovery/industries';
import { useTranslation, type TranslationKey } from '@/i18n';
import { STARTING_PRICE } from '@/features/billing/tiers';
import { TRIAL_DAYS } from '@/features/billing/trial';
import { DemoAgentsSection } from './demo-agents-section';

/**
 * Разделы ниже первого экрана: как это работает, демо-агенты, отрасли, что после анализа, цены,
 * вопросы и контакты. Один приём на всех: жирная линейка, слева заголовок, справа содержимое.
 */
export function HomeSections() {
  const { t, language } = useTranslation();

  return (
    <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-20 px-4 pt-20 sm:px-6 md:gap-24 lg:px-8">
      <HomeSection
        id="how-it-works"
        titleKey="discoveryHome.howTitle"
        leadKey="discoveryHome.howLead"
      >
        {/* Здесь порядок важен, поэтому шаги пронумерованы. */}
        <ol className="ruled flex flex-col">
          {HOW_IT_WORKS.map((step, index) => (
            <li
              key={step.id}
              className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-4 py-5 first:pt-0 sm:grid-cols-[3rem_minmax(0,16rem)_minmax(0,1fr)]"
            >
              <span aria-hidden="true" className="t-figure text-[40px] text-success sm:row-span-2">
                {index + 1}
              </span>
              <h3 className="text-[18px] leading-6 font-semibold text-text">
                {step.title[language]}
              </h3>
              <p className="text-[16px] leading-6 text-muted max-sm:col-start-2 max-sm:mt-1">
                {step.text[language]}
              </p>
            </li>
          ))}
        </ol>
      </HomeSection>

      <DemoAgentsSection />

      <HomeSection
        id="solutions"
        titleKey="discoveryHome.solutionsTitle"
        leadKey="discoveryHome.solutionsLead"
      >
        <ul className="bars">
          {INDUSTRIES.map((industry) => (
            <li
              key={industry.id}
              className="grid gap-x-4 gap-y-2 px-3 py-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]"
            >
              <h3 className="text-[18px] leading-6 font-semibold text-text">
                {industry.label[language]}
              </h3>
              <ul className="flex flex-col gap-1 text-[16px] leading-6 text-text">
                {industry.typical[language].map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </HomeSection>

      <HomeSection
        id="implementation"
        titleKey="discoveryHome.implementationTitle"
        leadKey="discoveryHome.implementationLead"
      >
        <ul className="ruled flex flex-col">
          {IMPLEMENTATION.map((item) => (
            <li
              key={item.id}
              className="grid gap-x-4 gap-y-1 py-5 first:pt-0 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]"
            >
              <h3 className="text-[18px] leading-6 font-semibold text-text">
                {item.title[language]}
              </h3>
              <p className="text-[16px] leading-6 text-muted">{item.text[language]}</p>
            </li>
          ))}
        </ul>
      </HomeSection>

      <HomeSection id="pricing" titleKey="discoveryHome.pricingTitle">
        <p className="t-headline">{t('discoveryHome.pricingFigure', { price: STARTING_PRICE })}</p>
        <p className="mt-4 max-w-[38rem] text-[17px] leading-7 text-muted">
          {t('discoveryHome.pricingLead', { days: TRIAL_DAYS })}
        </p>
        <Link
          to="/pricing"
          className={buttonClasses({ variant: 'outline', size: 'md', className: 'mt-6' })}
        >
          {t('discoveryHome.pricingLink')}
        </Link>
      </HomeSection>

      <HomeSection id="faq" titleKey="discoveryHome.faqTitle">
        <Accordion
          className="border-t-0 [&>:first-child_button]:pt-0"
          items={HOME_FAQ.map((item) => ({
            id: item.id,
            title: item.q[language],
            content: item.a[language],
          }))}
        />
      </HomeSection>

      <HomeSection
        id="contacts"
        titleKey="discoveryHome.contactsTitle"
        leadKey="discoveryHome.contactsLead"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Link to="/contacts" className={buttonClasses({ variant: 'outline', size: 'md' })}>
            {t('discoveryHome.contactsLink')}
          </Link>
          <a href="#home-title" className={buttonClasses({ variant: 'ghost', size: 'md' })}>
            {t('discoveryHome.backToTop')}
          </a>
        </div>
      </HomeSection>
    </div>
  );
}

export function HomeSection({
  id,
  titleKey,
  leadKey,
  children,
}: {
  id: string;
  titleKey: TranslationKey;
  leadKey?: TranslationKey;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className="panel grid scroll-mt-20 gap-x-12 gap-y-7 lg:grid-cols-[minmax(0,19rem)_minmax(0,1fr)]"
    >
      <div>
        <h2 id={`${id}-title`} className="t-headline">
          {t(titleKey)}
        </h2>
        {leadKey ? (
          <p className="mt-4 max-w-[36rem] text-[17px] leading-7 text-muted">{t(leadKey)}</p>
        ) : null}
      </div>
      <div className="min-w-0 lg:pt-2">{children}</div>
    </section>
  );
}

import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { WIZARD_STEPS, type WizardStep } from '@/features/builder/wizard';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';

/**
 * Рамка мастера (docs/BUILDER_V1.md, раздел 3; подписи шагов — раздел 12, п. 1): заголовок по
 * типу решения и четыре шага. Пройденный шаг — ссылка, если для него есть адрес; будущие — текстом.
 */
export function WizardFrame({
  title,
  subtitle,
  current,
  hrefs = {},
  back,
  children,
}: {
  title: string;
  subtitle?: string;
  current: WizardStep;
  /** Адреса шагов, на которые можно вернуться. */
  hrefs?: Partial<Record<WizardStep, string>>;
  back?: { to: string; label: string };
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const currentIndex = WIZARD_STEPS.indexOf(current);
  return (
    <section aria-labelledby="page-title" className="page flex max-w-[76rem] flex-col">
      {back ? (
        <Link
          to={back.to}
          className="mb-3 self-start text-[15px] text-accent underline underline-offset-4"
        >
          {back.label}
        </Link>
      ) : null}
      <h1 id="page-title" className="t-page text-balance">
        {title}
      </h1>
      {subtitle ? <p className="mt-1 text-[15px] leading-6 text-muted">{subtitle}</p> : null}

      <nav aria-label={t('wizard.steps.label')} className="mt-6">
        <ol className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
          {WIZARD_STEPS.map((step, index) => {
            const done = index < currentIndex;
            const active = index === currentIndex;
            const href = hrefs[step];
            const content = (
              <>
                <span
                  aria-hidden="true"
                  className={cn(
                    'w-5 shrink-0 font-display text-[26px] leading-7',
                    done ? 'text-success' : active ? 'text-text' : 'text-subtle',
                  )}
                >
                  {done ? '✓' : index + 1}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span
                    className={cn(
                      'text-[16px] leading-6 font-medium',
                      active || done ? 'text-text' : 'text-muted',
                    )}
                  >
                    {t(`wizard.step.${step}` as TranslationKey)}
                    {done ? <span className="sr-only"> — {t('wizard.step.done')}</span> : null}
                  </span>
                  <span className="text-[14px] leading-5 text-subtle">
                    {t(`wizard.step.${step}.sub` as TranslationKey)}
                  </span>
                </span>
              </>
            );
            return (
              <li
                key={step}
                aria-current={active ? 'step' : undefined}
                data-step={step}
                className={cn('border-t-2 pt-3', active ? 'border-text' : 'border-rule')}
              >
                {href && !active ? (
                  <Link to={href} className="flex items-start gap-3 hover:underline">
                    {content}
                  </Link>
                ) : (
                  <div className="flex items-start gap-3">{content}</div>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
      {children}
    </section>
  );
}

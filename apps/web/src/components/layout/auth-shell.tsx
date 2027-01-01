import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { DEFAULT_DAY } from '@/features/discovery/example-days';
import { useTranslation } from '@/i18n';
import { DayPrintout } from '@/pages/home/day-printout';
import { Brand } from './brand';
import { LanguageToggle } from './language-toggle';
import { ThemeToggle } from './theme-toggle';
import { productSwitch } from '@/lib/product-switches';

export interface AuthShellProps {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  aside?: ReactNode;
}

/**
 * Сплит-каркас для страниц входа и регистрации.
 * На десктопе (lg+): слева форма, справа распечатка дня.
 * На мобильных (<lg): только форма, бренд и переключатели в шапке.
 */
export function AuthShell({ title, subtitle, children, footer, aside }: AuthShellProps) {
  const { t } = useTranslation();

  return (
    <div className="grid min-h-dvh grid-cols-1 bg-canvas lg:grid-cols-2">
      {/* Левая колонка — форма */}
      <div className="flex min-h-dvh min-w-0 flex-col justify-between px-5 py-6 sm:px-10 sm:py-8">
        <div className="flex w-full items-center justify-between gap-3">
          <Brand />
          <div className="flex items-center gap-1.5">
            <LanguageToggle />
            <ThemeToggle />
          </div>
        </div>

        <div className="mx-auto my-auto w-full max-w-[400px] py-8">
          <h1 className="t-page text-balance">{title}</h1>
          {subtitle ? <p className="mt-2 text-[16px] leading-6 text-muted">{subtitle}</p> : null}
          <div className="mt-8">{children}</div>
        </div>

        <div className="mx-auto flex w-full max-w-[400px] flex-wrap items-center justify-between gap-x-6 text-[15px]">
          {footer ? <div className="flex min-h-11 items-center">{footer}</div> : null}
          <Link
            to={productSwitch('chat') ? '/chat' : '/'}
            className="inline-flex min-h-11 items-center text-muted underline-offset-4 hover:text-text hover:underline"
          >
            {productSwitch('chat') ? t('auth.backToChat') : t('notFound.home')}
          </Link>
        </div>
      </div>

      {/* Правая колонка — зелёный стол и распечатка дня (только lg+) */}
      <div aria-hidden="true" className="hidden overflow-clip bg-desk lg:block">
        {aside ?? (
          <div className="mx-auto h-full max-w-[38rem] px-8">
            <DayPrintout industry={DEFAULT_DAY} className="h-full" />
          </div>
        )}
      </div>
    </div>
  );
}

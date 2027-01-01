import { useRef, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { buttonClasses } from '@/components/ui/button-classes';
import { PageIndex, usePageIndex } from '@/components/ui/page-index';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/features/auth/auth-store';
import type { SolutionStatus } from '@/features/builder/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { siteFeatures } from '@/lib/features';
import { NotFoundPage } from '@/pages/not-found-page';

/** Builder — только после входа (решение владельца) и при включённой платформе решений. */
export function BuilderGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const status = useAuth((state) => state.status);
  const location = useLocation();
  if (!siteFeatures().discovery) return <NotFoundPage />;
  if (status === 'loading') {
    return (
      <Page title={t('builder.title')}>
        <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      </Page>
    );
  }
  if (status !== 'authenticated') {
    return (
      <Page title={t('builder.title')}>
        <p className="t-lead mt-4">{t('builder.loginLead')}</p>
        <div className="mt-8">
          <Link
            to={`/login?redirect=${encodeURIComponent(location.pathname + location.search)}`}
            className={buttonClasses({ variant: 'primary', size: 'md' })}
          >
            {t('analysis.error.login')}
          </Link>
        </div>
      </Page>
    );
  }
  return <>{children}</>;
}

export function Page({
  title,
  back,
  actions,
  children,
  wide = false,
  index = false,
}: {
  title: ReactNode;
  back?: { to: string; label: string };
  actions?: ReactNode;
  children: ReactNode;
  /** `board` — доска в несколько колонок. */
  wide?: boolean | 'board';
  /** Длинная страница: рядом оглавление по заголовкам разделов. */
  index?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const entries = usePageIndex(root, index);
  return (
    <section
      aria-labelledby="page-title"
      className={cn(
        'page flex flex-col',
        index
          ? 'max-w-[76rem]'
          : wide === 'board'
            ? 'max-w-[104rem]'
            : wide
              ? 'max-w-[72rem]'
              : 'max-w-[56rem]',
      )}
    >
      {back ? (
        <Link
          to={back.to}
          className="mb-3 self-start text-[15px] text-accent underline underline-offset-4"
        >
          {back.label}
        </Link>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h1 id="page-title" className="t-page min-w-0 text-balance break-words">
          {title}
        </h1>
        {actions}
      </div>
      {index ? (
        <div className="grid gap-x-14 xl:grid-cols-[minmax(0,1fr)_15rem]">
          <div className="min-w-0 xl:col-start-2 xl:row-start-1 xl:mt-6">
            <PageIndex entries={entries} />
          </div>
          <div ref={root} className="flex min-w-0 flex-col xl:row-start-1">
            {children}
          </div>
        </div>
      ) : (
        children
      )}
    </section>
  );
}

const STATUS_TONE: Record<SolutionStatus, BadgeTone> = {
  draft: 'neutral',
  active: 'success',
  paused: 'warning',
};

export function StatusBadge({ status }: { status: SolutionStatus }) {
  const { t } = useTranslation();
  return (
    <Badge tone={STATUS_TONE[status]}>{t(`builder.status.${status}` as TranslationKey)}</Badge>
  );
}

/** Решение, которое этот сайт не умеет показывать (новый вид или шаблон): честно, без подмены чатом. */
export function UnsupportedSolution() {
  const { t } = useTranslation();
  return (
    <Page title={t('builder.unsupported')} back={{ to: '/solutions', label: t('builder.back') }}>
      <p className="t-lead mt-4">{t('builder.unsupportedLead')}</p>
    </Page>
  );
}

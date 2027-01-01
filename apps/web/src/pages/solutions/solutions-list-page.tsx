import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import {
  createBlankSolution,
  listAutomations,
  LIMITS,
  type SolutionView,
} from '@/features/builder/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { AllowanceLine } from './allowance-line';
import { EmptyState } from './empty-state';
import { TemplateGallery } from './template-gallery';
import { BuilderGate, Page, StatusBadge } from './shared';

/** «Мои автоматизации»: список, создание с нуля и из галереи, переход в чат включённого помощника. */
export function SolutionsListPage() {
  return (
    <BuilderGate>
      <SolutionsList />
    </BuilderGate>
  );
}

function SolutionsList() {
  const translator = useTranslation();
  const { t, language } = translator;
  const navigate = useNavigate();
  const [items, setItems] = useState<SolutionView[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await listAutomations();
      setItems(result.solutions);
    } catch (caught) {
      setError(caught);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const create = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    createBlankSolution(name.trim(), language)
      .then((solution) => navigate(`/solutions/${solution.id}`))
      .catch((caught: unknown) => {
        setError(caught);
        setCreating(false);
      });
  };

  return (
    <Page
      title={t('builder.list.title')}
      actions={
        items && items.length > 0 ? (
          <Link to="/solutions/new" className={buttonClasses()}>
            {t('builder.list.create')}
          </Link>
        ) : null
      }
    >
      <AllowanceLine className="mt-2 text-[15px]" />

      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/solutions" />
        </div>
      ) : null}
      {items === null && !error ? (
        <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      ) : null}
      {items && items.length === 0 ? (
        <EmptyState
          className="mt-8"
          title={t('builder.list.empty.title')}
          steps={[
            t('builder.list.empty.step1'),
            t('builder.list.empty.step2'),
            t('builder.list.empty.step3'),
          ]}
          actions={
            <>
              <Link
                to="/solutions/new"
                className={buttonClasses({ variant: 'primary', size: 'sm' })}
              >
                {t('builder.list.empty.starter')}
              </Link>
              <Link to="/" className={buttonClasses({ variant: 'outline', size: 'sm' })}>
                {t('builder.list.empty.analysis')}
              </Link>
            </>
          }
        />
      ) : null}
      {items && items.length > 0 ? (
        <ul className="ruled mt-7 flex flex-col border-y-2 border-text">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex flex-col gap-x-6 gap-y-3 py-5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link
                    to={`/solutions/${item.id}`}
                    className="t-title break-words hover:text-accent"
                  >
                    {item.name}
                  </Link>
                  <StatusBadge status={item.status} />
                </div>
                {item.today ? (
                  <p className="mt-1.5 text-[16px] leading-6 text-text">
                    {t('builder.list.today', {
                      replies: item.today.replies,
                      leads: item.today.newLeads,
                    })}
                  </p>
                ) : null}
                <p className="mt-1 text-[15px] leading-6 text-muted">
                  {item.template === 'study_assistant'
                    ? t('study.badge')
                    : t(`builder.type.${item.type}` as TranslationKey)}
                  {', '}
                  {formatDateTime(item.updatedAt, language)}
                </p>
              </div>
              {item.type === 'customer_bot' && item.bot && item.status !== 'draft' ? (
                <a
                  href={`/b/${item.bot.slug}`}
                  target="_blank"
                  rel="noopener"
                  className={buttonClasses({
                    variant: 'outline',
                    size: 'sm',
                    className: 'shrink-0 self-start',
                  })}
                >
                  {t('builder.list.openPage')}
                </a>
              ) : item.kind === 'assistant' && item.status === 'active' ? (
                <Link
                  to={`/solutions/${item.id}/chat`}
                  className={buttonClasses({
                    variant: 'outline',
                    size: 'sm',
                    className: 'shrink-0 self-start',
                  })}
                >
                  {t('builder.openChat')}
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <form onSubmit={create} className="mt-12 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="text-[15px] font-medium text-text">{t('builder.list.newName')}</span>
          <Input
            value={name}
            maxLength={LIMITS.name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('builder.list.namePlaceholder')}
          />
        </label>
        <Button
          type="submit"
          size="lg"
          variant="outline"
          loading={creating}
          disabled={creating || !name.trim()}
        >
          {t('builder.list.createBlank')}
        </Button>
      </form>
      <p className="mt-2 text-[14px] text-subtle">{t('builder.list.fromAnalysis')}</p>

      <TemplateGallery />
    </Page>
  );
}

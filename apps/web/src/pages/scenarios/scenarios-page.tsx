import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { buttonClasses } from '@/components/ui/button-classes';
import { Spinner } from '@/components/ui/spinner';
import { isClosed, scenariosApi, type ScenarioListItem } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { CrmCard } from './crm-card';
import { ScenarioBadge } from './parts';
import { RecentActions } from './recent-actions';

/** «Мои сценарии» (docs/CORE_V3.md, раздел 8): что ИИ делает сам и что стоит. */
export function ScenariosPage() {
  return (
    <BuilderGate>
      <ScenarioList />
    </BuilderGate>
  );
}

function ScenarioList() {
  const { t } = useTranslation();
  const [items, setItems] = useState<ScenarioListItem[] | null>(null);
  const [month, setMonth] = useState<{ used: number; limit: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    scenariosApi.list().then((page) => {
      setItems(page.scenarios);
      setMonth(page.month);
    }, setError);
  }, []);

  if (isClosed(error)) {
    return (
      <Page title={t('scenarios.title')}>
        <p className="t-lead mt-4">{t('scenarios.closed')}</p>
        <CrmCard />
      </Page>
    );
  }
  return (
    <Page
      title={t('scenarios.title')}
      actions={
        items ? (
          <div className="flex flex-wrap items-center gap-3">
            <Link to="/scenarios/new" className={buttonClasses({ variant: 'primary', size: 'md' })}>
              {t('scenarios.new')}
            </Link>
            {items.length > 0 ? (
              <Link
                to="/scenarios/journal"
                className={buttonClasses({ variant: 'outline', size: 'md' })}
              >
                {t('scenarios.journal.title')}
              </Link>
            ) : null}
          </div>
        ) : null
      }
    >
      <p className="t-lead mt-3 max-w-[44rem]">{t('scenarios.lead')}</p>
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/scenarios" />
        </div>
      ) : null}
      {items === null && !error ? (
        <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      ) : null}
      {items?.length === 0 ? (
        <p className="mt-8 text-[15px] leading-6 text-muted">{t('scenarios.empty')}</p>
      ) : null}
      {items && items.length > 0 ? (
        <RecentActions
          title="scenarios.journal.waiting"
          waiting
          names={new Map(items.map((item) => [item.id, item.name]))}
        />
      ) : null}
      {items && items.length > 0 ? (
        <ul className="ruled mt-8 flex flex-col border-y-2 border-text">
          {items.map((item) => (
            <li key={item.id}>
              <Link
                to={`/scenarios/${encodeURIComponent(item.id)}`}
                className="group flex min-h-16 flex-wrap items-center gap-x-3 gap-y-1 py-4"
              >
                <span className="t-section min-w-0 flex-1 break-words group-hover:text-accent">
                  {item.name}
                </span>
                <ScenarioBadge status={item.status} />
                {item.status === 'paused' && item.pausedReason ? (
                  <span className="w-full text-[15px] text-muted">
                    {t(`scenarios.paused.${item.pausedReason}`)}
                  </span>
                ) : null}
                <Week item={item} />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {month && items && items.length > 0 ? (
        <p className="mt-4 text-[15px] leading-6 text-muted">
          {t(month.used < month.limit ? 'scenarios.month' : 'scenarios.month.over', month)}
        </p>
      ) : null}
      <CrmCard />
    </Page>
  );
}

/** За неделю — только посчитанное: запуски, сделанное и неудачи. */
function Week({ item: { status, week } }: { item: ScenarioListItem }) {
  const { t } = useTranslation();
  if (week.runs === 0 && week.done === 0 && week.failed === 0) {
    return status === 'active' ? (
      <span className="w-full text-[15px] text-muted">{t('scenarios.week.none')}</span>
    ) : null;
  }
  return (
    <span className="w-full text-[15px] text-muted">
      {t('scenarios.week', { runs: week.runs, done: week.done })}
      {week.failed > 0 ? (
        <span className="text-danger">{t('scenarios.week.failed', { failed: week.failed })}</span>
      ) : null}
    </span>
  );
}

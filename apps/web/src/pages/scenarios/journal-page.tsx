import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  isClosed,
  scenariosApi,
  type ScenarioAction,
  type ScenarioSummary,
} from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { ActionCard } from './parts';

/** «Журнал» (docs/CORE_V3.md, раздел 6): что сделал ИИ, что ждёт решения, что можно отменить. */
export function JournalPage() {
  return (
    <BuilderGate>
      <Journal />
    </BuilderGate>
  );
}

function Journal() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const scenario = params.get('scenario') ?? '';
  const waiting = params.get('waiting') === '1';
  const [scenarios, setScenarios] = useState<ScenarioSummary[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    scenariosApi.list().then((body) => setScenarios(body.scenarios), setError);
  }, []);

  const filter = (next: { scenario?: string; waiting?: boolean }) => {
    const wanted = { scenario, waiting, ...next };
    setParams(
      {
        ...(wanted.scenario ? { scenario: wanted.scenario } : {}),
        ...(wanted.waiting ? { waiting: '1' } : {}),
      },
      { replace: true },
    );
  };

  if (isClosed(error)) {
    return (
      <Page title={t('scenarios.journal.title')}>
        <p className="t-lead mt-4">{t('scenarios.closed')}</p>
      </Page>
    );
  }
  return (
    <Page
      title={t('scenarios.journal.title')}
      back={{ to: '/scenarios', label: t('scenarios.back') }}
    >
      <p className="t-lead mt-4">{t('scenarios.journal.lead')}</p>
      <div className="mt-6 flex flex-wrap items-center gap-2">
        {[false, true].map((only) => (
          <Button
            key={String(only)}
            size="sm"
            variant={waiting === only ? 'primary' : 'outline'}
            aria-pressed={waiting === only}
            onClick={() => filter({ waiting: only })}
          >
            {t(only ? 'scenarios.journal.waiting' : 'scenarios.journal.all')}
          </Button>
        ))}
        {scenarios.length > 1 ? (
          <select
            aria-label={t('scenarios.journal.scenario')}
            value={scenario}
            onChange={(event) => filter({ scenario: event.target.value })}
            className="h-11 max-w-full min-w-0 rounded-xl border border-stroke bg-surface px-3 text-[16px] text-text"
          >
            <option value="">{t('scenarios.journal.everyScenario')}</option>
            {scenarios.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      <Entries
        key={`${scenario}:${waiting}`}
        scenario={scenario}
        waiting={waiting}
        names={new Map(scenarios.map((item) => [item.id, item.name]))}
      />
      <p className="mt-8 text-[13px] leading-5 text-muted">{t('scenarios.journal.kept')}</p>
    </Page>
  );
}

function Entries({
  scenario,
  waiting,
  names,
}: {
  scenario: string;
  waiting: boolean;
  names: ReadonlyMap<string, string>;
}) {
  const { t } = useTranslation();
  const [actions, setActions] = useState<ScenarioAction[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(
    async (before?: string) => {
      const page = await scenariosApi.journal({
        ...(scenario ? { scenario } : {}),
        waiting,
        ...(before ? { before } : {}),
      });
      setActions((shown) => (before ? [...(shown ?? []), ...page.actions] : page.actions));
      setNext(page.next);
    },
    [scenario, waiting],
  );
  useEffect(() => {
    load().catch(setError);
  }, [load]);

  const more = async () => {
    setBusy(true);
    setError(null);
    try {
      await load(next!);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-6 flex flex-col gap-3">
      {actions === null && !error ? (
        <p className="flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      ) : null}
      {actions?.length === 0 ? (
        <p className="text-[15px] leading-6 text-muted">
          {t(waiting ? 'scenarios.journal.nothingWaits' : 'scenarios.journal.empty')}
        </p>
      ) : null}
      {actions?.map((action) => (
        <ActionCard
          key={action.id}
          initial={action}
          scenarioName={
            action.scenarioId
              ? names.get(action.scenarioId)
              : t('scenarios.journal.deletedScenario')
          }
        />
      ))}
      {error ? <ErrorNotice error={error} redirect="/scenarios/journal" /> : null}
      {next ? (
        <Button
          variant="outline"
          className="self-start"
          loading={busy}
          disabled={busy}
          onClick={() => void more()}
        >
          {t('scenarios.journal.more')}
        </Button>
      ) : null}
    </div>
  );
}

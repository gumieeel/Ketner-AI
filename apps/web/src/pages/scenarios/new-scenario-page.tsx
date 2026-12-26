import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Spinner } from '@/components/ui/spinner';
import { listAutomations, type SolutionView } from '@/features/builder/api';
import {
  REQUEST_MAX,
  isClosed,
  scenariosApi,
  type ScenarioDraft,
  type ScenarioView,
} from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { DraftView, ScenarioSteps } from './parts';
import { cardClass, textareaClass } from './styles';

/** Новый сценарий: своими словами или готовый (docs/CORE_V3.md, раздел 3.1). */
export function NewScenarioPage() {
  return (
    <BuilderGate>
      <NewScenario />
    </BuilderGate>
  );
}

function NewScenario() {
  const { t, language } = useTranslation();
  const navigate = useNavigate();
  const [agents, setAgents] = useState<SolutionView[] | null>(null);
  const [agentId, setAgentId] = useState('');
  const [starters, setStarters] = useState<Array<ScenarioView & { id: string }>>([]);
  const [words, setWords] = useState('');
  /** Что собрано и из каких слов. */
  const [built, setBuilt] = useState<{ draft: ScenarioDraft; request: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    Promise.all([scenariosApi.starters(language), listAutomations()]).then(
      ([ready, { solutions }]) => {
        if (!live) return;
        const bots = solutions.filter((item) => item.type === 'customer_bot');
        setStarters(ready.starters);
        setAgents(bots);
        setAgentId((current) => current || (bots[0]?.id ?? ''));
      },
      (caught: unknown) => {
        if (live) setError(caught);
      },
    );
    return () => {
      live = false;
    };
  }, [language]);

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  };
  const build = (request: string) =>
    run('build', async () => {
      const draft = await scenariosApi.draft({ request, language, agentId });
      setBuilt({ draft, request });
    });
  const save = (name: string, view: ScenarioView, request?: string) =>
    run(name, async () => {
      const { scenario } = await scenariosApi.create(
        {
          agentId,
          spec: view.spec,
          source: request === undefined ? 'starter' : 'described',
          ...(request === undefined ? {} : { request }),
        },
        language,
      );
      navigate(`/scenarios/${encodeURIComponent(scenario.id)}`);
    });

  const back = { to: '/scenarios', label: t('scenarios.back') };
  const title = t('scenarios.new.title');
  if (isClosed(error)) {
    return (
      <Page title={title}>
        <p className="t-lead mt-4">{t('scenarios.closed')}</p>
      </Page>
    );
  }
  if (agents === null) {
    return (
      <Page title={title} back={back}>
        <div className="mt-8">
          {error ? (
            <ErrorNotice error={error} redirect="/scenarios/new" />
          ) : (
            <p className="flex items-center gap-2 text-[14px] text-muted">
              <Spinner /> {t('analysis.page.loading')}
            </p>
          )}
        </div>
      </Page>
    );
  }
  if (agents.length === 0) {
    return (
      <Page title={title} back={back}>
        <p className="t-lead mt-4">{t('scenarios.new.noAgent')}</p>
        <Link
          to="/solutions/new"
          className={`${buttonClasses({ variant: 'primary', size: 'md' })} mt-6 self-start`}
        >
          {t('scenarios.new.createAgent')}
        </Link>
      </Page>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void build(words.trim());
  };
  return (
    <Page title={title} back={back}>
      <form onSubmit={submit} className="mt-6 flex flex-col gap-3">
        <textarea
          aria-label={title}
          value={words}
          maxLength={REQUEST_MAX}
          rows={4}
          placeholder={t('scenarios.new.placeholder')}
          onChange={(event) => setWords(event.target.value)}
          className={textareaClass}
        />
        {agents.length > 1 ? (
          <label className="flex flex-col gap-1">
            <span className="text-[14px] text-muted">{t('scenarios.new.agent')}</span>
            <select
              value={agentId}
              onChange={(event) => setAgentId(event.target.value)}
              className="h-11 rounded-xl border border-stroke bg-surface px-4 text-[16px] text-text"
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <Button
          type="submit"
          className="self-start"
          loading={busy === 'build'}
          disabled={busy !== null || words.trim().length < 3}
        >
          {t('scenarios.new.build')}
        </Button>
      </form>
      <div aria-live="polite">
        {busy === 'build' ? (
          <p className="mt-4 text-[14px] text-muted">{t('scenarios.new.building')}</p>
        ) : null}
      </div>
      {error ? (
        <div className="mt-4">
          <ErrorNotice error={error} redirect="/scenarios/new" />
        </div>
      ) : null}

      {built ? (
        <section aria-label={t('scenarios.edit.preview')} className={`${cardClass} mt-6`}>
          <DraftView
            draft={built.draft}
            busy={busy !== null}
            onAnswer={(answer) =>
              void build(`${built.request.slice(0, REQUEST_MAX - answer.length - 1)}\n${answer}`)
            }
          />
          {built.draft.scenario ? (
            <>
              <Button
                className="mt-4"
                loading={busy === 'save'}
                disabled={busy !== null}
                onClick={() => void save('save', built.draft.scenario!, built.request)}
              >
                {t('scenarios.new.save')}
              </Button>
              <p className="mt-2 text-[13px] leading-5 text-muted">
                {t('scenarios.new.savedHint')}
              </p>
            </>
          ) : null}
        </section>
      ) : null}

      <h2 className="mt-10 text-[18px] font-medium text-text">{t('scenarios.new.starters')}</h2>
      <ul className="mt-4 flex flex-col gap-3">
        {starters.map((starter) => (
          <li key={starter.id} className={cardClass}>
            <h3 className="mb-2 text-[16px] font-medium text-text">{starter.described.name}</h3>
            <ScenarioSteps view={starter} />
            <Button
              variant="outline"
              size="sm"
              className="mt-4"
              aria-label={`${t('scenarios.new.take')}: ${starter.described.name}`}
              loading={busy === starter.id}
              disabled={busy !== null}
              onClick={() => void save(starter.id, starter)}
            >
              {t('scenarios.new.take')}
            </Button>
          </li>
        ))}
      </ul>
    </Page>
  );
}

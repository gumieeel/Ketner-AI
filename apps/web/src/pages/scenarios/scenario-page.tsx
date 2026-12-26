import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Field, Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { DiscoveryApiError } from '@/features/discovery/api';
import {
  REQUEST_MAX,
  scenariosApi,
  type ConnectionId,
  type ScenarioDetail,
  type ScenarioDraft,
  type TrialResult,
} from '@/features/scenarios/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { CrmCard } from './crm-card';
import { RecentActions } from './recent-actions';
import { SiteFormCard } from './site-form-card';
import { ActionCard, DraftView, ScenarioBadge, ScenarioSteps } from './parts';
import { cardClass, textareaClass } from './styles';

/** Экран сценария (docs/CORE_V3.md, разделы 3.1–3.2 и 8): шаги, подключения, проба, включение. */
export function ScenarioPage() {
  const { scenarioId = '' } = useParams();
  return (
    <BuilderGate>
      <ScenarioView key={scenarioId} id={scenarioId} />
    </BuilderGate>
  );
}

type Current = NonNullable<ScenarioDetail['current']>;

/** Где подключается сервис. Форма сайта и CRM подключаются на этом же экране. */
const connectHref = (connection: ConnectionId, agentId: string): string =>
  connection === 'owner_notice'
    ? '/settings'
    : connection === 'mailbox'
      ? '/inbox'
      : `/solutions/${encodeURIComponent(agentId)}`;

function ScenarioView({ id }: { id: string }) {
  const { t, language } = useTranslation();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<ScenarioDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<TranslationKey | null>(null);
  const [trial, setTrial] = useState<TrialResult | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setDetail(await scenariosApi.get(id, language));
  }, [id, language]);
  useEffect(() => {
    load().catch(setError);
  }, [load]);
  // Подключают сервисы на других страницах: вернулись — статус свежий.
  useEffect(() => {
    const refresh = () => void load().catch(() => undefined);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [load]);

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
      // Изменили в другой вкладке: показать, что есть сейчас.
      if (caught instanceof DiscoveryApiError && caught.status === 409) {
        await load().catch(() => undefined);
      }
    } finally {
      setBusy(null);
    }
  };

  const back = { to: '/scenarios', label: t('scenarios.back') };
  const current = detail?.current;
  if (!detail || !current) {
    return (
      <Page title={t('scenarios.title')} back={back}>
        <div className="mt-8">
          {error ? (
            <ErrorNotice error={error} redirect={`/scenarios/${id}`} />
          ) : (
            <p className="flex items-center gap-2 text-[14px] text-muted">
              <Spinner /> {t('analysis.page.loading')}
            </p>
          )}
        </div>
      </Page>
    );
  }

  const { scenario } = detail;
  const { unsupportedSteps, unsupportedConnections, connect } = current.blockers;
  const elsewhere = connect.filter((item) => item !== 'site_form' && item !== 'crm');
  const unsupported = unsupportedSteps.length > 0 || unsupportedConnections.length > 0;
  const works = scenario.status === 'active';
  const newVersion = scenario.activeVersion !== null && scenario.activeVersion !== current.number;
  const asks = current.described.steps.some((step) => step.kind === 'ask');
  const ready = !unsupported && connect.length === 0 && current.trialPassed;

  const enable = () =>
    run('enable', async () => {
      await scenariosApi.enable(id, { version: scenario.version, number: current.number });
      await load();
      setNotice('scenarios.enabledNotice');
    });
  const pause = () =>
    run('pause', async () => {
      await scenariosApi.pause(id);
      await load();
      setNotice('scenarios.pausedNotice');
    });
  const remove = () =>
    run('delete', async () => {
      await scenariosApi.remove(id);
      navigate('/scenarios');
    });

  return (
    <Page title={scenario.name} back={back} actions={<ScenarioBadge status={scenario.status} />}>
      {scenario.status === 'paused' && scenario.pausedReason ? (
        <p className="mt-3 text-[15px] text-muted">
          {t(`scenarios.paused.${scenario.pausedReason}`)}
        </p>
      ) : null}
      <div role="status">
        {notice ? (
          <p className="mt-4 rounded-xl border border-success/25 bg-success-soft px-4 py-3 text-[14px] leading-6 text-text">
            {t(notice)}
          </p>
        ) : null}
      </div>
      {error ? (
        <div className="mt-4">
          <ErrorNotice error={error} redirect={`/scenarios/${id}`} />
        </div>
      ) : null}

      <div className={`${cardClass} mt-6`}>
        <ScenarioSteps view={current} unsupported={unsupportedSteps} />
      </div>
      {unsupported ? (
        <p className="mt-3 text-[14px] leading-6 text-text">{t('scenarios.unsupported')}</p>
      ) : null}

      {elsewhere.length > 0 || unsupportedConnections.length > 0 ? (
        <section className="mt-8">
          <h2 className="text-[18px] font-medium text-text">{t('scenarios.connect.title')}</h2>
          <ul className="mt-3 flex flex-col gap-2">
            {elsewhere.map((item) => (
              <li key={item} className={`${cardClass} flex flex-wrap items-center gap-3`}>
                <span className="min-w-0 flex-1 text-[15px] text-text">
                  {t(`scenarios.connect.${item}`)}
                </span>
                <Link
                  to={connectHref(item, scenario.agentId)}
                  aria-label={`${t('scenarios.connect.open')}: ${t(`scenarios.connect.${item}`)}`}
                  className={buttonClasses({ variant: 'outline', size: 'sm' })}
                >
                  {t('scenarios.connect.open')}
                </Link>
              </li>
            ))}
            {unsupportedConnections.map((item) => (
              <li key={item} className={`${cardClass} text-[15px] text-muted`}>
                {t(`scenarios.connect.${item}`)} — {t('scenarios.connect.soon')}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {current.connections.includes('site_form') ? (
        <SiteFormCard agentId={scenario.agentId} asks={asks} onChange={load} />
      ) : null}

      {current.connections.includes('crm') && !unsupportedConnections.includes('crm') ? (
        <CrmCard agentId={scenario.agentId} onChange={load} />
      ) : null}

      {unsupportedSteps.length === 0 ? (
        <TrialForm
          key={current.number}
          current={current}
          agentId={scenario.agentId}
          busy={busy}
          onRun={(example) =>
            void run('trial', async () => {
              setTrial(null);
              setTrial(await scenariosApi.trial(id, { number: current.number, example }));
              await load();
            })
          }
        />
      ) : null}
      {trial ? (
        <section aria-live="polite" className="mt-4 flex flex-col gap-3">
          <p className="text-[15px] leading-6 text-text">
            {t(
              trial.passed
                ? 'scenarios.trial.passed'
                : trial.status !== 'done' && trial.status !== 'failed'
                  ? 'scenarios.trial.running'
                  : trial.errorCode === 'model_unavailable'
                    ? 'scenarios.trial.noModel'
                    : trial.actions.length === 0
                      ? 'scenarios.trial.empty'
                      : 'scenarios.trial.failed',
            )}
          </p>
          {trial.actions.map((action) => (
            <ActionCard key={action.id} initial={action} />
          ))}
        </section>
      ) : null}

      <div className="mt-8 flex flex-wrap items-center gap-3">
        {!works || newVersion ? (
          <Button
            loading={busy === 'enable'}
            disabled={busy !== null || !ready}
            onClick={() => void enable()}
          >
            {t(works ? 'scenarios.enableNew' : 'scenarios.enable')}
          </Button>
        ) : null}
        {works ? (
          <Button
            variant="outline"
            loading={busy === 'pause'}
            disabled={busy !== null}
            onClick={() => void pause()}
          >
            {t('scenarios.pause')}
          </Button>
        ) : null}
        {!current.trialPassed && !unsupported ? (
          <span className="text-[14px] text-muted">{t('scenarios.trial.needed')}</span>
        ) : null}
      </div>
      {works && newVersion ? (
        <p className="mt-3 text-[14px] leading-6 text-muted">{t('scenarios.oldWorks')}</p>
      ) : null}

      <RecentActions title="scenarios.journal.did" scenario={id} />

      <EditInWords
        id={id}
        version={scenario.version}
        agentId={scenario.agentId}
        current={current}
        busy={busy}
        run={run}
        onSaved={(next) => {
          setDetail(next);
          setTrial(null);
          setNotice('scenarios.edit.saved');
        }}
      />

      <div className="mt-10 border-t border-stroke pt-6">
        {deleting ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="w-full text-[15px] text-text">{t('scenarios.delete.confirm')}</p>
            <Button
              variant="danger"
              size="sm"
              loading={busy === 'delete'}
              disabled={busy !== null}
              onClick={() => void remove()}
            >
              {t('scenarios.delete.yes')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setDeleting(false)}>
              {t('scenarios.delete.no')}
            </Button>
          </div>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => setDeleting(true)}>
            {t('scenarios.delete')}
          </Button>
        )}
      </div>
    </Page>
  );
}

/** Последняя заявка с формы этого агента: лучший пример для пробы. */
async function lastRequest(agentId: string): Promise<Record<string, string> | null> {
  const { forms } = await scenariosApi.forms();
  for (const form of forms.filter((item) => item.agentId === agentId)) {
    const { sample } = await scenariosApi.formSample(form.id);
    if (sample) return sample.event;
  }
  return null;
}

function TrialForm({
  current,
  agentId,
  busy,
  onRun,
}: {
  current: Current;
  agentId: string;
  busy: string | null;
  onRun: (example: Record<string, string>) => void;
}) {
  const { t } = useTranslation();
  const [example, setExample] = useState<Record<string, string>>({});
  const [noLast, setNoLast] = useState(false);
  const takeLast = async () => {
    const sample = await lastRequest(agentId).catch(() => null);
    setNoLast(sample === null);
    if (sample) setExample(sample);
  };
  const filled = Object.fromEntries(
    Object.entries(example).filter(([, value]) => value.trim() !== ''),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onRun(filled);
  };
  return (
    <section className="mt-8">
      <h2 className="text-[18px] font-medium text-text">{t('scenarios.trial.title')}</h2>
      <p className="mt-1 text-[14px] leading-6 text-muted">{t('scenarios.trial.lead')}</p>
      {current.connections.includes('site_form') ? (
        <div className="mt-3">
          <Button variant="ghost" size="sm" onClick={() => void takeLast()}>
            {t('scenarios.trial.last')}
          </Button>
          {noLast ? (
            <p role="status" className="mt-1 text-[14px] leading-6 text-muted">
              {t('scenarios.trial.noLast')}
            </p>
          ) : null}
        </div>
      ) : null}
      <form onSubmit={submit} className="mt-4 flex flex-col gap-3">
        {current.eventFields.map(({ key, label }) => (
          <Field key={key} id={`trial-${key}`} label={label}>
            {(props) => (
              <Input
                {...props}
                value={example[key] ?? ''}
                maxLength={2_000}
                autoComplete="off"
                onChange={(event) =>
                  setExample((before) => ({ ...before, [key]: event.target.value }))
                }
              />
            )}
          </Field>
        ))}
        <Button
          type="submit"
          variant="outline"
          className="self-start"
          loading={busy === 'trial'}
          disabled={busy !== null || Object.keys(filled).length === 0}
        >
          {t('scenarios.trial.run')}
        </Button>
      </form>
    </section>
  );
}

/** «Изменить словами»: сначала показываем, что получится, потом сохраняем новой версией. */
function EditInWords({
  id,
  version,
  agentId,
  current,
  busy,
  run,
  onSaved,
}: {
  id: string;
  version: number;
  agentId: string;
  current: Current;
  busy: string | null;
  run: (name: string, action: () => Promise<void>) => Promise<void>;
  onSaved: (detail: ScenarioDetail) => void;
}) {
  const { t, language } = useTranslation();
  const [words, setWords] = useState('');
  const [built, setBuilt] = useState<{ draft: ScenarioDraft; request: string } | null>(null);
  const change = (request: string) =>
    run('change', async () => {
      const draft = await scenariosApi.draft({ request, language, agentId, current: current.spec });
      setBuilt({ draft, request });
    });
  const save = () =>
    run('save', async () => {
      const { draft, request } = built!;
      const next = await scenariosApi.change(
        id,
        { version, spec: draft.scenario!.spec, request },
        language,
      );
      setBuilt(null);
      setWords('');
      onSaved(next);
    });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void change(words.trim());
  };
  return (
    <section className="mt-10">
      <h2 className="text-[18px] font-medium text-text">{t('scenarios.edit.title')}</h2>
      <form onSubmit={submit} className="mt-3 flex flex-col gap-3">
        <textarea
          aria-label={t('scenarios.edit.title')}
          value={words}
          maxLength={REQUEST_MAX}
          rows={2}
          placeholder={t('scenarios.edit.placeholder')}
          onChange={(event) => setWords(event.target.value)}
          className={textareaClass}
        />
        <Button
          type="submit"
          variant="outline"
          className="self-start"
          loading={busy === 'change'}
          disabled={busy !== null || words.trim().length < 3}
        >
          {t('scenarios.edit.run')}
        </Button>
      </form>
      {built ? (
        <div aria-live="polite" className={`${cardClass} mt-4`}>
          <p className="mb-3 text-[14px] text-muted">{t('scenarios.edit.preview')}</p>
          <DraftView
            draft={built.draft}
            busy={busy !== null}
            onAnswer={(answer) =>
              void change(`${built.request.slice(0, REQUEST_MAX - answer.length - 1)}\n${answer}`)
            }
          />
          <div className="mt-4 flex flex-wrap gap-3">
            {built.draft.scenario ? (
              <Button
                loading={busy === 'save'}
                disabled={busy !== null}
                onClick={() => void save()}
              >
                {t('scenarios.edit.save')}
              </Button>
            ) : null}
            <Button variant="outline" disabled={busy !== null} onClick={() => setBuilt(null)}>
              {t('scenarios.edit.cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

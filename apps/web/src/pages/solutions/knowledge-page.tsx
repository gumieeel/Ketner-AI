import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { fetchSolution, isAssistantDetails, type SolutionDetails } from '@/features/builder/api';
import {
  FACT_MAX,
  factsApi,
  isClosed,
  type AgentFact,
  type FactKind,
} from '@/features/knowledge/api';
import { useTranslation } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { cardClass, textareaClass } from '@/pages/scenarios/styles';
import { BuilderGate, Page } from './shared';

/** «Что знает агент» (docs/CORE_V3.md, раздел 4): каждая строка — обычная фраза, её можно поправить. */
export function KnowledgePage() {
  const { solutionId = '' } = useParams();
  return (
    <BuilderGate>
      <Knowledge key={solutionId} id={solutionId} />
    </BuilderGate>
  );
}

function Knowledge({ id }: { id: string }) {
  const { t } = useTranslation();
  const [facts, setFacts] = useState<AgentFact[] | null>(null);
  const [agent, setAgent] = useState<SolutionDetails | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => setFacts((await factsApi(id).list()).facts), [id]);
  useEffect(() => {
    load().catch(setError);
    // Настройки — дополнение: не загрузились, факты всё равно видны.
    fetchSolution(id).then(
      (details) => isAssistantDetails(details) && setAgent(details),
      () => undefined,
    );
  }, [id, load]);

  const back = { to: `/solutions/${encodeURIComponent(id)}`, label: t('knowledge.back') };
  if (isClosed(error)) {
    return (
      <Page title={t('knowledge.title')} back={back}>
        <p className="t-lead mt-4">{t('knowledge.closed')}</p>
      </Page>
    );
  }
  const of = (status: AgentFact['status'], kind?: FactKind) =>
    (facts ?? []).filter((item) => item.status === status && (!kind || item.kind === kind));
  const row = (fact: AgentFact) => (
    <FactRow
      key={`${fact.id}:${fact.updatedAt}`}
      agentId={id}
      fact={fact}
      replaced={facts?.find((item) => item.id === fact.replaces)?.text}
      onChange={load}
    />
  );
  return (
    <Page title={t('knowledge.title')} back={back}>
      <p className="t-lead mt-4">{t('knowledge.lead')}</p>
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect={`/solutions/${id}/knowledge`} />
        </div>
      ) : null}
      {facts === null && !error ? (
        <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      ) : null}
      {facts ? (
        <>
          <FactList title={t('knowledge.proposed')} hint={t('knowledge.proposed.hint')}>
            {of('proposed').map(row)}
          </FactList>
          <AddFact agentId={id} onAdded={load} />
          <FactList title={t('knowledge.facts')}>{of('active', 'fact').map(row)}</FactList>
          <FactList title={t('knowledge.rules')}>{of('active', 'rule').map(row)}</FactList>
        </>
      ) : null}
      {agent ? <FromSettings agent={agent} to={back.to} /> : null}
    </Page>
  );
}

function FactList({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode[];
}) {
  if (children.length === 0) return null;
  return (
    <section aria-label={title} className="mt-8">
      <h2 className="text-[18px] font-medium text-text">{title}</h2>
      {hint ? <p className="mt-1 text-[14px] leading-6 text-muted">{hint}</p> : null}
      <ul className="mt-3 flex flex-col gap-3">{children}</ul>
    </section>
  );
}

function AddFact({ agentId, onAdded }: { agentId: string; onAdded: () => Promise<void> }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<FactKind>('fact');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await factsApi(agentId).add(kind, text);
      setText('');
      await onAdded();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(event) => void submit(event)} className={`${cardClass} mt-8`}>
      <label className="text-[16px] font-medium text-text" htmlFor="new-fact">
        {t('knowledge.add')}
      </label>
      <textarea
        id="new-fact"
        rows={2}
        maxLength={FACT_MAX}
        value={text}
        placeholder={t(`knowledge.add.${kind}`)}
        onChange={(event) => setText(event.target.value)}
        className={`${textareaClass} mt-2`}
      />
      <fieldset className="mt-2 flex flex-wrap gap-x-5">
        <legend className="sr-only">{t('knowledge.kind')}</legend>
        {(['fact', 'rule'] as const).map((value) => (
          <label key={value} className="flex min-h-11 items-center gap-2 text-[15px] text-text">
            <input
              type="radio"
              name="kind"
              className="size-4 accent-accent"
              checked={kind === value}
              onChange={() => setKind(value)}
            />
            {t(`knowledge.kind.${value}`)}
          </label>
        ))}
      </fieldset>
      {error ? (
        <div className="mt-2">
          <ErrorNotice error={error} redirect={`/solutions/${agentId}/knowledge`} />
        </div>
      ) : null}
      <Button
        type="submit"
        size="sm"
        className="mt-3"
        loading={busy}
        disabled={busy || !text.trim()}
      >
        {t('knowledge.add.submit')}
      </Button>
    </form>
  );
}

function FactRow({
  agentId,
  fact,
  replaced,
  onChange,
}: {
  agentId: string;
  fact: AgentFact;
  /** Что агент говорит сейчас, если предложение это заменит. */
  replaced?: string | undefined;
  onChange: () => Promise<void>;
}) {
  const { t, language } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const api = factsApi(agentId);
  const proposed = fact.status === 'proposed';
  const run = async (request: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await request();
      setDraft(null);
      await onChange();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    const text = draft ?? undefined;
    if (proposed) return api.remember(fact.id, text);
    return api.edit(fact.id, text ?? fact.text);
  };
  return (
    <li className={cardClass}>
      {draft === null ? (
        <p className="text-[16px] leading-6 break-words text-text">{fact.text}</p>
      ) : (
        <textarea
          aria-label={t('knowledge.edit')}
          rows={2}
          maxLength={FACT_MAX}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className={textareaClass}
        />
      )}
      {replaced ? (
        <p className="mt-1 text-[14px] leading-6 break-words text-muted">
          {t('knowledge.now', { text: replaced })}
        </p>
      ) : null}
      {fact.settings ? (
        <p className="mt-1 text-[14px] leading-6 text-muted">
          {t(`knowledge.settings.${fact.settings}`)}{' '}
          <Link
            to={`/solutions/${encodeURIComponent(agentId)}#bookings`}
            className="text-text underline underline-offset-4"
          >
            {t('knowledge.settings.booking')}
          </Link>
        </p>
      ) : null}
      <p className="mt-1 text-[13px] text-muted">
        {t(`knowledge.source.${fact.source}`)} · {formatDateTime(fact.updatedAt, language)}
      </p>
      {error ? (
        <div className="mt-2">
          <ErrorNotice error={error} redirect={`/solutions/${agentId}/knowledge`} />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {(proposed && !fact.settings) || draft !== null ? (
          <Button
            size="sm"
            loading={busy}
            disabled={busy || draft?.trim() === ''}
            onClick={() => void run(save)}
          >
            {t(proposed ? 'knowledge.remember' : 'knowledge.save')}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => setDraft(draft === null ? fact.text : null)}
        >
          {t(draft === null ? 'knowledge.edit' : 'knowledge.cancel')}
        </Button>
        {draft === null ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(() => (proposed ? api.dismiss(fact.id) : api.remove(fact.id)))}
          >
            {t(proposed ? 'knowledge.dismiss' : 'knowledge.remove')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** Прежние «Знания» и исправленные ответы: переносить их сами не будем, правятся в настройках. */
function FromSettings({ agent: { config, solution }, to }: { agent: SolutionDetails; to: string }) {
  const { t } = useTranslation();
  const corrections = solution.bot?.corrections ?? [];
  return (
    <section aria-label={t('knowledge.settings')} className="mt-10">
      <h2 className="text-[18px] font-medium text-text">{t('knowledge.settings')}</h2>
      <p className="mt-1 text-[14px] leading-6 text-muted">
        {t('knowledge.settings.hint')}{' '}
        <Link to={to} className="text-text underline underline-offset-4">
          {t('knowledge.settings.open')}
        </Link>
      </p>
      {config.knowledge ? (
        <p className={`${cardClass} mt-3 text-[15px] leading-6 break-words whitespace-pre-wrap`}>
          {config.knowledge}
        </p>
      ) : null}
      {corrections.map(({ question, answer }) => (
        <div key={question} className={`${cardClass} mt-3 text-[15px] leading-6 break-words`}>
          <p className="text-muted">{question}</p>
          <p className="text-text">{answer}</p>
        </div>
      ))}
    </section>
  );
}

/** Вход со страницы агента; не открыто аккаунту — ничего. */
export function KnowledgeLink({ id }: { id: string }) {
  const { t } = useTranslation();
  const [waiting, setWaiting] = useState<number | null>(null);
  useEffect(() => {
    factsApi(id)
      .list()
      .then(
        ({ facts }) => setWaiting(facts.filter((item) => item.status === 'proposed').length),
        () => undefined,
      );
  }, [id]);
  if (waiting === null) return null;
  return (
    <Link
      to={`/solutions/${encodeURIComponent(id)}/knowledge`}
      className="mt-6 block rounded-2xl border border-stroke bg-surface px-4 py-3 hover:border-stroke-strong hover:bg-surface-2 sm:px-5"
    >
      <span className="text-[16px] font-medium text-text">{t('knowledge.title')}</span>
      <span className="mt-1 block text-[14px] leading-6 text-muted">
        {waiting > 0 ? t('knowledge.link.waiting', { count: waiting }) : t('knowledge.link')}
      </span>
    </Link>
  );
}

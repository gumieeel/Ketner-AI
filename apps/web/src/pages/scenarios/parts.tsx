import { useState } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  scenariosApi,
  type ActionStatus,
  type ScenarioAction,
  type ScenarioDraft,
  type ScenarioStatus,
  type ScenarioView,
} from '@/features/scenarios/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';
import { safeHref } from '@/lib/safe-url';
import { cardClass } from './styles';
import { ErrorNotice } from '@/pages/analysis/error-notice';

/** Общие части экранов сценариев. Всё, что пришло от клиентов и модели, — только текстом. */

const SCENARIO_TONE: Record<ScenarioStatus, BadgeTone> = {
  draft: 'neutral',
  active: 'success',
  paused: 'warning',
};

export function ScenarioBadge({ status }: { status: ScenarioStatus }) {
  const { t } = useTranslation();
  return <Badge tone={SCENARIO_TONE[status]}>{t(`scenarios.status.${status}`)}</Badge>;
}

export function ScenarioSteps({
  view,
  unsupported = [],
}: {
  view: Pick<ScenarioView, 'described'>;
  /** Шаги, которые Ketner пока не умеет. */
  unsupported?: readonly string[];
}) {
  const { t } = useTranslation();
  const { event, steps } = view.described;
  return (
    <div className="text-[15px] leading-6 text-text">
      <p>
        <span className="text-muted">{t('scenarios.steps.when')}: </span>
        {event}
      </p>
      <ol className="mt-2 flex list-decimal flex-col gap-2 pl-5 marker:text-muted">
        {steps.map((step) => (
          <li key={step.key} className="break-words">
            {step.text}
            {unsupported.includes(step.key) ? (
              <Badge tone="warning" className="ml-2">
                {t('scenarios.steps.unsupported')}
              </Badge>
            ) : step.asksOwner ? (
              <Badge className="ml-2">{t('scenarios.steps.asks')}</Badge>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Собранное по описанию: шаги, чего не умеем и вопрос с вариантами ответа. */
export function DraftView({
  draft,
  busy,
  onAnswer,
}: {
  draft: ScenarioDraft;
  busy: boolean;
  onAnswer: (answer: string) => void;
}) {
  const { t } = useTranslation();
  const { scenario, cannot, question } = draft;
  return (
    <div className="flex flex-col gap-4">
      {scenario ? (
        <div>
          <p className="mb-2 text-[17px] font-medium break-words text-text">
            {scenario.described.name}
          </p>
          <ScenarioSteps view={scenario} />
        </div>
      ) : (
        <p className="text-[15px] text-text">{t('scenarios.new.notBuilt')}</p>
      )}
      {cannot.length > 0 ? (
        <div className="text-[15px] leading-6 text-muted">
          <p className="font-medium text-text">{t('scenarios.new.cannot')}</p>
          <ul className="list-disc pl-5">
            {cannot.map(({ asked, instead }) => (
              <li key={asked} className="break-words">
                {instead
                  ? t('scenarios.new.cannotInstead', { asked, instead })
                  : t('scenarios.new.cannotItem', { asked })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {question ? (
        <div>
          <p className="text-[15px] text-text">{question.text}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {question.options.map((option) => (
              <Button
                key={option}
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onAnswer(`${question.text} — ${option}`)}
              >
                {option}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const ACTION_TONE: Record<ActionStatus, BadgeTone> = {
  waiting_owner: 'warning',
  scheduled: 'info',
  running: 'info',
  done: 'success',
  failed: 'danger',
  unknown: 'warning',
  declined: 'neutral',
  expired: 'neutral',
  undone: 'neutral',
};

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Что сделано, строками «название: значение». */
// eslint-disable-next-line react-refresh/only-export-components
export function actionLines(
  { action, details }: ScenarioAction,
  t: (key: TranslationKey) => string,
): string[] {
  switch (action) {
    case 'sheet.append_row': {
      const cells = list(details.cells);
      return list(details.columns).map((column, at) => `${String(column)}: ${cells[at] ?? ''}`);
    }
    case 'owner.notify':
      return list(details.lines).map((line) => {
        const { label, value } = line as { label?: unknown; value?: unknown };
        return `${String(label ?? '')}: ${value == null ? '—' : String(value)}`;
      });
    case 'record.create_external': {
      const { title, amount, name, contact, note } = details;
      const lines: Array<[TranslationKey, unknown]> = [
        ['scenarios.action.deal.title', title],
        ['scenarios.action.deal.amount', amount],
        ['scenarios.action.deal.name', name],
        ['scenarios.action.deal.contact', contact],
        ['scenarios.action.deal.note', note],
      ];
      return lines.flatMap(([key, value]) =>
        value == null ? [] : [`${t(key)}: ${String(value)}`],
      );
    }
    case 'message.send':
      return [details.to, details.text].filter((line) => typeof line === 'string');
    case 'reply.draft':
      return typeof details.text === 'string' ? [details.text] : [];
    default:
      return [];
  }
}

// eslint-disable-next-line react-refresh/only-export-components
export const ACTION_NAME: Record<string, TranslationKey> = {
  'sheet.append_row': 'scenarios.action.sheet',
  'owner.notify': 'scenarios.action.notice',
  'record.create_external': 'scenarios.action.deal',
  'reply.draft': 'scenarios.action.reply',
  'message.send': 'scenarios.action.message',
};

function reasonKey({ status, errorCode, action, details }: ScenarioAction): TranslationKey | null {
  if (details.noteMissing === true) return 'scenarios.action.why.noteMissing';
  if (status === 'unknown') return 'scenarios.action.why.check';
  if (status !== 'failed') return null;
  if (action === 'message.send') {
    if (errorCode === 'outdated') return 'scenarios.action.why.outdated';
    if (errorCode === 'stopped') return 'scenarios.action.why.stopped';
    if (errorCode === 'written_recently') return 'scenarios.action.why.recent';
    return 'scenarios.action.why.message';
  }
  if (errorCode === 'no_channel') return 'scenarios.action.why.no_channel';
  if (action === 'record.create_external') {
    if (errorCode === 'payment_required') return 'scenarios.action.why.crmUnpaid';
    if (details.crm === 'bitrix24') {
      if (errorCode === 'rejected') return 'scenarios.action.why.crmRejected';
      if (errorCode === 'forbidden') return 'scenarios.action.why.crmForbidden';
      if (errorCode === 'no_plan') return 'scenarios.crm.problem.plan';
    }
    return 'scenarios.action.why.crm';
  }
  return action === 'sheet.append_row' ? 'scenarios.action.why.sheet' : null;
}

/** Одно действие ИИ: что сделано, чем кончилось, решение и отмена. */
export function ActionCard({
  initial,
  scenarioName,
  openUrl,
}: {
  initial: ScenarioAction;
  scenarioName?: string | undefined;
  /** Mini App: ссылка открывается во внешнем браузере. */
  openUrl?: ((url: string) => void) | undefined;
}) {
  const { t, language } = useTranslation();
  const [action, setAction] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const run = async (name: string, request: () => Promise<{ action: ScenarioAction }>) => {
    setBusy(name);
    setError(null);
    try {
      setAction((await request()).action);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  };
  const why = reasonKey(action);
  const deal = action.action === 'record.create_external';
  const crm = action.details.crm === 'bitrix24' ? 'Bitrix24' : 'amoCRM';
  const url = safeHref(action.targetUrl);
  return (
    <article className={`${cardClass} flex flex-col gap-2`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-medium text-text">
          {t(ACTION_NAME[action.action] ?? 'scenarios.action.other', { crm })}
        </span>
        <Badge tone={ACTION_TONE[action.status]}>
          {t(`scenarios.action.status.${action.status}`)}
        </Badge>
        {action.trial ? <Badge>{t('scenarios.action.trial')}</Badge> : null}
        <span className="ml-auto text-[14px] text-muted">
          {formatDateTime(action.createdAt, language)}
        </span>
      </div>
      {scenarioName ? <p className="text-[14px] break-words text-muted">{scenarioName}</p> : null}
      {actionLines(action, t).map((line, at) => (
        <p key={at} className="text-[15px] leading-6 break-words whitespace-pre-wrap text-text">
          {line}
        </p>
      ))}
      {why ? <p className="text-[15px] leading-6 text-muted">{t(why, { crm })}</p> : null}
      {action.status === 'waiting_owner' && action.decisionUntil ? (
        <p className="text-[14px] text-muted">
          {t('scenarios.action.until', { date: formatDateTime(action.decisionUntil, language) })}
        </p>
      ) : null}
      {error ? <ErrorNotice error={error} redirect="/scenarios" /> : null}
      <div className="flex flex-wrap items-center gap-3 empty:hidden">
        {action.status === 'waiting_owner' ? (
          <>
            <Button
              size="sm"
              loading={busy === 'approve'}
              disabled={busy !== null}
              onClick={() => void run('approve', () => scenariosApi.decide(action.id, true))}
            >
              {t('scenarios.action.approve')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              loading={busy === 'decline'}
              disabled={busy !== null}
              onClick={() => void run('decline', () => scenariosApi.decide(action.id, false))}
            >
              {t('scenarios.action.decline')}
            </Button>
          </>
        ) : null}
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[14px] text-text underline underline-offset-4"
            onClick={(event) => {
              if (!openUrl) return;
              event.preventDefault();
              openUrl(url);
            }}
          >
            {t(deal ? 'scenarios.action.openDeal' : 'scenarios.action.open')}
          </a>
        ) : null}
        {action.undo ? (
          <Button
            size="sm"
            variant="ghost"
            loading={busy === 'undo'}
            disabled={busy !== null}
            onClick={() => void run('undo', () => scenariosApi.undo(action.id))}
          >
            {t(deal ? 'scenarios.action.closeDeal' : 'scenarios.action.undo')}
          </Button>
        ) : null}
      </div>
    </article>
  );
}

import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DRAFT_MINUTES,
  editDraft,
  fetchDrafts,
  sendDraft,
  type BotDraftsOverview,
  type BotMessageView,
  type BotReplyDraftView,
  type BotSettings,
} from '@/features/builder/api';
import { correctionCaseInput, correctionCriteria } from '@/features/builder/correction-case';
import { useTranslation } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';

/** Исправленный ответ — тот же предел, что у ответа «Ответить самому». */
const EDIT_MAX = 1000;
const textareaClass =
  'w-full resize-y rounded-xl border border-stroke bg-canvas px-4 py-2.5 text-[15px] leading-6 text-text focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40';

/**
 * Ждущий черновик в открытом разговоре «Диалогов» (docs/DRAFT_MODE.md, раздел 6): «Отправить» —
 * как есть, «Исправить» — ваш текст; флажок «Проверки агента» — как у 👎 (#174), включён.
 */
export function DraftCard({
  solutionId,
  draft,
  question,
  canAddCase,
  onAddCase,
  onDecided,
}: {
  solutionId: string;
  draft: BotReplyDraftView;
  /** Вопрос клиента, на который отвечает черновик. */
  question: string;
  canAddCase: boolean;
  onAddCase: (input: string, criteria: string[]) => Promise<void>;
  /** Ответ ушёл клиенту — новое сообщение разговора; `null` — черновик больше не ждёт. */
  onDecided: (message: BotMessageView | null) => void;
}) {
  const { t, language } = useTranslation();
  const editId = useId();
  const caseId = useId();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft.content.slice(0, EDIT_MAX));
  const [addCase, setAddCase] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [caseError, setCaseError] = useState<unknown>(null);

  const decide = async (kind: 'send' | 'edit') => {
    setBusy(true);
    setError(null);
    try {
      const content = text.trim();
      const result =
        kind === 'send'
          ? await sendDraft(solutionId, draft.id)
          : await editDraft(solutionId, draft.id, content);
      // Исправление — в «Проверку агента» тем же путём, что и 👎; сбой показывается отдельно.
      if (kind === 'edit' && addCase && canAddCase) {
        try {
          await onAddCase(correctionCaseInput(question), correctionCriteria(content, language));
        } catch (caught) {
          setCaseError(caught);
        }
      }
      onDecided(result.message);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="group"
      aria-label={t('builder.bot.draft.cardLabel')}
      className="mt-4 flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning-soft px-4 py-3"
    >
      <p className="text-[13px] text-muted">
        {t('builder.bot.draft.cardLabel')} ·{' '}
        {t('builder.bot.draft.until', { time: formatDateTime(draft.decideUntil, language) })}
      </p>
      {editing ? (
        <>
          <label htmlFor={editId} className="text-[13px] text-muted">
            {t('builder.bot.draft.editLabel')}
          </label>
          <textarea
            id={editId}
            rows={4}
            maxLength={EDIT_MAX}
            value={text}
            onChange={(event) => setText(event.target.value)}
            className={textareaClass}
          />
          {canAddCase ? (
            <div className="flex items-start gap-2">
              <input
                id={caseId}
                type="checkbox"
                checked={addCase}
                onChange={(event) => setAddCase(event.target.checked)}
                className="mt-1 size-4 accent-accent"
              />
              <label htmlFor={caseId} className="text-[13px] leading-5 text-muted">
                {t('builder.bot.draft.addCase')}
              </label>
            </div>
          ) : null}
        </>
      ) : (
        <p className="text-[15px] leading-6 whitespace-pre-wrap text-text">{draft.content}</p>
      )}
      {error ? <ErrorNotice error={error} redirect={`/solutions/${solutionId}`} /> : null}
      {caseError ? <ErrorNotice error={caseError} redirect={`/solutions/${solutionId}`} /> : null}
      <div className="flex flex-wrap gap-2">
        {editing ? (
          <>
            <Button
              size="sm"
              loading={busy}
              disabled={busy || !text.trim()}
              onClick={() => void decide('edit')}
            >
              {t('builder.bot.draft.sendEdited')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
              {t('builder.bot.draft.cancel')}
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" loading={busy} disabled={busy} onClick={() => void decide('send')}>
              {t('builder.bot.draft.send')}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(true)}>
              {t('builder.bot.draft.edit')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Настройка «Черновика» и счётчики «пора выключать» (docs/DRAFT_MODE.md, раздел 6). Хранится в
 * настройках агента (`draftMode`), сохраняется общим PUT настроек.
 */
export function DraftModeSection({
  solutionId,
  settings,
  onSave,
}: {
  solutionId: string;
  settings: BotSettings;
  onSave: (patch: Partial<BotSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const toggleId = useId();
  const minutesId = useId();
  const saved = settings.draftMode;
  const [enabled, setEnabled] = useState(saved?.enabled === true);
  const [minutes, setMinutes] = useState(String(saved?.minutes ?? DRAFT_MINUTES.default));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [overview, setOverview] = useState<BotDraftsOverview | null>(null);

  useEffect(() => {
    fetchDrafts(solutionId).then(setOverview, () => undefined);
  }, [solutionId, saved?.enabled]);

  const value = Number(minutes);
  const valid = Number.isInteger(value) && value >= DRAFT_MINUTES.min && value <= DRAFT_MINUTES.max;
  const changed =
    enabled !== (saved?.enabled === true) ||
    (valid && value !== (saved?.minutes ?? DRAFT_MINUTES.default));

  const save = async () => {
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await onSave({ draftMode: { enabled, minutes: valid ? value : DRAFT_MINUTES.default } });
      setDone(true);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="group"
      aria-label={t('builder.bot.draft.title')}
      className="mt-6 flex flex-col gap-2 rounded-xl border border-stroke px-5 py-4"
    >
      <div className="flex items-start gap-2">
        <input
          id={toggleId}
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            setEnabled(event.target.checked);
            setDone(false);
          }}
          className="mt-1 size-4 accent-accent"
        />
        <label htmlFor={toggleId} className="text-[15px] leading-6 text-text">
          {t('builder.bot.draft.toggle')}
        </label>
      </div>
      <p className="text-[13px] leading-5 text-muted">{t('builder.bot.draft.hint')}</p>
      {enabled ? (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={minutesId} className="text-[14px] text-text">
            {t('builder.bot.draft.minutes')}
          </label>
          <input
            id={minutesId}
            type="number"
            inputMode="numeric"
            min={DRAFT_MINUTES.min}
            max={DRAFT_MINUTES.max}
            value={minutes}
            onChange={(event) => {
              setMinutes(event.target.value);
              setDone(false);
            }}
            aria-invalid={!valid}
            className="w-24 rounded-lg border border-stroke bg-canvas px-3 py-1.5 text-[15px] text-text"
          />
          <span className="text-[13px] text-muted">{t('builder.bot.draft.minutesHint')}</span>
        </div>
      ) : null}
      {overview && overview.stats.total > 0 ? (
        <p className="text-[14px] text-text">
          {t('builder.bot.draft.stats', {
            total: overview.stats.total,
            sentAsIs: overview.stats.sentAsIs,
          })}
        </p>
      ) : null}
      {overview && overview.drafts.length > 0 ? (
        <p role="status" className="text-[14px] text-text">
          {t('builder.bot.draft.pending', { count: overview.drafts.length })}
        </p>
      ) : null}
      {error ? <ErrorNotice error={error} redirect={`/solutions/${solutionId}`} /> : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          loading={busy}
          disabled={busy || !changed || (enabled && !valid)}
          onClick={() => void save()}
        >
          {t('builder.bot.draft.save')}
        </Button>
        {done ? (
          <span role="status" className="text-[13px] text-muted">
            {t('builder.bot.draft.saved')}
          </span>
        ) : null}
      </div>
    </div>
  );
}

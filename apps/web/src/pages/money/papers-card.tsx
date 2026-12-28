import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { papersApi, type Paper, type PaperList } from '@/features/papers/api';
import { preparePaper, type PaperProblem } from '@/features/papers/prepare';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { dayName, money } from '@/pages/sales/format';
import { PaperWindow } from './paper-window';

/** Чеки и документы (docs/SKILLS_V4.md, 4.1): загрузить, сверить и записать расход. */
export function PapersCard({ onSpent }: { onSpent: () => void }) {
  const { t, language } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [list, setList] = useState<PaperList | null>(null);
  const [open, setOpen] = useState<Paper | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<PaperProblem | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => papersApi.list().then(setList, setError), []);
  useEffect(() => {
    void load();
  }, [load]);

  const upload = async (files: File[]) => {
    setBusy(true);
    setProblem(null);
    setError(null);
    try {
      const prepared = await preparePaper(files);
      if (!prepared.ok) {
        setProblem(prepared.problem);
        return;
      }
      const { paper } = await papersApi.upload(prepared.upload);
      setOpen(paper);
      await load();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="papers-title"
      className="mt-8 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <h2 id="papers-title" className="text-[17px] font-medium text-text">
        {t('papers.title')}
      </h2>
      <p className="mt-1 text-[14px] leading-6 text-muted">{t('papers.lead')}</p>
      <input
        ref={input}
        type="file"
        multiple
        accept="image/*,application/pdf"
        aria-label={t('papers.file')}
        className="hidden"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          // Тот же файл можно выбрать ещё раз.
          event.target.value = '';
          if (files.length > 0) void upload(files);
        }}
      />
      <Button
        className="mt-3"
        size="sm"
        variant="secondary"
        loading={busy}
        onClick={() => input.current?.click()}
      >
        {t(busy ? 'papers.reading' : 'papers.upload')}
      </Button>
      {problem ? (
        <p role="alert" className="mt-3 text-[14px] leading-6 text-danger">
          {t(`papers.problem.${problem}`)}
        </p>
      ) : null}
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect="/money" />
        </div>
      ) : null}
      {list && list.papers.length > 0 ? (
        <ul aria-label={t('papers.title')} className="mt-4 flex flex-col gap-2">
          {list.papers.map((paper) => (
            <li key={paper.id}>
              <button
                type="button"
                onClick={() => setOpen(paper)}
                className="flex w-full items-center justify-between gap-4 rounded-xl border border-stroke px-4 py-3 text-left hover:border-stroke-strong hover:bg-surface-2"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[15px] break-words text-text">
                    {[t(`papers.kind.${paper.kind}`), paper.counterparty]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  <span className="text-[13px] leading-5 text-muted">
                    {[
                      paper.docDate ? dayName(paper.docDate, language) : null,
                      paper.dueOn && !paper.recorded
                        ? t('papers.due', { day: dayName(paper.dueOn, language) })
                        : null,
                      paper.recorded
                        ? t('papers.recorded')
                        : paper.unsure.length > 0
                          ? t('papers.check')
                          : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <span className="shrink-0 text-[15px] font-medium text-text tabular-nums">
                  {paper.amount !== null && paper.currency
                    ? money(paper.amount, paper.currency, language)
                    : t('papers.noAmount')}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {open && list ? (
        <PaperWindow
          key={open.id}
          paper={open}
          currency={list.currency}
          today={list.today}
          onClose={() => setOpen(null)}
          onDone={(spent) => {
            setOpen(null);
            void load();
            if (spent) onSpent();
          }}
        />
      ) : null}
    </section>
  );
}

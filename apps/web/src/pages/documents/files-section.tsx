import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { formatFileSize } from '@/features/chat/attachment-utils';
import { filesApi, type BusinessFiles } from '@/features/documents/api';
import {
  MATERIAL_ACCEPT,
  MATERIAL_LIMITS,
  extractDocument,
  type ExtractFailure,
} from '@/features/study/extract';
import { EXTRACT_ERRORS } from '@/features/study/extract-errors';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { dayName } from '@/pages/sales/format';

/** Прайс, регламент, договор: по ним бот отвечает владельцу, по отмеченным — агенты клиентам
 * (docs/SKILLS_V4.md, 4.4). */
export function FilesSection() {
  const { t, language } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [list, setList] = useState<BusinessFiles | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<ExtractFailure | null>(null);
  const [note, setNote] = useState<'added' | 'duplicate' | 'partial' | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => filesApi.list().then(setList, setError), []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (what: string, work: () => Promise<void>) => {
    setBusy(what);
    setProblem(null);
    setNote(null);
    setError(null);
    try {
      await work();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  };
  const add = (picked: File) =>
    run('add', async () => {
      const result = await extractDocument(picked, {
        page: (n) => t('study.materials.section.page', { n }),
        slide: (n) => t('study.materials.section.slide', { n }),
        part: (n) => t('study.materials.section.part', { n }),
      }).catch(() => ({ ok: false, reason: 'unreadable' }) as const);
      if (!result.ok) {
        setProblem(result.reason);
        return;
      }
      const { duplicate } = await filesApi.add(result.document);
      setNote(duplicate ? 'duplicate' : result.emptySections > 0 ? 'partial' : 'added');
      await load();
    });

  return (
    <section aria-labelledby="files-title" className="mt-10">
      <h2 id="files-title" className="text-[17px] font-medium text-text">
        {t('documents.files')}
      </h2>
      <p className="mt-1 text-[14px] leading-6 text-muted">{t('documents.files.lead')}</p>
      {!list ? (
        error ? null : (
          <p className="mt-3 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )
      ) : list.files.length > 0 ? (
        <ul aria-labelledby="files-title" className="mt-4 flex flex-col gap-2">
          {list.files.map((file) => (
            <li
              key={file.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-stroke bg-surface px-4 py-3"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[15px] break-words text-text">{file.name}</span>
                <span className="text-[13px] leading-5 text-muted">
                  {t('documents.files.added', {
                    day: dayName(file.createdAt.slice(0, 10), language),
                  })}
                </span>
                <label className="mt-1 flex min-h-6 w-fit items-center gap-2 text-[14px] leading-6 text-text">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-[var(--accent)]"
                    checked={file.forCustomers}
                    disabled={busy !== null}
                    aria-label={`${t('documents.files.open')}: ${file.name}`}
                    onChange={(event) => {
                      const open = event.target.checked;
                      void run(`open:${file.id}`, async () => {
                        await filesApi.open(file.id, open);
                        await load();
                      });
                    }}
                  />
                  {t('documents.files.open')}
                </label>
              </span>
              <Button
                size="sm"
                variant="ghost"
                loading={busy === file.id}
                disabled={busy !== null}
                aria-label={`${t('money.remove')}: ${file.name}`}
                onClick={() =>
                  void run(file.id, async () => {
                    await filesApi.remove(file.id);
                    await load();
                  })
                }
              >
                {t('money.remove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <input
          ref={input}
          type="file"
          hidden
          accept={MATERIAL_ACCEPT}
          aria-label={t('documents.files.add')}
          onChange={(event) => {
            const picked = event.target.files?.[0];
            event.target.value = '';
            if (picked) void add(picked);
          }}
        />
        <Button
          size="sm"
          variant="secondary"
          loading={busy === 'add'}
          disabled={busy !== null || !list}
          onClick={() => input.current?.click()}
        >
          {t('documents.files.add')}
        </Button>
        <span role="status" className="text-[14px] leading-6 text-muted">
          {note ? t(`documents.files.note.${note}`) : ''}
        </span>
      </div>
      {problem ? (
        <p role="alert" className="mt-3 text-[14px] leading-6 text-danger">
          {t(EXTRACT_ERRORS[problem], {
            max: formatFileSize(MATERIAL_LIMITS.fileBytes),
            pages: MATERIAL_LIMITS.materialSections,
          })}
        </p>
      ) : null}
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect="/documents" />
        </div>
      ) : null}
    </section>
  );
}

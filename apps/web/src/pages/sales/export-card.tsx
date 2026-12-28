import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { exportsApi, type SheetExport } from '@/features/exports/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { GoogleSheetCard } from '@/pages/solutions/google-sheet-card';

const PROBLEMS: Record<string, TranslationKey> = {
  reconnect_required: 'export.problem.reconnect',
  invalid_grant: 'export.problem.reconnect',
  forbidden: 'export.problem.reconnect',
  disconnected: 'export.problem.reconnect',
  sheet_missing: 'export.problem.missing',
  not_found: 'export.problem.missing',
};

const PAGES = { ledger: '/money', deals: '/sales', stock: '/stock' } as const;

/** «Выгрузка» под «Продажами», «Деньгами» и «Остатками»: файл и листы в Google Таблице. */
export function ExportCard({ what, period = '' }: { what: keyof typeof PAGES; period?: string }) {
  const { t, language } = useTranslation();
  const file = () =>
    what === 'ledger' ? exportsApi.ledger(period, language) : exportsApi[what](language);
  const [sheet, setSheet] = useState<SheetExport | null>(null);
  const [busy, setBusy] = useState<'file' | 'sheet' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => {
    // Таблица — дополнение к файлу: её сбой страницу не портит.
    exportsApi.sheet().then(setSheet, () => undefined);
  }, []);
  useEffect(load, [load]);

  const run = (what: 'file' | 'sheet', request: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    request()
      .catch(setError)
      .finally(() => setBusy(null));
  };
  const change = (request: () => Promise<SheetExport>) =>
    run('sheet', () => request().then(setSheet));

  return (
    <section
      aria-label={t('export.title')}
      className="mt-10 flex flex-col gap-3 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <p className="text-[15px] font-medium text-text">{t('export.title')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          loading={busy === 'file'}
          onClick={() => run('file', file)}
        >
          {t('export.file')}
        </Button>
        <span className="text-[13px] leading-5 text-muted">{t(`export.file.${what}`)}</span>
      </div>
      {sheet?.available ? (
        <div className="flex flex-col gap-2 border-t border-stroke pt-3">
          <p className="text-[14px] text-text">{t(sheet.enabled ? 'export.on' : 'export.off')}</p>
          <p className="text-[13px] leading-5 text-muted">{t('export.about')}</p>
          {sheet.enabled && sheet.at ? (
            <p className="text-[13px] leading-5 text-muted">
              {t('export.at', {
                time: new Date(sheet.at).toLocaleString(language === 'en' ? 'en-US' : 'ru-RU', {
                  day: 'numeric',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                }),
              })}
            </p>
          ) : null}
          {sheet.enabled && sheet.error ? (
            <p role="status" className="text-[13px] leading-5 text-danger">
              {t(PROBLEMS[sheet.error] ?? 'export.problem.other')}
            </p>
          ) : null}
          {sheet.connected ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={busy === 'sheet'}
                onClick={() =>
                  change(() =>
                    sheet.enabled ? exportsApi.refreshSheet() : exportsApi.switchSheet(true),
                  )
                }
              >
                {t(sheet.enabled ? 'export.refresh' : 'export.enable')}
              </Button>
              {sheet.enabled ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => change(() => exportsApi.switchSheet(false))}
                >
                  {t('export.disable')}
                </Button>
              ) : null}
              {sheet.url ? (
                <a
                  href={sheet.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-11 items-center text-[14px] text-accent underline underline-offset-4"
                >
                  {t('export.open')}
                </a>
              ) : null}
            </div>
          ) : (
            <GoogleSheetCard onChange={load} onAvailable={() => undefined} />
          )}
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} redirect={PAGES[what]} /> : null}
    </section>
  );
}

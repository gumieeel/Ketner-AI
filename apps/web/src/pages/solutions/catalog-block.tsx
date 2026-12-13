import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  previewCatalog,
  refreshCatalog,
  removeCatalog,
  saveCatalog,
  type WorkerCatalogColumns,
  type WorkerView,
} from '@/features/builder/api';
import { googleSheetsApi, type GoogleSheetStatus } from '@/features/google/api';
import { pickSpreadsheet } from '@/features/google/picker';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import {
  CATALOG_LETTERS as LETTERS,
  CATALOG_ROLE_KEY as ROLE_KEY,
  CATALOG_ROLES as ROLES,
  guessColumns,
  type CatalogRole as Role,
} from './catalog-columns';

/**
 * «Цены и наличие» агента-работника (docs/AGENT_WORKER_V1.md, 3.2 и 5.4): владелец выбирает свою
 * Google Таблицу в Google Picker (Ketner получает доступ только к этому файлу), лист и колонки.
 * Агент только читает таблицу и называет цены и остатки из неё, с пометкой времени.
 */

const selectClass =
  'h-11 w-full rounded-xl border border-stroke bg-surface px-4 text-[16px] text-text focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:max-w-[20rem]';

interface Draft {
  fileId: string;
  title: string;
  sheets: Array<{ title: string; headers: string[] }>;
  sheet: string;
  columns: WorkerCatalogColumns;
}

export function CatalogBlock({
  id,
  view,
  onSaved,
}: {
  id: string;
  view: WorkerView;
  onSaved: (view: WorkerView) => void;
}) {
  const { t, language } = useTranslation();
  const headingId = useId();
  const sheetId = useId();
  const [sheets, setSheets] = useState<GoogleSheetStatus | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const catalog = view.settings.catalog ?? null;

  useEffect(() => {
    let alive = true;
    googleSheetsApi.status().then(
      (status) => alive && setSheets(status),
      () => alive && setSheets(null),
    );
    return () => {
      alive = false;
    };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  const pick = () =>
    run(async () => {
      const access = await googleSheetsApi.pickerToken();
      let fileId: string | null;
      try {
        fileId = await pickSpreadsheet({
          ...access,
          locale: language,
          title: t('builder.bot.booking.catalog.pickTitle'),
        });
      } catch {
        setNote(t('builder.bot.booking.catalog.pickFailed'));
        return;
      }
      if (!fileId) return;
      const preview = await previewCatalog(id, fileId);
      const first = preview.sheets[0];
      if (!first) {
        setNote(t('builder.bot.booking.catalog.noSheets'));
        return;
      }
      setDraft({
        fileId,
        title: preview.title,
        sheets: preview.sheets,
        sheet: first.title,
        columns: guessColumns(first.headers),
      });
    });

  const save = () =>
    run(async () => {
      if (!draft) return;
      const next = await saveCatalog(id, {
        fileId: draft.fileId,
        sheet: draft.sheet,
        columns: draft.columns,
      });
      setDraft(null);
      onSaved(next);
      setNote(t('builder.bot.booking.catalog.saved'));
    });

  const refresh = () =>
    run(async () => {
      const result = await refreshCatalog(id);
      setNote(t('builder.bot.booking.catalog.refreshed', { rows: String(result.rows) }));
    });

  const remove = () =>
    run(async () => {
      onSaved(await removeCatalog(id));
      setNote(t('builder.bot.booking.catalog.removed'));
    });

  const headers = draft?.sheets.find((sheet) => sheet.title === draft.sheet)?.headers ?? [];
  const columnLabel = (index: number, header?: string) =>
    header ? `${LETTERS[index]} — ${header}` : LETTERS[index]!;
  const setColumn = (role: Role, value: string) => {
    if (!draft) return;
    const columns = { ...draft.columns };
    if (value === '') delete columns[role as Exclude<Role, 'name'>];
    else columns[role] = Number(value);
    setDraft({ ...draft, columns });
  };
  const usedTwice = (() => {
    if (!draft) return false;
    const used = Object.values(draft.columns).filter((value) => value !== undefined);
    return new Set(used).size !== used.length;
  })();

  const connected = sheets?.connected === true && sheets.status === 'connected';
  const canPick = connected && sheets?.picker === true;

  return (
    <section className="mt-8 flex flex-col gap-4" aria-labelledby={headingId}>
      <h3 id={headingId} className="text-[16px] font-medium text-text">
        {t('builder.bot.booking.catalog.title')}
      </h3>
      <p className="text-[14px] leading-6 text-muted">{t('builder.bot.booking.catalog.lead')}</p>

      {catalog && !draft ? (
        <div className="flex flex-col gap-3 rounded-xl border border-stroke px-4 py-3">
          <p className="text-[14px] leading-6 text-text">
            {t('builder.bot.booking.catalog.current', {
              title: catalog.title || t('builder.bot.booking.catalog.untitled'),
              sheet: catalog.sheet,
            })}
          </p>
          <p className="text-[13px] leading-5 text-subtle">
            {ROLES.filter((role) => catalog.columns[role] !== undefined)
              .map((role) => `${t(ROLE_KEY[role])}: ${LETTERS[catalog.columns[role]!]}`)
              .join(' · ')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void refresh()}>
              {t('builder.bot.booking.catalog.refresh')}
            </Button>
            {canPick ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void pick()}>
                {t('builder.bot.booking.catalog.pickOther')}
              </Button>
            ) : null}
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void remove()}>
              {t('builder.bot.booking.catalog.remove')}
            </Button>
          </div>
        </div>
      ) : null}

      {!catalog && !draft ? (
        sheets === null ? null : !connected ? (
          <p className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.booking.catalog.connectFirst')}
          </p>
        ) : !canPick ? (
          <p className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.booking.catalog.pickerOff')}
          </p>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            className="self-start"
            disabled={busy}
            onClick={() => void pick()}
          >
            {t('builder.bot.booking.catalog.pick')}
          </Button>
        )
      ) : null}

      {draft ? (
        <div className="flex flex-col gap-4 rounded-xl border border-stroke px-4 py-4">
          <p className="text-[14px] leading-6 text-text">
            {t('builder.bot.booking.catalog.file', {
              title: draft.title || t('builder.bot.booking.catalog.untitled'),
            })}
          </p>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={sheetId} className="text-[14px] font-medium text-text">
              {t('builder.bot.booking.catalog.sheet')}
            </label>
            <select
              id={sheetId}
              value={draft.sheet}
              onChange={(event) => {
                const sheet = draft.sheets.find((item) => item.title === event.target.value);
                if (sheet)
                  setDraft({ ...draft, sheet: sheet.title, columns: guessColumns(sheet.headers) });
              }}
              className={selectClass}
            >
              {draft.sheets.map((sheet) => (
                <option key={sheet.title} value={sheet.title}>
                  {sheet.title}
                </option>
              ))}
            </select>
          </div>
          <p className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.booking.catalog.columnsHint')}
          </p>
          {ROLES.map((role) => (
            <ColumnSelect
              key={role}
              label={t(ROLE_KEY[role])}
              value={draft.columns[role]}
              required={role === 'name'}
              options={Array.from({ length: 10 }, (_, index) => ({
                value: index,
                label: columnLabel(index, headers[index]),
              }))}
              noneLabel={t('builder.bot.booking.catalog.column.none')}
              onChange={(value) => setColumn(role, value)}
            />
          ))}
          {usedTwice ? (
            <p role="alert" className="text-[13px] leading-5 text-danger">
              {t('builder.bot.booking.catalog.columnTwice')}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || usedTwice} onClick={() => void save()}>
              {t('builder.bot.booking.catalog.save')}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDraft(null)}>
              {t('builder.bot.booking.catalog.cancel')}
            </Button>
          </div>
        </div>
      ) : null}

      {error ? <ErrorNotice error={error} redirect={`/solutions/${id}`} /> : null}
      {note ? (
        <p className="text-[13px] leading-5 text-subtle" aria-live="polite">
          {note}
        </p>
      ) : null}
    </section>
  );
}

function ColumnSelect({
  label,
  value,
  required,
  options,
  noneLabel,
  onChange,
}: {
  label: string;
  value: number | undefined;
  required: boolean;
  options: Array<{ value: number; label: string }>;
  noneLabel: string;
  onChange: (value: string) => void;
}) {
  const fieldId = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={fieldId} className="text-[14px] font-medium text-text">
        {label}
      </label>
      <select
        id={fieldId}
        value={value === undefined ? '' : String(value)}
        onChange={(event) => onChange(event.target.value)}
        className={selectClass}
      >
        {required ? null : <option value="">{noneLabel}</option>}
        {options.map((option) => (
          <option key={option.value} value={String(option.value)}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

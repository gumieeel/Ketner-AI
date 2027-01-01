import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { customersApi, type ImportResult } from '@/features/customers/api';
import {
  COLUMN_ROLES,
  ImportFileError,
  ROWS_MAX,
  guessColumns,
  partsOf,
  readTable,
  toRows,
  type Cells,
  type ColumnRole,
  type FileProblem,
} from '@/features/customers/import-file';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';

const SAMPLE_ROWS = 4;
const NOTHING: ImportResult = { added: 0, updated: 0, same: 0, empty: 0, over: 0 };

/** Файл → какие колонки взять → готово. Файл читает браузер, на сервер уходят только выбранные колонки. */
export function ImportWindow({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [table, setTable] = useState<Cells | null>(null);
  const [header, setHeader] = useState(false);
  const [roles, setRoles] = useState<ColumnRole[]>([]);
  const [problem, setProblem] = useState<FileProblem | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [sent, setSent] = useState<number | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const take = async (file: File | undefined) => {
    if (!file) return;
    setProblem(null);
    setError(null);
    try {
      const cells = readTable(file.name, new Uint8Array(await file.arrayBuffer()));
      const guess = guessColumns(cells);
      setTable(cells);
      setHeader(guess.header);
      setRoles(guess.roles);
    } catch (caught) {
      setProblem(caught instanceof ImportFileError ? caught.problem : 'unreadable');
    }
  };

  const body = table?.slice(header ? 1 : 0) ?? [];
  const count = body.length;
  const known = roles.some((role) => role === 'name' || role === 'phone' || role === 'email');
  const run = async () => {
    if (!table) return;
    const rows = toRows(table, header, roles);
    const sum = { ...NOTHING };
    setSent(0);
    setError(null);
    try {
      let done = 0;
      for (const part of partsOf(rows)) {
        const next = await customersApi.import(part);
        for (const key of Object.keys(sum) as Array<keyof ImportResult>) sum[key] += next[key];
        done += part.length;
        setSent(done);
      }
      setResult(sum);
    } catch (caught) {
      // Повторить можно с начала: кого уже взяли, второй раз не добавятся.
      setError(caught);
    } finally {
      setSent(null);
    }
  };

  const columns = (table?.[0] ?? []).map((_, at) => ({
    title: header ? table![0]![at]! : '',
    sample: body.slice(0, SAMPLE_ROWS).map((row) => row[at]!),
  }));
  return (
    <Modal
      labelledBy="import-title"
      size={table && !result ? 'lg' : 'md'}
      onClose={result ? onDone : onClose}
    >
      <ModalHeader
        titleId="import-title"
        title={t('customers.import')}
        onClose={result ? onDone : onClose}
      />
      <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        {result ? (
          <>
            <dl className="ruled text-[16px] leading-6">
              {(['added', 'updated', 'same', 'empty', 'over'] as const)
                .filter((key) => key === 'added' || result[key] > 0)
                .map((key) => (
                  <div key={key} className="flex items-baseline justify-between gap-4 py-2">
                    <dt>{t(`customers.import.${key}`)}</dt>
                    <dd className="t-section tabular-nums">{result[key]}</dd>
                  </div>
                ))}
            </dl>
            <Button className="self-start" onClick={onDone}>
              {t('customers.import.done')}
            </Button>
          </>
        ) : table ? (
          <>
            <p className="text-[16px] leading-6">{t('customers.import.check', { count })}</p>
            <ul className="bars" aria-label={t('customers.import.columns')}>
              {columns.map(({ title, sample }, at) => (
                <li
                  key={at}
                  className="grid items-center gap-x-5 gap-y-1.5 px-3 py-2.5 sm:grid-cols-[12rem_minmax(0,1fr)]"
                >
                  <select
                    aria-label={title || t('customers.import.column', { number: at + 1 })}
                    value={roles[at]}
                    disabled={sent !== null}
                    onChange={(event) =>
                      setRoles(
                        roles.map((role, index) =>
                          index === at ? (event.target.value as ColumnRole) : role,
                        ),
                      )
                    }
                    className={cn(
                      'h-11 w-full rounded-md border border-stroke-strong bg-surface px-3 text-[16px]',
                      roles[at] === 'skip' ? 'text-muted' : 'font-medium text-text',
                    )}
                  >
                    {COLUMN_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {t(`customers.import.role.${role}`)}
                      </option>
                    ))}
                  </select>
                  <p
                    className={cn(
                      'min-w-0 truncate text-[15px] leading-6',
                      roles[at] === 'skip' ? 'text-subtle' : 'text-text',
                    )}
                  >
                    {title ? <span className="font-medium">{title}: </span> : null}
                    {sample.filter(Boolean).join(', ') || t('customers.import.blank')}
                  </p>
                </li>
              ))}
            </ul>
            {count > ROWS_MAX ? (
              <p className="text-[15px] leading-6 text-muted">
                {t('customers.import.cut', { max: ROWS_MAX })}
              </p>
            ) : null}
            {known ? null : (
              <p role="alert" className="text-[15px] leading-6 text-danger">
                {t('customers.import.needKey')}
              </p>
            )}
            {error ? <ErrorNotice error={error} redirect="/customers" /> : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                disabled={!known || sent !== null}
                loading={sent !== null}
                onClick={() => void run()}
              >
                {sent
                  ? t('customers.import.progress', { done: sent, count })
                  : t('customers.import.run', { count })}
              </Button>
              <Button variant="ghost" disabled={sent !== null} onClick={() => setTable(null)}>
                {t('customers.import.other')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-[16px] leading-6">{t('customers.import.lead')}</p>
            <label className="flex min-h-32 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border border-dashed border-accent px-4 py-6 text-center hover:bg-accent-soft has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-accent">
              <span className="text-[17px] font-semibold text-accent underline underline-offset-4">
                {t('customers.import.pick')}
              </span>
              <span className="text-[15px] text-muted">{t('customers.import.kinds')}</span>
              <input
                type="file"
                accept=".xlsx,.csv,.txt,.vcf,text/csv,text/vcard"
                className="sr-only"
                onChange={(event) => {
                  void take(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
            </label>
            {problem ? (
              <p role="alert" className="text-[15px] leading-6 text-danger">
                {t(`customers.import.problem.${problem}`)}
              </p>
            ) : null}
            <p className="text-[15px] leading-6 text-muted">{t('customers.import.privacy')}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

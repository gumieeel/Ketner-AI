import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { CURRENCIES, dealsApi, type Currency } from '@/features/deals/api';
import {
  EXPENSE_CATEGORIES,
  ledgerApi,
  type Ledger,
  type LedgerEntry,
  type LedgerKind,
} from '@/features/ledger/api';
import type { Language } from '@/features/preferences/preferences-store';
import { isClosed } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { dayName, money, selectClass, today } from '@/pages/sales/format';
import { ExportCard } from '@/pages/sales/export-card';
import { PlanNote } from '@/pages/sales/plan-note';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { DebtsCard } from './debts-card';
import { EntryWindow } from './entry-window';
import { PapersCard } from './papers-card';

const PERIODS = ['week', 'month', 'last_month', 'year', 'last_year'] as const;
/** Месяцы до прошлого, `2026-11`: столько отдельных строк в списке. */
const MONTHS_BACK = 10;

function olderMonths(day: string): string[] {
  const [year, month] = day.split('-').map(Number) as [number, number];
  return Array.from({ length: MONTHS_BACK }, (_, at) =>
    new Date(Date.UTC(year, month - 3 - at, 1)).toISOString().slice(0, 7),
  );
}
const monthName = (month: string, language: Language) =>
  new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'ru-RU', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${month}-01T00:00:00Z`));

/** «Деньги» (docs/SKILLS_V4.md, 3.1): приход и расход по записям владельца. */
export function MoneyPage() {
  return (
    <BuilderGate>
      <Money />
    </BuilderGate>
  );
}

function Money() {
  const { t, language } = useTranslation();
  const [period, setPeriod] = useState('month');
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<LedgerKind | null>(null);
  const [open, setOpen] = useState<{ entry: LedgerEntry | null } | null>(null);

  const load = useCallback(async (value: string) => {
    try {
      setLedger(await ledgerApi.list(value));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);
  useEffect(() => {
    void load(period);
  }, [load, period]);

  if (isClosed(error)) {
    return (
      <Page title={t('money.title')}>
        <p className="t-lead mt-4">{t('money.closed')}</p>
      </Page>
    );
  }
  const change = (request: () => Promise<unknown>) => {
    setBusy(true);
    void request()
      .then(() => load(period), setError)
      .finally(() => setBusy(false));
  };
  const sum = (amount: number, currency: string) => money(amount, currency, language);
  const shown = ledger?.entries.filter((entry) => !kind || entry.kind === kind) ?? [];

  return (
    <Page
      title={t('money.title')}
      actions={
        ledger ? (
          <Button size="sm" onClick={() => setOpen({ entry: null })}>
            {t('money.add')}
          </Button>
        ) : null
      }
    >
      <p className="mt-3 text-[15px] leading-6 text-muted">{t('money.lead')}</p>
      <PlanNote about="ledger" stamp={ledger} />
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/money" />
        </div>
      ) : null}
      {!ledger ? (
        error ? null : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )
      ) : (
        <>
          <label className="mt-6 flex max-w-xs flex-col gap-1.5">
            <span className="text-[13px] font-medium text-text">{t('money.period')}</span>
            <select
              className={selectClass}
              value={period}
              onChange={(event) => setPeriod(event.target.value)}
            >
              {PERIODS.map((item) => (
                <option key={item} value={item}>
                  {t(`money.period.${item}`)}
                </option>
              ))}
              {olderMonths(ledger.today).map((month) => (
                <option key={month} value={month}>
                  {monthName(month, language)}
                </option>
              ))}
            </select>
          </label>

          {ledger.totals.map((total) => {
            const was = ledger.previous.find((item) => item.currency === total.currency);
            const spent = ledger.categories.filter(
              ({ category, currency }) =>
                currency === total.currency &&
                (EXPENSE_CATEGORIES as readonly string[]).includes(category),
            );
            return (
              <section
                key={total.currency}
                aria-label={t('money.totals', { currency: total.currency })}
                className="mt-6 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
              >
                <dl className="grid gap-4 sm:grid-cols-3">
                  {(['income', 'expense', 'profit'] as const).map((item) => (
                    <div key={item}>
                      <dt className="text-[13px] text-muted">{t(`money.${item}`)}</dt>
                      <dd className="mt-0.5 text-[20px] font-medium text-text tabular-nums">
                        {sum(total[item], total.currency)}
                      </dd>
                      {was ? (
                        <dd className="mt-0.5 text-[13px] text-muted tabular-nums">
                          {t('money.was', { amount: sum(was[item], total.currency) })}
                        </dd>
                      ) : null}
                    </div>
                  ))}
                </dl>
                {spent.length > 0 ? (
                  <ul className="mt-4 flex flex-col gap-1 border-t border-stroke pt-3 text-[14px] leading-6">
                    {spent.map(({ category, amount }) => (
                      <li key={category} className="flex justify-between gap-4">
                        <span className="text-muted">{t(`money.category.${category}`)}</span>
                        <span className="text-text tabular-nums">
                          {sum(amount, total.currency)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            );
          })}

          <DebtsCard stamp={ledger} onPaid={() => void load(period)} />

          {ledger.entries.length === 0 ? (
            <p className="mt-6 text-[15px] leading-6 text-muted">{t('money.empty')}</p>
          ) : (
            <>
              <div
                role="group"
                aria-label={t('money.filter')}
                className="mt-8 flex flex-wrap gap-2"
              >
                {([null, 'income', 'expense'] as const).map((item) => (
                  <button
                    key={item ?? 'all'}
                    type="button"
                    aria-pressed={kind === item}
                    onClick={() => setKind(item)}
                    className={cn(
                      'min-h-11 rounded-full border px-4 text-[14px]',
                      kind === item
                        ? 'border-stroke-strong bg-surface-3 text-text'
                        : 'border-stroke text-muted',
                    )}
                  >
                    {t(item ? `money.${item}` : 'money.all')}
                  </button>
                ))}
              </div>
              <ul aria-label={t('money.entries')} className="mt-4 flex flex-col gap-2">
                {shown.map((entry) => (
                  <li key={entry.id}>
                    <Row
                      entry={entry}
                      busy={busy}
                      language={language}
                      onOpen={() => setOpen({ entry })}
                      onRestore={() => change(() => ledgerApi.change(entry.id, { voided: false }))}
                    />
                  </li>
                ))}
              </ul>
              {ledger.cut ? (
                <p className="mt-4 text-[14px] text-muted">
                  {t('money.cut', { shown: ledger.entries.length })}
                </p>
              ) : null}
            </>
          )}

          <PapersCard onSpent={() => void load(period)} />

          <label className="mt-8 flex max-w-xs flex-col gap-1.5">
            <span className="text-[13px] font-medium text-text">{t('money.currency')}</span>
            <select
              className={selectClass}
              value={ledger.currency}
              disabled={busy}
              onChange={(event) =>
                change(() => dealsApi.settings({ currency: event.target.value as Currency }))
              }
            >
              {CURRENCIES.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <p className="mt-4 text-[13px] leading-5 text-muted">{t('money.note')}</p>
          <ExportCard what="ledger" period={period} />
        </>
      )}
      {open && ledger ? (
        <EntryWindow
          key={open.entry?.id ?? 'new'}
          entry={open.entry}
          currency={ledger.currency}
          today={ledger.today || today()}
          onClose={() => setOpen(null)}
          onSaved={() => {
            setOpen(null);
            void load(period);
          }}
        />
      ) : null}
    </Page>
  );
}

function Row({
  entry,
  busy,
  language,
  onOpen,
  onRestore,
}: {
  entry: LedgerEntry;
  busy: boolean;
  language: Language;
  onOpen: () => void;
  onRestore: () => void;
}) {
  const { t } = useTranslation();
  const details = [dayName(entry.occurredOn, language), entry.note, entry.deal].filter(Boolean);
  const body = (
    <>
      <span className="flex min-w-0 flex-col gap-0.5 text-left">
        <span className={cn('text-[15px] text-text', entry.voided && 'line-through')}>
          {t(`money.category.${entry.category}`)}
        </span>
        <span className="text-[13px] leading-5 break-words text-muted">{details.join(' · ')}</span>
      </span>
      <span
        className={cn(
          'shrink-0 text-[15px] font-medium tabular-nums',
          entry.kind === 'income' && !entry.voided ? 'text-success' : 'text-text',
          entry.voided && 'line-through',
        )}
      >
        {entry.kind === 'income' ? '+' : '−'}
        {money(entry.amount, entry.currency, language)}
      </span>
    </>
  );
  if (entry.voided) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-stroke px-4 py-3">
        <span className="flex min-w-0 flex-1 items-center justify-between gap-4 opacity-60">
          {body}
        </span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onRestore}>
          {t('money.restore')}
        </Button>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center justify-between gap-4 rounded-xl border border-stroke bg-surface px-4 py-3 hover:border-stroke-strong hover:bg-surface-2"
    >
      {body}
    </button>
  );
}

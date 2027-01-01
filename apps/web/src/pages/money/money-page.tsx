import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Fold } from '@/components/ui/fold';
import { segmentClass, segmentGroupClass } from '@/components/ui/segment';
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
        ledger ? <Button onClick={() => setOpen({ entry: null })}>{t('money.add')}</Button> : null
      }
      wide
    >
      <p className="mt-2 max-w-[44rem] text-[16px] leading-6 text-muted">{t('money.lead')}</p>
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
          <label className="mt-6 flex items-center gap-3">
            <span className="text-[15px] text-muted">{t('money.period')}</span>
            <select
              className={cn(selectClass, 'max-w-60')}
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
                className="panel mt-6"
              >
                <dl className="grid gap-x-8 gap-y-5 sm:grid-cols-3">
                  {(['income', 'expense', 'profit'] as const).map((item) => (
                    <div key={item}>
                      <dt className="text-[15px] text-muted">{t(`money.${item}`)}</dt>
                      <dd
                        className={cn(
                          't-figure mt-1',
                          item === 'income' && 'text-success',
                          item === 'profit' && total.profit < 0 && 'text-danger',
                        )}
                      >
                        {sum(total[item], total.currency)}
                      </dd>
                      {was ? (
                        <dd className="mt-1 text-[14px] text-muted tabular-nums">
                          {t('money.was', { amount: sum(was[item], total.currency) })}
                        </dd>
                      ) : null}
                    </div>
                  ))}
                </dl>
                {spent.length > 0 ? (
                  <ul className="mt-6 flex flex-col gap-1 text-[16px] leading-6">
                    {spent.map(({ category, amount }) => (
                      <li
                        key={category}
                        className="relative flex justify-between gap-4 px-3 py-1.5"
                      >
                        {/* Полоса — доля этой статьи в расходах. */}
                        <span
                          aria-hidden="true"
                          className="absolute inset-y-0 left-0 bg-surface-3"
                          style={{ width: `${Math.max(1, (amount / total.expense) * 100)}%` }}
                        />
                        <span className="relative text-text">
                          {t(`money.category.${category}`)}
                        </span>
                        <span className="relative text-text tabular-nums">
                          {sum(amount, total.currency)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            );
          })}

          <div className="grid gap-x-12 xl:grid-cols-[minmax(0,1fr)_22rem] xl:grid-rows-[auto_auto_1fr]">
            <div className="xl:col-start-2">
              <DebtsCard stamp={ledger} onPaid={() => void load(period)} />
            </div>

            <div className="min-w-0 xl:col-start-1 xl:row-span-3 xl:row-start-1">
              {ledger.entries.length === 0 ? (
                <p className="mt-6 text-[15px] leading-6 text-muted">{t('money.empty')}</p>
              ) : (
                <>
                  <div
                    role="group"
                    aria-label={t('money.filter')}
                    className={cn(segmentGroupClass, 'mt-10')}
                  >
                    {([null, 'income', 'expense'] as const).map((item) => (
                      <button
                        key={item ?? 'all'}
                        type="button"
                        aria-pressed={kind === item}
                        onClick={() => setKind(item)}
                        className={segmentClass(kind === item)}
                      >
                        {t(item ? `money.${item}` : 'money.all')}
                      </button>
                    ))}
                  </div>
                  <ul aria-label={t('money.entries')} className="bars flex flex-col">
                    {shown.map((entry) => (
                      <li key={entry.id}>
                        <Row
                          entry={entry}
                          busy={busy}
                          language={language}
                          onOpen={() => setOpen({ entry })}
                          onRestore={() =>
                            change(() => ledgerApi.change(entry.id, { voided: false }))
                          }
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
            </div>

            <div className="xl:col-start-2">
              <PapersCard onSpent={() => void load(period)} />
              <Fold title={t('money.setup')} className="mt-10">
                <label className="flex max-w-xs flex-col gap-1.5">
                  <span className="text-[14px] font-medium text-text">{t('money.currency')}</span>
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
                <p className="mt-4 text-[14px] leading-5 text-muted">{t('money.note')}</p>
                <ExportCard what="ledger" period={period} />
              </Fold>
            </div>
          </div>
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
  const details = [entry.note, entry.deal].filter(Boolean).join(', ');
  const body = (
    <>
      <span className="shrink-0 text-[15px] leading-6 text-muted tabular-nums sm:w-16">
        {dayName(entry.occurredOn, language)}
      </span>
      <span className="min-w-0 flex-1 text-left text-[16px] leading-6 break-words text-text">
        <span className={cn(entry.voided && 'line-through')}>
          {t(`money.category.${entry.category}`)}
        </span>
        {details ? <span className="block text-[15px] text-muted">{details}</span> : null}
      </span>
      <span
        className={cn(
          'shrink-0 text-[16px] leading-6 font-semibold whitespace-nowrap tabular-nums',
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
      <div className="flex items-center justify-between gap-3 px-3 py-2">
        <span className="flex min-w-0 flex-1 items-start gap-3 opacity-60">{body}</span>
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
      className="flex w-full items-start gap-3 px-3 py-2.5 hover:bg-accent-soft"
    >
      {body}
    </button>
  );
}

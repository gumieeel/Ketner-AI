import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Input } from '@/components/ui/input';
import { debtsApi, type Debt } from '@/features/debts/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { dayName, money, readAmount } from '@/pages/sales/format';
import { Labelled } from './entry-window';

const LINK = 'inline-flex min-h-11 items-center text-[14px] text-accent hover:underline';

/** «Кто должен» (docs/SKILLS_V4.md, 3.3). Никто не должен — раздела нет. */
export function DebtsCard({ stamp, onPaid }: { stamp: unknown; onPaid: () => void }) {
  const { t, language } = useTranslation();
  const [debts, setDebts] = useState<Debt[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(
    () => debtsApi.list(language).then((list) => setDebts(list.debts), setError),
    [language],
  );
  // `stamp` — записи «Денег»: убрали или добавили приход — долг другой.
  useEffect(() => {
    void load();
  }, [load, stamp]);

  if (debts.length === 0 && !error) return null;
  const sums = new Map<string, number>();
  for (const { currency, left } of debts) sums.set(currency, (sums.get(currency) ?? 0) + left);

  return (
    <section
      aria-labelledby="debts-title"
      className="mt-8 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <h2 id="debts-title" className="text-[17px] font-medium text-text">
        {t('debts.title')}
      </h2>
      {debts.length > 0 ? (
        <p className="mt-1 text-[14px] leading-6 text-muted tabular-nums">
          {t('debts.total', {
            sum: [...sums].map(([currency, sum]) => money(sum, currency, language)).join(' + '),
          })}
        </p>
      ) : null}
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect="/money" />
        </div>
      ) : null}
      <ul aria-label={t('debts.title')} className="mt-3 flex flex-col divide-y divide-stroke">
        {debts.map((debt) => (
          <li key={debt.key} className="py-3">
            <DebtRow
              // Долг изменился — поле суммы начинаем заново.
              key={debt.left}
              debt={debt}
              open={open === debt.key}
              onToggle={() => setOpen(open === debt.key ? null : debt.key)}
              onPaid={() => {
                setOpen(null);
                setError(null);
                // Записи перечитаются — и долги вслед за ними.
                onPaid();
              }}
              onFail={(caught) => {
                setError(caught);
                void load();
              }}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function DebtRow({
  debt,
  open,
  onToggle,
  onPaid,
  onFail,
}: {
  debt: Debt;
  open: boolean;
  onToggle: () => void;
  onPaid: () => void;
  onFail: (error: unknown) => void;
}) {
  const { t, language } = useTranslation();
  const [value, setValue] = useState(String(debt.left));
  const [busy, setBusy] = useState(false);
  const amount = readAmount(value);
  const fits = Boolean(amount && amount <= debt.left);
  const sum = (part: number) => money(part, debt.currency, language);
  const details = [
    debt.customer ? debt.title : null,
    debt.invoices.length > 0 ? t('debts.invoice', { number: debt.invoices.join(', ') }) : null,
    debt.paid > 0 ? t('debts.paid', { sum: sum(debt.paid) }) : null,
  ].filter(Boolean);

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!amount || !fits) return;
    setBusy(true);
    debtsApi.pay(debt.key, { left: debt.left, amount }).then(onPaid, (caught: unknown) => {
      setBusy(false);
      onFail(caught);
    });
  };

  return (
    <>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[15px] break-words text-text">
            {debt.customer ?? debt.title ?? t('debts.nobody')}
          </p>
          {details.length > 0 ? (
            <p className="text-[13px] leading-5 break-words text-muted">{details.join(' · ')}</p>
          ) : null}
          <p className={`text-[13px] leading-5 ${debt.overdue > 0 ? 'text-danger' : 'text-muted'}`}>
            {debt.dueOn
              ? t(debt.overdue > 0 ? 'debts.late' : 'debts.due', {
                  day: dayName(debt.dueOn, language),
                })
              : t('debts.noDue')}
          </p>
        </div>
        <p className="shrink-0 text-[15px] font-medium text-text tabular-nums">{sum(debt.left)}</p>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <Button size="sm" variant="secondary" aria-expanded={open} onClick={onToggle}>
          {t('debts.pay')}
        </Button>
        {debt.reminder ? (
          <>
            <span className="inline-flex items-center gap-1 text-[14px] text-muted">
              {t('debts.remind')}
              <CopyButton value={debt.reminder.text} label={t('debts.copy')} size="sm" />
            </span>
            {debt.reminder.links.map(({ app, url }) => (
              <a key={app} href={url} target="_blank" rel="noreferrer" className={LINK}>
                {app === 'whatsapp' ? 'WhatsApp' : 'Telegram'}
              </a>
            ))}
          </>
        ) : debt.stopped ? (
          <span className="text-[13px] leading-5 text-muted">{t('debts.stopped')}</span>
        ) : null}
      </div>
      {open ? (
        <form onSubmit={save} className="mt-3 flex flex-wrap items-end gap-3">
          <Labelled label={t('debts.amount', { currency: debt.currency })}>
            <Input
              inputMode="decimal"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </Labelled>
          <Button type="submit" loading={busy} disabled={!fits}>
            {t('debts.save')}
          </Button>
          {value.trim() !== '' && !fits ? (
            <p role="alert" className="w-full text-[13px] leading-5 text-danger">
              {t('debts.tooMuch', { sum: sum(debt.left) })}
            </p>
          ) : null}
        </form>
      ) : null}
    </>
  );
}

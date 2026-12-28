import { useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { CURRENCIES, type Currency } from '@/features/deals/api';
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  ledgerApi,
  type Category,
  type LedgerEntry,
  type LedgerFields,
} from '@/features/ledger/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { readAmount, selectClass } from '@/pages/sales/format';

export function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="text-[13px] font-medium text-text">{label}</span>
      {children}
    </label>
  );
}

/** Окно записи: своя новая или правка. Приход это или расход, видно по категории. */
export function EntryWindow({
  entry,
  currency,
  today,
  onClose,
  onSaved,
}: {
  entry: LedgerEntry | null;
  currency: Currency;
  today: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [key] = useState(() => crypto.randomUUID());
  const [form, setForm] = useState({
    amount: entry ? String(entry.amount) : '',
    currency: (entry?.currency as Currency | undefined) ?? currency,
    category: entry?.category ?? ('materials' as Category),
    note: entry?.note ?? '',
    occurredOn: entry?.occurredOn ?? today,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const amount = readAmount(form.amount);
  const run = (request: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    request().then(onSaved, (caught: unknown) => {
      setError(caught);
      setBusy(false);
    });
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!amount || !form.occurredOn) return;
    const fields: LedgerFields = { ...form, amount, note: form.note.trim() || null };
    run(() => (entry ? ledgerApi.change(entry.id, fields) : ledgerApi.create({ ...fields, key })));
  };
  const options = (categories: readonly Category[]) =>
    categories.map((category) => (
      <option key={category} value={category}>
        {t(`money.category.${category}`)}
      </option>
    ));
  return (
    <Modal labelledBy="entry-title" onClose={onClose}>
      <ModalHeader
        titleId="entry-title"
        title={t(entry ? 'money.entry.title' : 'money.entry.new')}
        onClose={onClose}
      />
      <form onSubmit={save} className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="grid grid-cols-[minmax(0,1fr)_6rem] items-end gap-3">
          <Labelled label={t('sales.field.amount')}>
            <Input
              value={form.amount}
              inputMode="decimal"
              autoComplete="off"
              maxLength={20}
              invalid={amount === undefined}
              onChange={(event) => setForm({ ...form, amount: event.target.value })}
            />
          </Labelled>
          <Labelled label={t('sales.field.currency')}>
            <select
              className={selectClass}
              value={form.currency}
              onChange={(event) => setForm({ ...form, currency: event.target.value as Currency })}
            >
              {CURRENCIES.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </Labelled>
        </div>
        {amount === undefined ? (
          <p role="alert" className="-mt-2 text-[13px] text-danger">
            {t('sales.field.amountError')}
          </p>
        ) : null}
        <Labelled label={t('money.field.category')}>
          <select
            className={selectClass}
            value={form.category}
            onChange={(event) => setForm({ ...form, category: event.target.value as Category })}
          >
            <optgroup label={t('money.expense')}>{options(EXPENSE_CATEGORIES)}</optgroup>
            <optgroup label={t('money.income')}>{options(INCOME_CATEGORIES)}</optgroup>
          </select>
        </Labelled>
        <Labelled label={t('money.field.day')}>
          <Input
            type="date"
            required
            max={today}
            value={form.occurredOn}
            onChange={(event) => setForm({ ...form, occurredOn: event.target.value })}
          />
        </Labelled>
        <Labelled label={t('money.field.note')}>
          <Input
            value={form.note}
            maxLength={300}
            autoComplete="off"
            onChange={(event) => setForm({ ...form, note: event.target.value })}
          />
        </Labelled>
        {entry?.deal ? (
          <p className="text-[14px] break-words text-muted">
            {t('money.deal', { deal: entry.deal })}
          </p>
        ) : null}
        {error ? <ErrorNotice error={error} redirect="/money" /> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" loading={busy} disabled={!amount || !form.occurredOn}>
            {t('money.save')}
          </Button>
          {entry ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => run(() => ledgerApi.change(entry.id, { voided: true }))}
            >
              {t('money.remove')}
            </Button>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}

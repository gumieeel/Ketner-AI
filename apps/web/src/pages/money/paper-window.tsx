import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { CURRENCIES, type Currency } from '@/features/deals/api';
import { EXPENSE_CATEGORIES } from '@/features/ledger/api';
import {
  PAPER_KINDS,
  papersApi,
  type Paper,
  type PaperField,
  type PaperFields,
} from '@/features/papers/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { money, readAmount, selectClass } from '@/pages/sales/format';
import { Labelled } from './entry-window';

/** Поля документа: сверить с листом, поправить и записать расход. */
export function PaperWindow({
  paper,
  currency,
  today,
  onClose,
  onDone,
}: {
  paper: Paper;
  currency: Currency;
  today: string;
  onClose: () => void;
  /** `spent` — появился расход. */
  onDone: (spent: boolean) => void;
}) {
  const { t, language } = useTranslation();
  const [form, setForm] = useState({
    kind: paper.kind,
    counterparty: paper.counterparty ?? '',
    number: paper.number ?? '',
    docDate: paper.docDate ?? '',
    dueOn: paper.dueOn ?? '',
    amount: paper.amount === null ? '' : String(paper.amount),
    currency: (paper.currency as Currency | null) ?? currency,
    category: paper.category,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const amount = readAmount(form.amount);
  const run = (request: () => Promise<unknown>, spent = false) => {
    setBusy(true);
    setError(null);
    request().then(
      () => onDone(spent),
      (caught: unknown) => {
        setError(caught);
        setBusy(false);
      },
    );
  };
  const fill = () => {
    const fields: PaperFields = {
      ...form,
      counterparty: form.counterparty.trim() || null,
      number: form.number.trim() || null,
      docDate: form.docDate || null,
      dueOn: form.dueOn || null,
      amount: amount ?? null,
    };
    return papersApi.fill(paper.id, fields);
  };
  /** «Сумма — проверьте»: поле ИИ прочитал неуверенно. */
  const label = (field: PaperField, text: string) =>
    paper.unsure.includes(field) ? `${text} — ${t('papers.doubt')}` : text;
  const contract = form.kind === 'contract';

  return (
    <Modal labelledBy="paper-title" onClose={onClose}>
      <ModalHeader titleId="paper-title" title={t(`papers.kind.${paper.kind}`)} onClose={onClose} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (amount === undefined) return;
          run(fill);
        }}
        className="flex flex-col gap-4 overflow-y-auto px-5 py-4"
      >
        {paper.recorded ? (
          <p className="text-[14px] leading-6 text-muted">{t('papers.locked')}</p>
        ) : null}
        {paper.twin ? (
          <p role="alert" className="text-[14px] leading-6 text-danger">
            {t('papers.twin')}
          </p>
        ) : null}
        <fieldset disabled={paper.recorded || busy} className="flex min-w-0 flex-col gap-4">
          <div className="grid grid-cols-[minmax(0,1fr)_6rem] items-end gap-3">
            <Labelled label={label('amount', t('sales.field.amount'))}>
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
          <Labelled label={t('papers.field.kind')}>
            <select
              className={selectClass}
              value={form.kind}
              onChange={(event) =>
                setForm({ ...form, kind: event.target.value as PaperFields['kind'] })
              }
            >
              {PAPER_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`papers.kind.${kind}`)}
                </option>
              ))}
            </select>
          </Labelled>
          <Labelled label={label('counterparty', t('papers.field.counterparty'))}>
            <Input
              value={form.counterparty}
              maxLength={200}
              autoComplete="off"
              onChange={(event) => setForm({ ...form, counterparty: event.target.value })}
            />
          </Labelled>
          <div className="grid gap-4 sm:grid-cols-2">
            <Labelled label={label('date', t('papers.field.date'))}>
              <Input
                type="date"
                max={today}
                value={form.docDate}
                onChange={(event) => setForm({ ...form, docDate: event.target.value })}
              />
            </Labelled>
            <Labelled label={label('due', t('papers.field.due'))}>
              <Input
                type="date"
                value={form.dueOn}
                onChange={(event) => setForm({ ...form, dueOn: event.target.value })}
              />
            </Labelled>
          </div>
          <Labelled label={label('number', t('papers.field.number'))}>
            <Input
              value={form.number}
              maxLength={60}
              autoComplete="off"
              onChange={(event) => setForm({ ...form, number: event.target.value })}
            />
          </Labelled>
          {contract ? null : (
            <Labelled label={t('money.field.category')}>
              <select
                className={selectClass}
                value={form.category}
                onChange={(event) =>
                  setForm({ ...form, category: event.target.value as PaperFields['category'] })
                }
              >
                {EXPENSE_CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {t(`money.category.${category}`)}
                  </option>
                ))}
              </select>
            </Labelled>
          )}
        </fieldset>
        {paper.items.length > 0 ? (
          <details className="text-[14px] leading-6 text-muted">
            <summary className="min-h-11 cursor-pointer py-2 text-text">
              {t('papers.items')}
            </summary>
            <ul className="flex flex-col gap-1">
              {paper.items.map((item, index) => (
                <li key={index} className="flex justify-between gap-4">
                  <span className="min-w-0 break-words">{item.name}</span>
                  <span className="shrink-0 tabular-nums">
                    {item.sum === null ? '—' : money(item.sum, form.currency, language)}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {paper.deal ? (
          <p className="text-[14px] break-words text-muted">
            {t('money.deal', { deal: paper.deal })}
          </p>
        ) : null}
        {error ? <ErrorNotice error={error} redirect="/money" /> : null}
        {paper.recorded ? null : (
          <div className="flex flex-wrap items-center gap-3">
            {contract ? null : (
              <Button
                type="button"
                loading={busy}
                disabled={!amount}
                onClick={() => run(() => fill().then(() => papersApi.spend(paper.id)), true)}
              >
                {t('papers.spend')}
              </Button>
            )}
            <Button
              type="submit"
              variant={contract ? 'primary' : 'secondary'}
              disabled={busy || amount === undefined}
            >
              {t('money.save')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => run(() => papersApi.dismiss(paper.id, true))}
            >
              {t('money.remove')}
            </Button>
          </div>
        )}
      </form>
    </Modal>
  );
}

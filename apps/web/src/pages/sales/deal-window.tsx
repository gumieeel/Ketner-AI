import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import {
  CURRENCIES,
  DEAL_STAGES,
  LOST_REASONS,
  dealsApi,
  type Currency,
  type Deal,
  type DealFields,
  type DealStage,
  type LostReason,
} from '@/features/deals/api';
import { useTranslation } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';
import { safeHref } from '@/lib/safe-url';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { EraseCustomer } from './erase-customer';
import { CRM_NAMES, money, readAmount, selectClass } from './format';

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="text-[14px] font-medium text-text">{label}</span>
      {children}
    </label>
  );
}

const orNull = (value: string) => value.trim() || null;

/** Окно сделки: правка существующей или своя новая. `stage` — куда её только что перетащили. */
export function DealWindow({
  deal,
  stage: dropped,
  currency,
  customer,
  onClose,
  onSaved,
}: {
  deal: Deal | null;
  stage?: DealStage | undefined;
  currency: Currency;
  /** Открыто из карточки клиента: новая сделка — его. */
  customer?: { id: string; name: string | null; phone: string | null; email: string | null };
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t, language } = useTranslation();
  const [form, setForm] = useState({
    title: deal?.title ?? '',
    customerName: deal?.customerName ?? customer?.name ?? '',
    customerContact: deal?.customerContact ?? customer?.phone ?? customer?.email ?? '',
    amount: deal?.amount == null ? '' : String(deal.amount),
    currency: deal?.currency ?? currency,
    nextStep: deal?.nextStep ?? '',
    nextStepOn: deal?.nextStepOn ?? '',
  });
  const [stage, setStage] = useState<DealStage>(dropped ?? deal?.stage ?? 'new');
  const [reason, setReason] = useState<LostReason>(deal?.lostReason ?? 'price');
  const [income, setIncome] = useState(true);
  const [history, setHistory] = useState<Array<{ stage: DealStage; at: string; ai: boolean }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const id = deal?.id;
  useEffect(() => {
    if (!id) return;
    let live = true;
    dealsApi.get(id).then(
      (found) => {
        if (live) setHistory(found.history);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [id]);

  const text = (key: keyof typeof form, max: number, more: { placeholder?: string } = {}) => (
    <Input
      value={form[key]}
      maxLength={max}
      autoComplete="off"
      onChange={(event) => setForm({ ...form, [key]: event.target.value })}
      {...more}
    />
  );
  const amount = readAmount(form.amount);
  /** Деньги пришли: сумма известна, и раньше сделка оплаченной не была. */
  const paying = deal !== null && deal.stage !== 'won' && stage === 'won' && amount != null;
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
    if (amount === undefined || !form.title.trim()) return;
    const values: DealFields = {
      title: form.title.trim(),
      customerName: orNull(form.customerName),
      customerContact: orNull(form.customerContact),
      amount,
      currency: form.currency,
      nextStep: orNull(form.nextStep),
      nextStepOn: form.nextStep.trim() ? form.nextStepOn || null : null,
    };
    if (!deal) {
      run(() =>
        dealsApi.create({ ...values, stage, ...(customer ? { customerId: customer.id } : {}) }),
      );
      return;
    }
    // Только изменённое: остальное может и дальше уточнять ИИ.
    const changed = Object.fromEntries(
      Object.entries(values).filter(
        ([key, value]) =>
          value !== deal[key as keyof DealFields] && !(key === 'currency' && amount === null),
      ),
    ) as Partial<DealFields>;
    run(() =>
      dealsApi.change(deal.id, {
        version: deal.version,
        ...changed,
        ...(stage !== deal.stage ? { stage } : {}),
        ...(stage === 'lost' && (stage !== deal.stage || reason !== deal.lostReason)
          ? { stage, lostReason: reason }
          : {}),
        ...(paying && income ? { income: true as const } : {}),
      }),
    );
  };

  const stages = deal ? DEAL_STAGES : DEAL_STAGES.slice(0, 4);
  // Причину, которую поставил сервер, тоже показываем — пока владелец не выбрал свою.
  const reasons: LostReason[] =
    deal?.lostReason && !(LOST_REASONS as readonly string[]).includes(deal.lostReason)
      ? [deal.lostReason, ...LOST_REASONS]
      : [...LOST_REASONS];
  return (
    <Modal labelledBy="deal-title" onClose={onClose}>
      <ModalHeader
        titleId="deal-title"
        title={t(deal ? 'sales.deal.title' : 'sales.deal.new')}
        onClose={onClose}
      />
      <form onSubmit={save} className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        <Labelled label={t('sales.field.title')}>
          {text('title', 160, { placeholder: t('sales.field.titlePlaceholder') })}
        </Labelled>
        <Labelled label={t('sales.field.stage')}>
          <select
            className={selectClass}
            value={stage}
            onChange={(event) => setStage(event.target.value as DealStage)}
          >
            {stages.map((item) => (
              <option key={item} value={item}>
                {t(`sales.stage.${item}`)}
              </option>
            ))}
          </select>
        </Labelled>
        {stage === 'lost' ? (
          <Labelled label={t('sales.field.reason')}>
            <select
              className={selectClass}
              value={reason}
              onChange={(event) => setReason(event.target.value as LostReason)}
            >
              {reasons.map((item) => (
                <option key={item} value={item}>
                  {t(`sales.lost.${item}`)}
                </option>
              ))}
            </select>
          </Labelled>
        ) : null}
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
          <p role="alert" className="-mt-2 text-[14px] text-danger">
            {t('sales.field.amountError')}
          </p>
        ) : null}
        {paying ? (
          <label className="flex items-center gap-3 text-[16px] leading-6">
            <input
              type="checkbox"
              className="size-5"
              checked={income}
              onChange={(event) => setIncome(event.target.checked)}
            />
            {t('sales.deal.income', { amount: money(amount, form.currency, language) })}
          </label>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <Labelled label={t('sales.field.name')}>{text('customerName', 200)}</Labelled>
          <Labelled label={t('sales.field.contact')}>{text('customerContact', 200)}</Labelled>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10.5rem]">
          <Labelled label={t('sales.field.nextStep')}>{text('nextStep', 200)}</Labelled>
          <Labelled label={t('sales.field.nextStepOn')}>
            <Input
              type="date"
              value={form.nextStepOn}
              disabled={!form.nextStep.trim()}
              onChange={(event) => setForm({ ...form, nextStepOn: event.target.value })}
            />
          </Labelled>
        </div>
        {deal?.customerId && !customer ? (
          <Link
            to={`/customers/${encodeURIComponent(deal.customerId)}`}
            className="self-start text-[14px] text-text underline underline-offset-4"
          >
            {t('sales.deal.customer')}
          </Link>
        ) : null}
        {deal?.agentId && deal.conversationId ? (
          <Link
            to={`/solutions/${encodeURIComponent(deal.agentId)}?conversation=${encodeURIComponent(deal.conversationId)}`}
            className="self-start text-[14px] text-text underline underline-offset-4"
          >
            {t('sales.deal.conversation')}
          </Link>
        ) : null}
        {deal?.crm && safeHref(deal.crm.url) ? (
          <a
            href={safeHref(deal.crm.url)}
            target="_blank"
            rel="noreferrer"
            className="self-start text-[14px] text-text underline underline-offset-4"
          >
            {t('sales.crm.open', { crm: CRM_NAMES[deal.crm.name] })}
          </a>
        ) : null}
        {history.length > 0 ? (
          <section aria-label={t('sales.deal.history')}>
            <h3 className="text-[14px] font-medium text-text">{t('sales.deal.history')}</h3>
            <ul className="mt-1.5 flex flex-col gap-1 text-[15px] leading-6 text-muted">
              {history.map((step) => (
                <li key={step.stage}>
                  {t(`sales.stage.${step.stage}`)} — {formatDateTime(step.at, language)}
                  {step.ai ? `, ${t('sales.deal.byAi')}` : ''}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {error ? <ErrorNotice error={error} redirect="/sales" /> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            size="sm"
            loading={busy}
            disabled={busy || amount === undefined || !form.title.trim()}
          >
            {t(deal ? 'sales.deal.save' : 'sales.deal.create')}
          </Button>
          {deal ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                run(() =>
                  dealsApi.change(deal.id, {
                    version: deal.version,
                    stage: 'lost',
                    lostReason: 'not_a_deal',
                  }),
                )
              }
            >
              {t('sales.deal.notADeal')}
            </Button>
          ) : null}
        </div>
        {deal ? (
          <p className="text-[14px] leading-5 text-muted">{t('sales.deal.notADealHint')}</p>
        ) : null}
        {deal ? (
          <EraseCustomer about="deal" erase={() => dealsApi.erase(deal.id)} onErased={onSaved} />
        ) : null}
      </form>
    </Modal>
  );
}

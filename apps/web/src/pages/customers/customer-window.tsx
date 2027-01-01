import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { customersApi, type Customer, type CustomerFields } from '@/features/customers/api';
import { DiscoveryApiError } from '@/features/discovery/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { Labelled } from '@/pages/money/entry-window';
import { areaClass } from '@/pages/sales/format';

const orNull = (value: string) => value.trim() || null;

/** Новый клиент или правка карточки. */
export function CustomerWindow({
  customer,
  onClose,
  onSaved,
}: {
  customer: Customer | null;
  onClose: () => void;
  onSaved: (customer: Customer) => void;
}) {
  const { t } = useTranslation();
  const [form, setForm] = useState({
    name: customer?.name ?? '',
    phone: customer?.phone ?? '',
    email: customer?.email ?? '',
    tags: customer?.tags.join(', ') ?? '',
    note: customer?.note ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ready = Boolean(form.name.trim() || form.phone.trim() || form.email.trim());
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const fields: CustomerFields = {
      name: orNull(form.name),
      phone: orNull(form.phone),
      email: orNull(form.email),
      note: orNull(form.note),
      tags: form.tags
        .split(',')
        .map((tag) => tag.trim().slice(0, 40))
        .filter(Boolean)
        .slice(0, 20),
    };
    setBusy(true);
    setError(null);
    (customer
      ? customersApi.change(customer.id, { ...fields, version: customer.version })
      : customersApi.create(fields)
    ).then(
      (saved) => onSaved(saved.customer),
      (caught: unknown) => {
        setError(caught);
        setBusy(false);
      },
    );
  };
  const same =
    error instanceof DiscoveryApiError && error.code === 'customer_exists'
      ? error.details.customerId
      : null;
  const input = (key: keyof typeof form, more: Partial<Parameters<typeof Input>[0]> = {}) => (
    <Input
      value={form[key]}
      maxLength={200}
      autoComplete="off"
      onChange={(event) => setForm({ ...form, [key]: event.target.value })}
      {...more}
    />
  );
  return (
    <Modal labelledBy="customer-title" onClose={onClose}>
      <ModalHeader
        titleId="customer-title"
        title={t(customer ? 'customers.edit' : 'customers.new')}
        onClose={onClose}
      />
      <form onSubmit={save} className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        <Labelled label={t('customers.field.name')}>{input('name', { autoFocus: true })}</Labelled>
        <div className="grid gap-3 sm:grid-cols-2">
          <Labelled label={t('customers.field.phone')}>
            {input('phone', { inputMode: 'tel' })}
          </Labelled>
          <Labelled label={t('customers.field.email')}>
            {input('email', { inputMode: 'email' })}
          </Labelled>
        </div>
        <Labelled label={t('customers.field.tags')}>
          {input('tags', { maxLength: 800, placeholder: t('customers.field.tagsExample') })}
        </Labelled>
        <Labelled label={t('customers.field.note')}>
          <textarea
            value={form.note}
            maxLength={2000}
            rows={4}
            className={areaClass}
            placeholder={t('customers.field.noteExample')}
            onChange={(event) => setForm({ ...form, note: event.target.value })}
          />
        </Labelled>
        {error ? <ErrorNotice error={error} redirect="/customers" /> : null}
        {typeof same === 'string' ? (
          <Link
            to={`/customers/${same}`}
            onClick={onClose}
            className="self-start text-[15px] text-accent underline underline-offset-4"
          >
            {t('customers.openSame')}
          </Link>
        ) : null}
        <Button type="submit" className="self-start" loading={busy} disabled={busy || !ready}>
          {t(customer ? 'customers.save' : 'customers.create')}
        </Button>
      </form>
    </Modal>
  );
}

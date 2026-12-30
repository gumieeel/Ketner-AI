import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { outgoingApi, type DocumentPatch, type OwnerDocument } from '@/features/documents/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { EraseCustomer } from '@/pages/sales/erase-customer';
import { Labelled } from '@/pages/money/entry-window';
import { dayName, money, readAmount } from '@/pages/sales/format';

const LINES_MAX = 20;
interface LineForm {
  key: number;
  title: string;
  qty: string;
  unit: string;
  price: string;
  discount: string;
}
interface Form {
  customer: string;
  lines: LineForm[];
  fields: Record<string, string>;
}

const formOf = (item: OwnerDocument): Form => ({
  customer: item.customer ?? '',
  lines: item.lines.map((line, key) => ({
    key,
    title: line.title,
    qty: String(line.qty),
    unit: line.unit ?? '',
    price: line.price === null ? '' : String(line.price),
    discount: line.discount > 0 ? String(line.discount) : '',
  })),
  fields: Object.fromEntries(item.fields.map(({ key, value }) => [key, value])),
});

const decimal = (value: string) => {
  const text = value.replace(/\s/gu, '').replace(',', '.');
  return /^\d+(\.\d{1,3})?$/.test(text) ? Number(text) : NaN;
};
/** Поля формы → запрос; `null` — где-то не число или нет названия. */
function patchOf(form: Form): DocumentPatch | null {
  const lines = form.lines.map(({ title, qty, unit, price, discount }) => ({
    title: title.trim(),
    qty: decimal(qty),
    unit: unit.trim() || null,
    price: readAmount(price),
    discount: discount.trim() === '' ? 0 : decimal(discount),
  }));
  const bad = lines.some(
    ({ title, qty, price, discount }) =>
      !title || !(qty > 0) || price === undefined || !(discount >= 0 && discount <= 100),
  );
  return bad
    ? null
    : {
        customer: form.customer.trim(),
        lines: lines as DocumentPatch['lines'],
        fields: form.fields,
      };
}

/** Документ для клиента: поправить по полям, «Готово», PDF и ссылка. */
export function OutgoingWindow({
  document: item,
  onClose,
  onChanged,
  onRemoved,
}: {
  document: OwnerDocument;
  onClose: () => void;
  onChanged: (next: OwnerDocument) => void;
  onRemoved: () => void;
}) {
  const { t, language } = useTranslation();
  const [form, setForm] = useState(() => formOf(item));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const patch = patchOf(form);

  const change = (next: Partial<Form>) => {
    setForm({ ...form, ...next });
    setTouched(true);
  };
  const changeLine = (key: number, next: Partial<LineForm>) =>
    change({ lines: form.lines.map((line) => (line.key === key ? { ...line, ...next } : line)) });
  const run = async (work: () => Promise<{ document: OwnerDocument } | void>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await work();
      if (result) {
        onChanged(result.document);
        setForm(formOf(result.document));
        setTouched(false);
      }
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  /** Сначала сохраняем правку: «Готово» и PDF — про то, что на экране. */
  const saved = async () => {
    if (!touched || !patch) return;
    const { document } = await outgoingApi.edit(item.id, patch);
    onChanged(document);
    setTouched(false);
  };
  const title = t('documents.name', {
    kind: t(item.kind === 'offer' ? 'documents.kind.offer' : `papers.kind.${item.kind}`),
    number: item.number,
  });

  return (
    <Modal labelledBy="document-title" onClose={onClose}>
      <ModalHeader titleId="document-title" title={title} onClose={onClose} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (patch) void run(() => outgoingApi.edit(item.id, patch));
        }}
        className="flex flex-col gap-4 overflow-y-auto px-5 py-4"
      >
        {item.ready ? (
          <p className="text-[14px] leading-6 text-muted">{t('documents.again')}</p>
        ) : null}
        {item.ready && item.link && !touched ? (
          <section
            aria-label={t('documents.link')}
            className="flex flex-col gap-2 rounded-xl border border-stroke px-4 py-3"
          >
            <div className="flex items-center justify-between gap-3">
              <a
                href={item.link}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 truncate text-[14px] text-text underline underline-offset-4"
              >
                {item.link}
              </a>
              <CopyButton value={item.link} label={t('documents.link.copy')} />
            </div>
            {item.linkUntil ? (
              <p className="text-[13px] text-muted">
                {t('documents.link.until', { day: dayName(item.linkUntil.slice(0, 10), language) })}
              </p>
            ) : null}
          </section>
        ) : null}
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
          <Labelled label={t('documents.customer')}>
            <Input
              value={form.customer}
              maxLength={200}
              autoComplete="off"
              onChange={(event) => change({ customer: event.target.value })}
            />
          </Labelled>
          {item.fields.map(({ key, name }) => (
            <Labelled key={key} label={name}>
              <Input
                value={form.fields[key] ?? ''}
                maxLength={300}
                autoComplete="off"
                onChange={(event) =>
                  change({ fields: { ...form.fields, [key]: event.target.value } })
                }
              />
            </Labelled>
          ))}
          {form.lines.map((line, at) => (
            <fieldset
              key={line.key}
              className="flex min-w-0 flex-col gap-3 rounded-xl border border-stroke px-4 py-3"
            >
              <legend className="px-1 text-[13px] text-muted">
                {t('documents.line', { n: at + 1 })}
              </legend>
              <Labelled label={t('documents.line.title')}>
                <Input
                  value={line.title}
                  maxLength={160}
                  autoComplete="off"
                  onChange={(event) => changeLine(line.key, { title: event.target.value })}
                />
              </Labelled>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {(['qty', 'unit', 'price', 'discount'] as const).map((field) => (
                  <Labelled key={field} label={t(`documents.line.${field}`)}>
                    <Input
                      value={line[field]}
                      inputMode={field === 'unit' ? undefined : 'decimal'}
                      maxLength={20}
                      autoComplete="off"
                      onChange={(event) => changeLine(line.key, { [field]: event.target.value })}
                    />
                  </Labelled>
                ))}
              </div>
              {form.lines.length > 1 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="self-start"
                  aria-label={t('documents.line.remove', { n: at + 1 })}
                  onClick={() =>
                    change({ lines: form.lines.filter(({ key }) => key !== line.key) })
                  }
                >
                  {t('money.remove')}
                </Button>
              ) : null}
            </fieldset>
          ))}
          {form.lines.length > 0 && form.lines.length < LINES_MAX ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="self-start"
              onClick={() =>
                change({
                  lines: [
                    ...form.lines,
                    {
                      key: Math.max(...form.lines.map(({ key }) => key)) + 1,
                      title: '',
                      qty: '1',
                      unit: '',
                      price: '',
                      discount: '',
                    },
                  ],
                })
              }
            >
              {t('documents.line.add')}
            </Button>
          ) : null}
        </fieldset>
        {/* Итог считает сервер: до сохранения правки его не показываем. */}
        {item.amount !== null && !touched ? (
          <p className="flex justify-between gap-4 text-[17px] font-medium text-text">
            <span>{t('documents.total')}</span>
            <span className="tabular-nums">{money(item.amount, item.currency, language)}</span>
          </p>
        ) : null}
        {touched && !patch ? (
          <p role="alert" className="text-[13px] text-danger">
            {t('documents.invalid')}
          </p>
        ) : null}
        {error ? <ErrorNotice error={error} redirect="/documents" /> : null}
        <div className="flex flex-wrap items-center gap-3">
          {!item.ready || touched ? (
            <Button
              type="button"
              loading={busy}
              disabled={!patch}
              onClick={() =>
                void run(async () => {
                  await saved();
                  return outgoingApi.approve(item.id);
                })
              }
            >
              {t('documents.approve')}
            </Button>
          ) : null}
          {touched ? (
            <Button type="submit" variant="secondary" disabled={busy || !patch}>
              {t('money.save')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => void run(() => outgoingApi.pdf(item.id))}
            >
              {t('documents.pdf')}
            </Button>
          )}
          {item.ready && !touched ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  item.link ? outgoingApi.closeLink(item.id) : outgoingApi.openLink(item.id),
                )
              }
            >
              {t(item.link ? 'documents.link.close' : 'documents.link.new')}
            </Button>
          ) : null}
          {!item.ready ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void run(() => outgoingApi.remove(item.id).then(onRemoved))}
            >
              {t('money.remove')}
            </Button>
          ) : null}
        </div>
        {item.ready ? (
          <EraseCustomer
            about="document"
            erase={() => outgoingApi.erase(item.id)}
            onErased={onRemoved}
          />
        ) : null}
      </form>
    </Modal>
  );
}

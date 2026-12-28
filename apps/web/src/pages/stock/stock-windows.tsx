import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import {
  STOCK_REASONS,
  STOCK_UNITS,
  stockApi,
  type StockItem,
  type StockMove,
  type StockReason,
  type StockUnit,
} from '@/features/stock/api';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { Labelled } from '@/pages/money/entry-window';
import { selectClass } from '@/pages/sales/format';
import { quantityText, readQuantity } from './format';

function BadNumber() {
  const { t } = useTranslation();
  return (
    <p role="alert" className="-mt-2 text-[13px] text-danger">
      {t('stock.badNumber')}
    </p>
  );
}

export function NewItemWindow({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const [form, setForm] = useState({ name: '', unit: 'pcs' as StockUnit, left: '', lowAt: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const left = readQuantity(form.left);
  const lowAt = readQuantity(form.lowAt);
  const ready = form.name.trim() !== '' && left !== undefined && lowAt !== undefined;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    stockApi
      .create({ name: form.name.trim(), unit: form.unit, left: left ?? 0, lowAt })
      .then(onSaved, (caught: unknown) => {
        setError(caught);
        setBusy(false);
      });
  };
  return (
    <Modal labelledBy="stock-new" onClose={onClose}>
      <ModalHeader titleId="stock-new" title={t('stock.new')} onClose={onClose} />
      <form onSubmit={save} className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        <Labelled label={t('stock.field.name')}>
          <Input
            value={form.name}
            maxLength={120}
            autoComplete="off"
            onChange={(event) => setForm({ ...form, name: event.target.value })}
          />
        </Labelled>
        <div className="grid grid-cols-[minmax(0,1fr)_7rem] items-end gap-3">
          <Labelled label={t('stock.field.left')}>
            <Input
              value={form.left}
              inputMode="decimal"
              autoComplete="off"
              maxLength={12}
              invalid={left === undefined}
              onChange={(event) => setForm({ ...form, left: event.target.value })}
            />
          </Labelled>
          <Labelled label={t('stock.field.unit')}>
            <select
              className={selectClass}
              value={form.unit}
              onChange={(event) => setForm({ ...form, unit: event.target.value as StockUnit })}
            >
              {STOCK_UNITS.map((unit) => (
                <option key={unit} value={unit}>
                  {t(`stock.unit.${unit}`)}
                </option>
              ))}
            </select>
          </Labelled>
        </div>
        <Labelled label={t('stock.field.lowAt')}>
          <Input
            value={form.lowAt}
            inputMode="decimal"
            autoComplete="off"
            maxLength={12}
            placeholder={t('stock.field.lowAt.empty')}
            invalid={lowAt === undefined}
            onChange={(event) => setForm({ ...form, lowAt: event.target.value })}
          />
        </Labelled>
        {left === undefined || lowAt === undefined ? <BadNumber /> : null}
        {error ? <ErrorNotice error={error} redirect="/stock" /> : null}
        <div>
          <Button type="submit" loading={busy} disabled={!ready}>
            {t('stock.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Товар: записать движение, изменить имя и порог, посмотреть и отменить записи. */
export function ItemWindow({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, language } = useTranslation();
  const [item, setItem] = useState<StockItem | null>(null);
  const [moves, setMoves] = useState<StockMove[]>([]);
  const [reason, setReason] = useState<StockReason>('in');
  const [amount, setAmount] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [fields, setFields] = useState({ name: '', lowAt: '' });
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    const found = await stockApi.get(id);
    setItem(found.item);
    setMoves(found.moves);
    setFields({
      name: found.item.name,
      lowAt: found.item.lowAt === null ? '' : String(found.item.lowAt),
    });
  }, [id]);
  useEffect(() => {
    load().catch(setError);
  }, [load]);

  const run = (request: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    request()
      .catch(setError)
      .finally(() => setBusy(false));
  };
  const quantity = readQuantity(amount);
  const lowAt = readQuantity(fields.lowAt);
  const filled = typeof quantity === 'number' && (quantity > 0 || reason === 'recount');
  const show = (value: number) => quantityText(value, item?.unit ?? 'pcs', language, t);

  const record = (event: FormEvent) => {
    event.preventDefault();
    if (!filled) return;
    run(async () => {
      await stockApi.move(id, { reason, quantity, key });
      // Следующая запись — новая: старый ключ сервер счёл бы повтором.
      setKey(crypto.randomUUID());
      setAmount('');
      await load();
    });
  };
  const edit = (event: FormEvent) => {
    event.preventDefault();
    if (!item || lowAt === undefined || !fields.name.trim()) return;
    run(async () => {
      await stockApi.change(id, {
        ...(fields.name.trim() === item.name ? {} : { name: fields.name.trim() }),
        lowAt,
      });
      await load();
    });
  };

  return (
    <Modal labelledBy="stock-item" onClose={onClose}>
      <ModalHeader titleId="stock-item" title={item?.name ?? t('stock.title')} onClose={onClose} />
      <div className="flex flex-col gap-6 overflow-y-auto px-5 py-4">
        {error ? <ErrorNotice error={error} redirect="/stock" /> : null}
        {!item ? (
          error ? null : (
            <p className="flex items-center gap-2 text-[14px] text-muted">
              <Spinner /> {t('analysis.page.loading')}
            </p>
          )
        ) : (
          <>
            <div>
              <p className="text-[13px] text-muted">{t('stock.left')}</p>
              <p className="text-[20px] font-medium text-text tabular-nums">{show(item.left)}</p>
              {item.left < 0 ? (
                <p className="mt-1 text-[13px] leading-5 text-danger">{t('stock.negative')}</p>
              ) : item.low ? (
                <p className="mt-1 text-[13px] leading-5 text-danger">{t('stock.low')}</p>
              ) : null}
            </div>
            <form onSubmit={record} className="flex flex-col gap-4">
              <div className="grid grid-cols-2 items-end gap-3">
                <Labelled label={t('stock.field.what')}>
                  <select
                    className={selectClass}
                    value={reason}
                    onChange={(event) => setReason(event.target.value as StockReason)}
                  >
                    {STOCK_REASONS.map((one) => (
                      <option key={one} value={one}>
                        {t(`stock.reason.${one}`)}
                      </option>
                    ))}
                  </select>
                </Labelled>
                <Labelled label={`${t('stock.field.quantity')}, ${t(`stock.unit.${item.unit}`)}`}>
                  <Input
                    value={amount}
                    inputMode="decimal"
                    autoComplete="off"
                    maxLength={12}
                    invalid={quantity === undefined}
                    onChange={(event) => setAmount(event.target.value)}
                  />
                </Labelled>
              </div>
              {quantity === undefined ? <BadNumber /> : null}
              <div>
                <Button type="submit" size="sm" loading={busy} disabled={!filled}>
                  {t('stock.record')}
                </Button>
              </div>
            </form>
            {moves.length > 0 ? (
              <ul
                aria-label={t('stock.history')}
                className="flex flex-col divide-y divide-stroke border-y border-stroke"
              >
                {moves.map((move) => (
                  <li key={move.id} className="flex items-center justify-between gap-3 py-2">
                    <span
                      className={cn(
                        'flex min-w-0 flex-col text-[14px] leading-5 text-text',
                        move.voided && 'line-through opacity-60',
                      )}
                    >
                      <span className="tabular-nums">
                        {t(`stock.move.${move.reason}`)}: {move.quantity > 0 ? '+' : ''}
                        {show(move.quantity)}
                      </span>
                      <span className="text-[13px] text-muted">
                        {new Date(move.createdAt).toLocaleDateString(
                          language === 'en' ? 'en-US' : 'ru-RU',
                          { day: 'numeric', month: 'long' },
                        )}
                      </span>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await stockApi.undo(move.id, !move.voided);
                          await load();
                        })
                      }
                    >
                      {t(move.voided ? 'stock.restore' : 'stock.undo')}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            <form onSubmit={edit} className="flex flex-col gap-4">
              <Labelled label={t('stock.field.name')}>
                <Input
                  value={fields.name}
                  maxLength={120}
                  autoComplete="off"
                  onChange={(event) => setFields({ ...fields, name: event.target.value })}
                />
              </Labelled>
              <Labelled label={t('stock.field.lowAt')}>
                <Input
                  value={fields.lowAt}
                  inputMode="decimal"
                  autoComplete="off"
                  maxLength={12}
                  placeholder={t('stock.field.lowAt.empty')}
                  invalid={lowAt === undefined}
                  onChange={(event) => setFields({ ...fields, lowAt: event.target.value })}
                />
              </Labelled>
              {lowAt === undefined ? <BadNumber /> : null}
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  disabled={busy || lowAt === undefined || !fields.name.trim()}
                >
                  {t('stock.save')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    asking
                      ? run(async () => {
                          await stockApi.change(id, { archived: true });
                          onClose();
                        })
                      : setAsking(true)
                  }
                >
                  {t(asking ? 'stock.archive.sure' : 'stock.archive')}
                </Button>
              </div>
            </form>
          </>
        )}
      </div>
    </Modal>
  );
}

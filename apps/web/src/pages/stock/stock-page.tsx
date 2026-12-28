import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { isClosed } from '@/features/scenarios/api';
import { stockApi, type StockItem } from '@/features/stock/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { ExportCard } from '@/pages/sales/export-card';
import { PlanNote } from '@/pages/sales/plan-note';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { quantityText } from './format';
import { ItemWindow, NewItemWindow } from './stock-windows';

/** «Остатки» (docs/SKILLS_V4.md, 3.4): сколько чего осталось по записям владельца. */
export function StockPage() {
  return (
    <BuilderGate>
      <Stock />
    </BuilderGate>
  );
}

function Stock() {
  const { t, language } = useTranslation();
  const [items, setItems] = useState<StockItem[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  /** `new` — новый товар, иначе его id. */
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await stockApi.list()).items);
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (isClosed(error)) {
    return (
      <Page title={t('stock.title')}>
        <p className="t-lead mt-4">{t('stock.closed')}</p>
      </Page>
    );
  }
  const quantity = (value: number, item: StockItem) => quantityText(value, item.unit, language, t);
  const close = () => {
    setOpen(null);
    void load();
  };
  return (
    <Page
      title={t('stock.title')}
      actions={
        items ? (
          <Button size="sm" onClick={() => setOpen('new')}>
            {t('stock.add')}
          </Button>
        ) : null
      }
    >
      <p className="mt-3 text-[15px] leading-6 text-muted">{t('stock.lead')}</p>
      <PlanNote about="skill" />
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/stock" />
        </div>
      ) : null}
      {!items ? (
        error ? null : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )
      ) : (
        <>
          {items.length === 0 ? (
            <p className="mt-6 text-[15px] leading-6 text-muted">{t('stock.empty')}</p>
          ) : (
            <ul aria-label={t('stock.items')} className="mt-6 flex flex-col gap-2">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => setOpen(item.id)}
                    className="flex w-full items-center justify-between gap-4 rounded-xl border border-stroke bg-surface px-4 py-3 text-left hover:border-stroke-strong hover:bg-surface-2"
                  >
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[15px] break-words text-text">{item.name}</span>
                      {item.lowAt === null ? null : (
                        <span className="text-[13px] leading-5 text-muted">
                          {t('stock.warnAt', { quantity: quantity(item.lowAt, item) })}
                        </span>
                      )}
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-0.5">
                      <span className="text-[15px] font-medium text-text tabular-nums">
                        {quantity(item.left, item)}
                      </span>
                      {item.low ? (
                        <span className="text-[13px] leading-5 text-danger">{t('stock.low')}</span>
                      ) : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-4 text-[13px] leading-5 text-muted">{t('stock.note')}</p>
          <ExportCard what="stock" />
        </>
      )}
      {open === 'new' ? (
        <NewItemWindow onClose={() => setOpen(null)} onSaved={close} />
      ) : open ? (
        <ItemWindow key={open} id={open} onClose={close} />
      ) : null}
    </Page>
  );
}

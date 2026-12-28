import { useCallback, useEffect, useState } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { outgoingApi, type OwnerDocument } from '@/features/documents/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { dayName, money } from '@/pages/sales/format';
import { OutgoingWindow } from './outgoing-window';

/** КП, счета, акты и договоры, которые сделал бот: открыть, поправить, отдать клиенту. */
export function OutgoingList() {
  const { t, language } = useTranslation();
  const [list, setList] = useState<OwnerDocument[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(
    () => outgoingApi.list().then(({ documents }) => setList(documents), setError),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const shown = list?.find(({ id }) => id === open);

  return (
    <section aria-labelledby="outgoing-title" className="mt-8">
      <h2 id="outgoing-title" className="text-[17px] font-medium text-text">
        {t('documents.outgoing')}
      </h2>
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect="/documents" />
        </div>
      ) : !list ? (
        <p className="mt-3 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      ) : list.length === 0 ? (
        <p className="mt-2 text-[14px] leading-6 text-muted">{t('documents.outgoing.empty')}</p>
      ) : (
        <ul aria-labelledby="outgoing-title" className="mt-4 flex flex-col gap-2">
          {list.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => setOpen(item.id)}
                className="flex w-full items-center justify-between gap-4 rounded-xl border border-stroke bg-surface px-4 py-3 text-left hover:border-stroke-strong hover:bg-surface-2"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[15px] break-words text-text">
                    {[
                      t('documents.name', {
                        kind: t(
                          item.kind === 'offer'
                            ? 'documents.kind.offer'
                            : `papers.kind.${item.kind}`,
                        ),
                        number: item.number,
                      }),
                      item.customer,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  <span className="text-[13px] leading-5 text-muted">
                    {[
                      item.ready
                        ? t('documents.ready', {
                            day: dayName(item.day ?? item.createdAt.slice(0, 10), language),
                          })
                        : t('documents.draft'),
                      item.viewedAt ? t('documents.viewed') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                {item.amount !== null ? (
                  <span className="shrink-0 text-[15px] font-medium text-text tabular-nums">
                    {money(item.amount, item.currency, language)}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      {shown ? (
        <OutgoingWindow
          key={shown.id}
          document={shown}
          onClose={() => setOpen(null)}
          onChanged={(next) =>
            setList((items) => items?.map((item) => (item.id === next.id ? next : item)) ?? null)
          }
          onRemoved={() => {
            setOpen(null);
            void load();
          }}
        />
      ) : null}
    </section>
  );
}

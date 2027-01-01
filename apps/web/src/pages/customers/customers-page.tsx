import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { segmentClass, segmentGroupClass } from '@/components/ui/segment';
import { Spinner } from '@/components/ui/spinner';
import {
  CUSTOMER_FILTERS,
  customersApi,
  type CustomerFilter,
  type CustomerPage,
  type CustomerRow,
} from '@/features/customers/api';
import { dealsApi } from '@/features/deals/api';
import { exportsApi } from '@/features/exports/api';
import { isClosed } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { CustomerWindow } from './customer-window';
import { Sums, Tags, lastSeen } from './parts';
import { ImportWindow } from './import-window';

const SEARCH_MS = 300;

/** «Клиенты» (docs/SKILLS_V4.md, 2.7): своя база для бизнеса, у которого CRM нет. */
export function CustomersPage() {
  return (
    <BuilderGate>
      <Customers />
    </BuilderGate>
  );
}

function Customers() {
  const { t, language } = useTranslation();
  const navigate = useNavigate();
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CustomerFilter>('all');
  const [found, setFound] = useState<CustomerPage | null>(null);
  const [page, setPage] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<'new' | 'import' | null>(null);
  /** Ответ на прошлый запрос, пришедший позже нового, не показываем. */
  const asked = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), SEARCH_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const load = useCallback(
    async (next: number) => {
      const turn = (asked.current += 1);
      setBusy(true);
      try {
        const result = await customersApi.list({ q: query, filter, page: next });
        if (asked.current !== turn) return;
        setFound((old) =>
          next > 0 && old
            ? { ...result, customers: [...old.customers, ...result.customers] }
            : result,
        );
        setPage(next);
        setError(null);
      } catch (caught) {
        if (asked.current === turn) setError(caught);
      } finally {
        if (asked.current === turn) setBusy(false);
      }
    },
    [query, filter],
  );
  useEffect(() => {
    void load(0);
  }, [load]);

  if (isClosed(error)) {
    return (
      <Page title={t('customers.title')}>
        <p className="t-lead mt-4">{t('customers.closed')}</p>
      </Page>
    );
  }
  const empty = found?.all === 0;
  const enable = () => {
    setBusy(true);
    dealsApi.settings({ enabled: true }).then(
      () => load(0),
      (caught: unknown) => {
        setError(caught);
        setBusy(false);
      },
    );
  };
  return (
    <Page
      title={t('customers.title')}
      wide
      actions={
        found && !empty ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setOpen('import')}>
              {t('customers.import')}
            </Button>
            <Button onClick={() => setOpen('new')}>{t('customers.add')}</Button>
          </div>
        ) : null
      }
    >
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/customers" />
        </div>
      ) : null}
      {found && !found.auto ? (
        <section
          aria-label={t('customers.auto')}
          className="mt-6 flex flex-col gap-3 rounded-md bg-bar px-4 py-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="text-[16px] leading-6 text-text">{t('customers.autoText')}</p>
          <Button className="shrink-0 self-start" loading={busy} onClick={enable}>
            {t('customers.auto')}
          </Button>
        </section>
      ) : null}
      {!found ? (
        error ? null : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )
      ) : empty ? (
        <Start onImport={() => setOpen('import')} onAdd={() => setOpen('new')} />
      ) : (
        <>
          <div className="mt-6 flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <label className="w-full md:max-w-sm">
              <span className="sr-only">{t('customers.search')}</span>
              <Input
                type="search"
                value={typed}
                maxLength={100}
                placeholder={t('customers.search')}
                onChange={(event) => setTyped(event.target.value)}
              />
            </label>
            <div role="group" aria-label={t('customers.filter')} className={segmentGroupClass}>
              {CUSTOMER_FILTERS.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={filter === item}
                  onClick={() => setFilter(item)}
                  className={segmentClass(filter === item)}
                >
                  {t(`customers.filter.${item}`)}
                </button>
              ))}
            </div>
          </div>
          <p role="status" className="mt-4 text-[15px] text-muted">
            {found.total === 0
              ? t('customers.nothing')
              : query || filter !== 'all'
                ? t('customers.found', { count: found.total })
                : t('customers.count', { count: found.all })}
          </p>
          {found.customers.length > 0 ? (
            <ul aria-label={t('customers.title')} className="bars mt-3 border-t-2 border-text pt-3">
              {found.customers.map((item) => (
                <li key={item.id}>
                  <CustomerLine item={item} />
                </li>
              ))}
            </ul>
          ) : null}
          {found.customers.length < found.total ? (
            <Button
              variant="outline"
              className="mt-5 self-start"
              loading={busy}
              onClick={() => void load(page + 1)}
            >
              {t('customers.more')}
            </Button>
          ) : null}
          <button
            type="button"
            className="mt-10 min-h-11 self-start text-[15px] text-accent underline underline-offset-4"
            onClick={() => void exportsApi.customers(language).catch(setError)}
          >
            {t('customers.export')}
          </button>
        </>
      )}
      {open === 'new' ? (
        <CustomerWindow
          customer={null}
          onClose={() => setOpen(null)}
          onSaved={({ id }) => navigate(`/customers/${id}`)}
        />
      ) : open === 'import' ? (
        <ImportWindow
          onClose={() => setOpen(null)}
          onDone={() => {
            setOpen(null);
            void load(0);
          }}
        />
      ) : null}
    </Page>
  );
}

function CustomerLine({ item }: { item: CustomerRow }) {
  const { t, language } = useTranslation();
  const name = item.name ?? item.phone ?? item.email;
  return (
    <Link
      to={`/customers/${item.id}`}
      className="group grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 px-3 py-3 leading-6 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_11rem] md:items-center"
    >
      <span className="min-w-0">
        <span className="block truncate text-[16px] font-semibold text-text group-hover:text-accent">
          {name}
        </span>
        <span className="block truncate text-[15px] text-muted">
          {[
            item.name ? (item.phone ?? item.email) : null,
            item.deals > 0 ? lastSeen(item.lastAt, language, t) : null,
          ]
            .filter(Boolean)
            .join(', ')}
        </span>
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 max-md:order-3 max-md:col-span-2">
        {item.openDeals > 0 ? (
          <span className="text-[15px] font-medium text-accent">
            {t('customers.inWork', { count: item.openDeals })}
          </span>
        ) : null}
        <Tags tags={item.tags} />
      </span>
      <span className="text-right">
        <Sums sums={item.bought} className="text-[16px] font-semibold" />
        {item.owes.length > 0 ? (
          <span className="block text-[15px] text-danger">
            {t('customers.owes')} <Sums sums={item.owes} inline />
          </span>
        ) : null}
      </span>
    </Link>
  );
}

/** База пуста: откуда взять клиентов. */
function Start({ onImport, onAdd }: { onImport: () => void; onAdd: () => void }) {
  const { t } = useTranslation();
  return (
    <section aria-label={t('customers.start')} className="panel mt-8 max-w-[44rem]">
      <h2 className="t-section">{t('customers.start')}</h2>
      <p className={cn('mt-2 text-[16px] leading-6 text-muted')}>{t('customers.startText')}</p>
      <div className="mt-5 flex flex-wrap gap-3">
        <Button size="lg" onClick={onImport}>
          {t('customers.startImport')}
        </Button>
        <Button size="lg" variant="outline" onClick={onAdd}>
          {t('customers.add')}
        </Button>
      </div>
      <p className="mt-4 text-[15px] leading-6 text-muted">{t('customers.startFiles')}</p>
    </section>
  );
}

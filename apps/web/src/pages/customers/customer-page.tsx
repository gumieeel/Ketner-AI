import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { customersApi, type CustomerCard } from '@/features/customers/api';
import { dealsApi, type Currency, type Deal } from '@/features/deals/api';
import { DiscoveryApiError } from '@/features/discovery/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { formatDateTime } from '@/lib/format-date';
import { safeHref } from '@/lib/safe-url';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { DealWindow } from '@/pages/sales/deal-window';
import { EraseCustomer } from '@/pages/sales/erase-customer';
import { dayName, money, today } from '@/pages/sales/format';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { CustomerWindow } from './customer-window';
import { Sums, Tags } from './parts';

/** Карточка клиента: кто это, сколько купил и что с ним было. */
export function CustomerPage() {
  const { id = '' } = useParams();
  return (
    <BuilderGate>
      <Card key={id} id={id} />
    </BuilderGate>
  );
}

const APP = { whatsapp: 'WhatsApp', telegram: 'Telegram' } as const;
const LINK =
  'inline-flex min-h-11 items-center text-[16px] text-accent underline underline-offset-4';

function Card({ id }: { id: string }) {
  const { t, language } = useTranslation();
  const navigate = useNavigate();
  const [card, setCard] = useState<CustomerCard | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState(false);
  const [deal, setDeal] = useState<Deal | 'new' | null>(null);
  const [currency, setCurrency] = useState<Currency>('KZT');

  const load = useCallback(async () => {
    try {
      setCard(await customersApi.get(id));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const back = { to: '/customers', label: t('customers.title') };
  if (!card) {
    const gone = error instanceof DiscoveryApiError && error.status === 404;
    return (
      <Page title={gone ? t('customers.gone') : t('customers.card')} back={back}>
        {gone ? null : error ? (
          <div className="mt-6">
            <ErrorNotice error={error} redirect={`/customers/${id}`} />
          </div>
        ) : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )}
      </Page>
    );
  }
  const { customer, bought, owes, links, deals, documents, payments, visits } = card;
  const openNew = () => {
    // Валюта новой сделки — та, в которой бизнес считает.
    dealsApi.board().then(
      (board) => {
        setCurrency(board.currency);
        setDeal('new');
      },
      () => setDeal('new'),
    );
  };
  const refresh = () => {
    setDeal(null);
    void load();
  };
  return (
    <Page
      title={customer.name ?? customer.phone ?? customer.email}
      back={back}
      actions={
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setEditing(true)}>
            {t('customers.change')}
          </Button>
          <Button onClick={openNew}>{t('customers.newDeal')}</Button>
        </div>
      }
    >
      <div className="mt-2 flex flex-wrap items-center gap-x-6">
        {customer.phone ? (
          <a href={`tel:${customer.phone.replace(/[^\d+]/gu, '')}`} className={LINK}>
            {customer.phone}
          </a>
        ) : null}
        {links.map(({ app, url }) => (
          <a key={app} href={safeHref(url)} target="_blank" rel="noreferrer" className={LINK}>
            {APP[app]}
          </a>
        ))}
        {customer.email ? (
          <a href={`mailto:${customer.email}`} className={LINK}>
            {customer.email}
          </a>
        ) : null}
      </div>
      {customer.tags.length > 0 ? (
        <p className="mt-2 flex flex-wrap gap-1.5">
          <Tags tags={customer.tags} />
        </p>
      ) : null}

      <dl className="mt-7 flex flex-wrap gap-x-12 gap-y-5">
        <Figure label={t('customers.bought')}>
          {bought.length > 0 ? <Sums sums={bought} /> : '0'}
        </Figure>
        {owes.length > 0 ? (
          <Figure label={t('customers.debt')} tone="text-danger">
            <Sums sums={owes} />
          </Figure>
        ) : null}
        <Figure label={t('customers.deals')}>{deals.length}</Figure>
      </dl>

      {customer.note ? (
        <Block title={t('customers.field.note')}>
          <p className="max-w-[44rem] text-[16px] leading-6 break-words whitespace-pre-wrap">
            {customer.note}
          </p>
        </Block>
      ) : null}

      <Block title={t('sales.title')}>
        {deals.length === 0 ? (
          <p className="text-[16px] leading-6 text-muted">{t('customers.noDeals')}</p>
        ) : (
          <ul className="bars">
            {deals.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setDeal(item)}
                  className="group grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-3 py-3 text-left leading-6"
                >
                  <span className="min-w-0 text-[16px] font-semibold break-words group-hover:text-accent">
                    {item.title}
                  </span>
                  <span className="text-[16px] font-semibold tabular-nums">
                    {item.amount !== null && item.currency
                      ? money(item.amount, item.currency, language)
                      : ''}
                  </span>
                  <span className="col-span-2 text-[15px] text-muted">
                    {t(`sales.stage.${item.stage}`)}, {formatDateTime(item.stageAt, language)}
                    {item.nextStep ? (
                      <span
                        className={cn(
                          'block text-text',
                          item.nextStepOn !== null && item.nextStepOn < today() && 'text-danger',
                        )}
                      >
                        {item.nextStep}
                        {item.nextStepOn ? `, ${dayName(item.nextStepOn, language)}` : ''}
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Block>

      {visits.length > 0 ? (
        <Block title={t('customers.visits')}>
          <Rows
            rows={visits.map((visit) => ({
              key: visit.id,
              when: formatDateTime(visit.startsAt, language),
              what: visit.service,
              side: t(`customers.visit.${visit.status}`),
            }))}
          />
        </Block>
      ) : null}
      {documents.length > 0 ? (
        <Block
          title={t('documents.title')}
          link={{ to: '/documents', label: t('customers.toDocuments') }}
        >
          <Rows
            rows={documents.map((item) => ({
              key: item.id,
              when: dayName(item.createdAt.slice(0, 10), language),
              what: `${t(`documents.kind.${item.kind}` as TranslationKey)} № ${item.number}`,
              side:
                item.amount !== null && item.currency
                  ? money(item.amount, item.currency, language)
                  : '',
            }))}
          />
        </Block>
      ) : null}
      {payments.length > 0 ? (
        <Block title={t('customers.payments')}>
          <Rows
            rows={payments.map((item) => ({
              key: item.id,
              when: dayName(item.occurredOn, language),
              what: item.note ?? '',
              side: money(item.amount, item.currency, language),
            }))}
          />
        </Block>
      ) : null}

      <div className="mt-12">
        <EraseCustomer
          about="customer"
          erase={() => customersApi.erase(customer.id)}
          onErased={() => navigate('/customers', { replace: true })}
        />
      </div>

      {editing ? (
        <CustomerWindow
          customer={customer}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void load();
          }}
        />
      ) : null}
      {deal ? (
        <DealWindow
          deal={deal === 'new' ? null : deal}
          currency={currency}
          customer={customer}
          onClose={() => setDeal(null)}
          onSaved={refresh}
        />
      ) : null}
    </Page>
  );
}

function Figure({ label, tone, children }: { label: string; tone?: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-[15px] text-muted">{label}</dt>
      <dd className={cn('t-figure mt-0.5', tone)}>{children}</dd>
    </div>
  );
}

function Block({
  title,
  link,
  children,
}: {
  title: string;
  link?: { to: string; label: string };
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="panel mt-10">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className="t-section">{title}</h2>
        {link ? (
          <Link to={link.to} className="text-[15px] text-accent underline underline-offset-4">
            {link.label}
          </Link>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Rows({
  rows,
}: {
  rows: ReadonlyArray<{ key: string; when: string; what: string; side: string }>;
}) {
  return (
    <ul className="ruled text-[16px] leading-6">
      {rows.map(({ key, when, what, side }) => (
        <li
          key={key}
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-2.5 sm:grid-cols-[9rem_minmax(0,1fr)_auto]"
        >
          <span className="text-muted max-sm:order-3 max-sm:col-span-2">{when}</span>
          <span className="min-w-0 break-words">{what}</span>
          <span className="text-right tabular-nums">{side}</span>
        </li>
      ))}
    </ul>
  );
}

import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { TrialPanel, TrialTab } from '@/components/billing-trial';
import { useTrial } from '@/features/billing/trial';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Spinner } from '@/components/ui/spinner';
import {
  fetchInbox,
  listAutomations,
  type InboxItem,
  type InboxView,
  type SolutionView,
} from '@/features/builder/api';
import { dealsApi, type Deal } from '@/features/deals/api';
import { ledgerApi, type Ledger } from '@/features/ledger/api';
import { scenariosApi, type ScenarioAction } from '@/features/scenarios/api';
import { tourSeen, useTour } from '@/features/tour/store';
import { useAuth } from '@/features/auth/auth-store';
import { waitingCount } from '@/features/workspace/store';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { dateGroupOf, pluralForm } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { dayName, money, today } from '@/pages/sales/format';
import { ACTION_NAME, actionLines } from '@/pages/scenarios/parts';
import { BuilderGate } from '@/pages/solutions/shared';

/** Сколько строк показываем: «Сегодня» — короткий лист, остальное в разделах. */
const WAITING_SHOWN = 5;
const DEALS_SHOWN = 5;
const ACTIONS_SHOWN = 12;

/**
 * «Сегодня» — первый экран кабинета. Слева то, что решает человек: что ждёт, кому написать, деньги.
 * Справа — распечатка того, что агент сделал сам. Раздел, который аккаунту не открыт или не
 * ответил, не показывается: остальной экран от него не зависит.
 */
export function TodayPage() {
  return (
    <BuilderGate>
      <Today />
    </BuilderGate>
  );
}

const silent = () => undefined;

function Today() {
  const { t, language } = useTranslation();
  const [inbox, setInbox] = useState<InboxView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [agents, setAgents] = useState<SolutionView[] | null>(null);
  const [actions, setActions] = useState<ScenarioAction[] | null>(null);
  const [deals, setDeals] = useState<Deal[]>([]);
  /** `false` — умения открыты, но сделки Ketner ещё не ведёт. */
  const [selling, setSelling] = useState<boolean | null>(null);
  const [ledger, setLedger] = useState<Ledger | null>(null);

  useEffect(() => {
    let live = true;
    const take =
      <T,>(set: (value: T) => void) =>
      (value: T) => {
        if (live) set(value);
      };
    fetchInbox().then(take(setInbox), take(setError));
    listAutomations().then(
      take((page) => setAgents(page.solutions ?? [])),
      silent,
    );
    scenariosApi.journal({}).then(
      take((page) => setActions(page.actions ?? [])),
      silent,
    );
    dealsApi.board().then(
      take((board) => {
        setDeals(board.enabled ? board.deals : []);
        setSelling(board.enabled);
      }),
      silent,
    );
    ledgerApi.list('month').then(take(setLedger), silent);
    return () => {
      live = false;
    };
  }, []);

  const day = new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'ru-RU', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date());

  return (
    <div className="xl:grid xl:min-h-dvh xl:grid-cols-[minmax(0,1fr)_28rem]">
      <section
        aria-labelledby="page-title"
        className="page flex max-w-[56rem] min-w-0 flex-col gap-10"
      >
        <div>
          <h1 id="page-title" className="t-page">
            {t('today.title')}
          </h1>
          <p className="mt-1 text-[17px] text-muted">{day}</p>
        </div>

        <TourOffer />

        {agents?.length === 0 ? <FirstSteps /> : null}
        <TrialToday />

        {error ? (
          <ErrorNotice error={error} redirect="/today" />
        ) : inbox ? (
          agents?.length === 0 && inbox.items.length === 0 ? null : (
            <Waiting inbox={inbox} />
          )
        ) : (
          <p className="flex items-center gap-2 text-[15px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )}

        {selling === false && agents && agents.length > 0 ? <OwnCrm /> : null}
        <WhoToWrite deals={deals} />
        {ledger ? <MonthMoney ledger={ledger} /> : null}
      </section>

      {agents && agents.length > 0 ? <DoneByKetner agents={agents} actions={actions} /> : null}
    </div>
  );
}

/** Раздел листа: линейка, заголовок и ссылка на весь список справа. */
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
    <section aria-label={title} className="panel">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="t-title">{title}</h2>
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

/** Одна строка карточки «Входящих»: кто и о чём. Слова клиента — только текстом. */
function summaryOf(item: InboxItem): { who: string; text: string } {
  switch (item.kind) {
    case 'draft':
    case 'followup':
      return { who: item.solutionName, text: item.question };
    case 'booking':
      return { who: item.customerName, text: item.serviceName };
    case 'reply':
      return { who: item.solutionName, text: item.lastMessage };
    case 'lead':
      return { who: item.name || item.contact, text: item.question || item.contact };
    case 'mail':
      return {
        who: item.fromName ?? item.fromAddress,
        text: item.subject ?? item.summary ?? '',
      };
  }
}

function Waiting({ inbox }: { inbox: InboxView }) {
  const { t } = useTranslation();
  const count = waitingCount(inbox);
  return (
    <Block
      title={count > 0 ? `${t('today.waiting')}: ${count}` : t('today.waiting')}
      {...(count > 0 ? { link: { to: '/inbox', label: t('today.waiting.all') } } : {})}
    >
      {inbox.items.length === 0 ? (
        <p className="text-[16px] leading-6 text-muted">{t('today.waiting.none')}</p>
      ) : (
        <ul className="bars">
          {inbox.items.slice(0, WAITING_SHOWN).map((item, at) => {
            const { who, text } = summaryOf(item);
            return (
              <li key={at}>
                <Link
                  to="/inbox"
                  className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-3 py-2.5 leading-6 hover:text-accent sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto]"
                >
                  <span className="truncate text-[16px] font-semibold">{who}</span>
                  <span className="truncate text-[16px] max-sm:order-3 max-sm:col-span-2">
                    {text}
                  </span>
                  <span className="text-[15px] font-medium text-accent">
                    {t(`inbox.kind.${item.kind}` as TranslationKey)}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Block>
  );
}

/** Обзор кабинета предлагаем один раз: посмотрел или отказался — больше не спрашиваем. */
function TourOffer() {
  const { t } = useTranslation();
  const userId = useAuth((state) => state.user?.id);
  const { open, seen, start, finish } = useTour();
  if (!userId || open || tourSeen(seen, userId)) return null;
  return (
    <section
      aria-labelledby="tour-offer"
      className="flex flex-col gap-4 rounded-md bg-bar p-5 md:flex-row md:items-center md:justify-between"
    >
      <div>
        <h2 id="tour-offer" className="text-[20px] leading-7 font-semibold">
          {t('tour.offer.title')}
        </h2>
        <p className="mt-0.5 text-[16px] leading-6">{t('tour.offer.text')}</p>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button onClick={start}>{t('tour.offer.start')}</Button>
        <Button variant="ghost" onClick={() => finish(userId)}>
          {t('tour.offer.skip')}
        </Button>
      </div>
    </section>
  );
}

/** За сколько дней до конца пробного периода о нём говорить во весь голос. */
const TRIAL_LOUD_DAYS = 3;

/**
 * Пробный период: предложить, предупредить о конце. Пока времени много, хватает строки: на компьютере
 * она в меню, на телефоне — здесь.
 */
function TrialToday() {
  const trial = useTrial()?.trial;
  return trial?.state === 'active' && trial.daysLeft > TRIAL_LOUD_DAYS ? (
    <TrialTab className="self-start text-[15px] text-accent underline underline-offset-4 lg:hidden" />
  ) : (
    <TrialPanel from="/today" />
  );
}

/** CRM у бизнеса нет: Ketner заводит её сам, одним нажатием. */
function OwnCrm() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const start = () => {
    setBusy(true);
    setError(null);
    dealsApi.settings({ enabled: true }).then(
      () => navigate('/customers'),
      (caught: unknown) => {
        setError(caught);
        setBusy(false);
      },
    );
  };
  return (
    <Block title={t('today.crm')}>
      <p className="max-w-[44rem] text-[16px] leading-6">{t('today.crm.text')}</p>
      {error ? (
        <div className="mt-4">
          <ErrorNotice error={error} redirect="/today" />
        </div>
      ) : null}
      <Button size="lg" className="mt-4" loading={busy} onClick={start}>
        {t('today.crm.start')}
      </Button>
      <p className="mt-3 text-[15px] leading-6 text-muted">{t('today.crm.have')}</p>
    </Block>
  );
}

/** Сделки, у которых следующий шаг — сегодня или уже просрочен. */
function WhoToWrite({ deals }: { deals: readonly Deal[] }) {
  const { t, language } = useTranslation();
  const now = today();
  const due = deals
    .filter(
      ({ stage, nextStepOn }) =>
        stage !== 'won' && stage !== 'lost' && nextStepOn !== null && nextStepOn <= now,
    )
    .sort((a, b) => a.nextStepOn!.localeCompare(b.nextStepOn!));
  if (due.length === 0) return null;
  return (
    <Block title={t('today.write')} link={{ to: '/sales', label: t('today.write.all') }}>
      <ul className="bars">
        {due.slice(0, DEALS_SHOWN).map((deal) => (
          <li
            key={deal.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 px-3 py-2.5 leading-6 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto]"
          >
            <span className="text-[16px] font-semibold break-words">
              {deal.customerName ?? deal.title}
            </span>
            <span className="min-w-0 text-[16px] break-words max-sm:order-3 max-sm:col-span-2">
              {deal.nextStep ?? deal.title}
              <span className={cn('ml-2', deal.nextStepOn! < now ? 'text-danger' : 'text-muted')}>
                {deal.nextStepOn! < now
                  ? t('today.write.late', { day: dayName(deal.nextStepOn!, language) })
                  : t('today.write.today')}
              </span>
            </span>
            <span className="text-[16px] font-semibold tabular-nums">
              {deal.amount !== null && deal.currency
                ? money(deal.amount, deal.currency, language)
                : ''}
            </span>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function MonthMoney({ ledger }: { ledger: Ledger }) {
  const { t, language } = useTranslation();
  const total =
    ledger.totals.find(({ currency }) => currency === ledger.currency) ?? ledger.totals[0];
  return (
    <Block title={t('today.money')} link={{ to: '/money', label: t('today.money.all') }}>
      {total ? (
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-3">
          {(['income', 'expense', 'profit'] as const).map((item) => (
            <div key={item}>
              <dt className="text-[15px] text-muted">{t(`money.${item}`)}</dt>
              <dd
                className={cn(
                  't-figure mt-1',
                  item === 'income' && 'text-success',
                  item === 'profit' && total.profit < 0 && 'text-danger',
                )}
              >
                {money(total[item], total.currency, language)}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-[16px] leading-6 text-muted">{t('today.money.none')}</p>
      )}
    </Block>
  );
}

/** Распечатка: счёт за день по каждому агенту и действия сценариев со временем. */
function DoneByKetner({
  agents,
  actions,
}: {
  agents: readonly SolutionView[];
  actions: readonly ScenarioAction[] | null;
}) {
  const { t, language } = useTranslation();
  const counted = (key: 'replies' | 'leads', count: number) =>
    t(`today.done.${key}.${pluralForm(count, language)}` as TranslationKey, { count });
  const active = agents.filter(({ today: day }) => day && day.replies + day.newLeads > 0);
  const done = (actions ?? [])
    .filter(
      ({ status, trial, createdAt }) =>
        status === 'done' && !trial && dateGroupOf(createdAt) === 'today',
    )
    .slice(0, ACTIONS_SHOWN);
  const time = (iso: string) =>
    new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));

  return (
    <aside
      aria-label={t('today.done')}
      className="bg-desk px-4 pb-10 sm:px-8 xl:sticky xl:top-0 xl:h-dvh xl:overflow-y-auto xl:px-7 xl:pb-0"
    >
      <div className="printout flex flex-col xl:min-h-full">
        <h2 className="t-title px-3 pt-10 pb-4">{t('today.done')}</h2>
        {active.length === 0 && done.length === 0 ? (
          <p className="px-3 pb-8 text-[16px] leading-6 text-muted">{t('today.done.none')}</p>
        ) : (
          <ul className="bars text-[16px] leading-6">
            {active.map((agent) => (
              <li key={agent.id} className="px-3 py-2.5">
                <p className="font-semibold break-words">{agent.name}</p>
                {agent.today!.replies > 0 ? (
                  <p>{counted('replies', agent.today!.replies)}</p>
                ) : null}
                {agent.today!.newLeads > 0 ? (
                  <p>{counted('leads', agent.today!.newLeads)}</p>
                ) : null}
              </li>
            ))}
            {done.map((action) => (
              <li
                key={action.id}
                className="grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-3 px-3 py-2.5"
              >
                <span className="text-muted tabular-nums">{time(action.createdAt)}</span>
                <span className="min-w-0 break-words">
                  {t(ACTION_NAME[action.action] ?? 'scenarios.action.other', {
                    crm: action.details.crm === 'bitrix24' ? 'Bitrix24' : 'amoCRM',
                  })}
                  <span className="block truncate text-muted">
                    {actionLines(action, t)[0] ?? ''}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {done.length > 0 ? (
          <Link
            to="/scenarios/journal"
            className="px-3 pt-4 pb-8 text-[15px] text-accent underline underline-offset-4"
          >
            {t('today.done.journal')}
          </Link>
        ) : (
          <div className="h-8 shrink-0" />
        )}
        <div aria-hidden="true" className="printout-blank flex-1 max-xl:hidden" />
      </div>
    </aside>
  );
}

/** Агентов ещё нет: три шага по порядку, одна главная кнопка. */
function FirstSteps() {
  const { t } = useTranslation();
  return (
    <Block title={t('today.start')}>
      <ol className="ruled flex flex-col">
        {(['tell', 'agent', 'telegram'] as const).map((step, index) => (
          <li key={step} className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-3 py-4 first:pt-1">
            <span aria-hidden="true" className="t-figure text-[36px] text-success">
              {index + 1}
            </span>
            <div>
              <h3 className="text-[18px] leading-6 font-semibold">{t(`today.start.${step}`)}</h3>
              <p className="mt-0.5 text-[16px] leading-6 text-muted">
                {t(`today.start.${step}Text`)}
              </p>
            </div>
          </li>
        ))}
      </ol>
      <div className="mt-4 flex flex-wrap gap-3">
        <Link to="/" className={buttonClasses({ variant: 'primary', size: 'lg' })}>
          {t('today.start.button')}
        </Link>
        <Link to="/solutions/new" className={buttonClasses({ variant: 'outline', size: 'lg' })}>
          {t('today.start.starter')}
        </Link>
      </div>
    </Block>
  );
}

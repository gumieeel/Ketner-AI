import { useCallback, useEffect, useState, type DragEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Fold } from '@/components/ui/fold';
import { segmentClass, segmentGroupClass } from '@/components/ui/segment';
import { Spinner } from '@/components/ui/spinner';
import { DEAL_STAGES, dealsApi, type Board, type Deal, type DealStage } from '@/features/deals/api';
import { isClosed } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { CrmCard } from './crm-card';
import { ExportCard } from './export-card';
import { PlanNote } from './plan-note';
import { ReviewsCard } from './reviews-card';
import { TotalsCard } from './totals-card';
import { WinbackCard } from './winback-card';
import { DealWindow } from './deal-window';
import { dayName, money, today } from './format';

const REFRESH_MS = 5_000;

/** «Продажи» (docs/SKILLS_V4.md, 2.1): кто на каком этапе и на какую сумму. */
export function SalesPage() {
  return (
    <BuilderGate>
      <Sales />
    </BuilderGate>
  );
}

function Sales() {
  const { t, language } = useTranslation();
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ deal: Deal | null; stage?: DealStage } | null>(null);
  /** Какой этап показан на телефоне. */
  const [shown, setShown] = useState<DealStage>('new');
  const [over, setOver] = useState<DealStage | null>(null);

  const take = useCallback(async (request: () => Promise<Board>) => {
    try {
      setBoard(await request());
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);
  useEffect(() => {
    void take(dealsApi.board);
  }, [take]);
  // Первый раз прошлое раскладывается до минуты: ждём сами, владелец страницу не обновляет.
  const waiting = board?.enabled === true && !board.ready;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void take(dealsApi.board), REFRESH_MS);
    return () => clearInterval(timer);
  }, [waiting, take]);

  if (isClosed(error)) {
    return (
      <Page title={t('sales.title')}>
        <p className="t-lead mt-4">{t('sales.closed')}</p>
      </Page>
    );
  }
  const save = (input: Parameters<typeof dealsApi.settings>[0]) => {
    setBusy(true);
    void take(() => dealsApi.settings(input)).finally(() => setBusy(false));
  };
  const notice = error ? (
    <div className="mt-6">
      <ErrorNotice error={error} redirect="/sales" />
    </div>
  ) : null;
  if (!board?.enabled) {
    return (
      <Page title={t('sales.title')}>
        <p className="t-lead mt-4">{t('sales.lead')}</p>
        {notice}
        {board ? (
          <>
            <p className="mt-4 text-[15px] leading-6 text-muted">{t('sales.about')}</p>
            <Button
              className="mt-6 self-start"
              loading={busy}
              onClick={() => save({ enabled: true })}
            >
              {t('sales.enable')}
            </Button>
          </>
        ) : error ? null : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )}
      </Page>
    );
  }

  const drop = (stage: DealStage) => (event: DragEvent) => {
    event.preventDefault();
    setOver(null);
    const deal = board.deals.find(({ id }) => id === event.dataTransfer.getData('text/plain'));
    if (!deal || deal.stage === stage) return;
    // «Не купили» без причины в итогах ничего не объяснит, а с «Оплачено» приходят деньги: спросим.
    if (stage === 'lost' || (stage === 'won' && deal.amount !== null)) {
      setOpen({ deal, stage });
      return;
    }
    void take(async () => {
      await dealsApi.change(deal.id, { version: deal.version, stage });
      return dealsApi.board();
    });
  };
  const totalOf = (stage: DealStage) => board.totals.filter((total) => total.stage === stage);
  const countOf = (stage: DealStage) => totalOf(stage).reduce((sum, { count }) => sum + count, 0);
  const all = board.totals.reduce((sum, { count }) => sum + count, 0);

  return (
    <Page
      title={t('sales.title')}
      wide="board"
      actions={
        <Button size="sm" onClick={() => setOpen({ deal: null })}>
          {t('sales.add')}
        </Button>
      }
    >
      {notice}
      <PlanNote about="deals" stamp={board} />
      {waiting ? (
        <p className="mt-6 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('sales.sorting')}
        </p>
      ) : all === 0 ? (
        <p className="mt-6 text-[15px] leading-6 text-muted">{t('sales.empty')}</p>
      ) : null}

      <div
        role="group"
        aria-label={t('sales.field.stage')}
        className={cn(segmentGroupClass, 'mt-5 border-b-0 lg:hidden')}
      >
        {DEAL_STAGES.map((stage) => (
          <button
            key={stage}
            type="button"
            aria-pressed={shown === stage}
            onClick={() => setShown(stage)}
            className={segmentClass(shown === stage)}
          >
            {t(`sales.stage.${stage}`)} {countOf(stage)}
          </button>
        ))}
      </div>

      <div className="mt-6 grid gap-x-4 lg:mt-8 lg:grid-cols-6">
        {DEAL_STAGES.map((stage) => (
          <section
            key={stage}
            aria-label={t(`sales.stage.${stage}`)}
            onDragOver={(event) => {
              event.preventDefault();
              setOver(stage);
            }}
            onDragLeave={() => setOver(null)}
            onDrop={drop(stage)}
            className={cn(
              'flex min-w-0 flex-col lg:min-h-72 lg:border-t-2',
              over === stage ? 'lg:border-accent lg:bg-accent-soft' : 'lg:border-text',
              shown !== stage && 'max-lg:hidden',
            )}
          >
            <header className="pb-3 lg:min-h-[4.75rem] lg:pt-2.5">
              <h2 className="flex items-baseline justify-between gap-2 text-[15px] font-semibold text-text max-lg:sr-only">
                {t(`sales.stage.${stage}`)}{' '}
                <span className="font-normal text-muted tabular-nums">{countOf(stage)}</span>
              </h2>
              {totalOf(stage).flatMap(({ currency, amount }) =>
                currency
                  ? [
                      <p key={currency} className="t-section tabular-nums">
                        {money(amount, currency, language)}
                      </p>,
                    ]
                  : [],
              )}
            </header>
            <ul className="ruled flex flex-col border-t border-rule empty:hidden">
              {board.deals
                .filter((deal) => deal.stage === stage)
                .map((deal) => (
                  <li key={deal.id}>
                    <DealCard deal={deal} onOpen={() => setOpen({ deal })} />
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
      {all > board.deals.length ? (
        <p className="mt-4 text-[14px] text-muted">
          {t('sales.cut', { shown: board.deals.length, all })}
        </p>
      ) : null}

      <TotalsCard board={board} />
      <Fold title={t('sales.setup')} hint={t('sales.setup.hint')} className="mt-12">
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            className="mt-1 size-4"
            checked={board.digest}
            disabled={busy}
            onChange={(event) => save({ digest: event.target.checked })}
          />
          <span className="flex flex-col gap-1">
            <span className="text-[15px] text-text">{t('sales.digest')}</span>
            <span className="text-[14px] leading-5 text-muted">{t('sales.digestHint')}</span>
          </span>
        </label>
        <WinbackCard digest={board.digest} />
        <ReviewsCard />
        <CrmCard />
        <ExportCard what="deals" />
        <p className="mt-4 text-[14px] leading-5 text-muted">
          {t('sales.closedNote')}{' '}
          <button
            type="button"
            disabled={busy}
            onClick={() => save({ enabled: false })}
            className="underline underline-offset-4 hover:text-text"
          >
            {t('sales.disable')}
          </button>
        </p>
      </Fold>
      {open ? (
        <DealWindow
          key={open.deal?.id ?? 'new'}
          deal={open.deal}
          stage={open.stage}
          currency={board.currency}
          onClose={() => {
            setOpen(null);
            // Окно могло закрыться после отказа «уже изменили»: показываем то, что есть сейчас.
            void take(dealsApi.board);
          }}
          onSaved={() => {
            setOpen(null);
            void take(dealsApi.board);
          }}
        />
      ) : null}
    </Page>
  );
}

function DealCard({ deal, onOpen }: { deal: Deal; onOpen: () => void }) {
  const { t, language } = useTranslation();
  const late = deal.nextStepOn !== null && deal.nextStepOn < today();
  return (
    <button
      type="button"
      draggable
      onDragStart={(event) => event.dataTransfer.setData('text/plain', deal.id)}
      onClick={onOpen}
      className="-mx-2 flex flex-col gap-1 w-[calc(100%+1rem)] px-2 py-3 text-left hover:bg-bar"
    >
      {deal.customerName ? (
        <span className="text-[15px] leading-5 font-semibold break-words text-text">
          {deal.customerName}
        </span>
      ) : null}
      <span className="text-[15px] leading-5 break-words text-text">{deal.title}</span>
      {deal.amount !== null && deal.currency ? (
        <span className="font-display text-[22px] leading-7 font-bold text-text tabular-nums">
          {money(deal.amount, deal.currency, language)}
        </span>
      ) : null}
      {deal.stage === 'lost' && deal.lostReason ? (
        <span className="text-[14px] text-muted">{t(`sales.lost.${deal.lostReason}`)}</span>
      ) : null}
      {deal.nextStep && deal.stage !== 'won' && deal.stage !== 'lost' ? (
        <span
          className={cn('text-[14px] leading-5 break-words', late ? 'text-danger' : 'text-muted')}
        >
          {deal.nextStep}
          {deal.nextStepOn ? `, ${dayName(deal.nextStepOn, language)}` : ''}
        </span>
      ) : null}
      {/* «Добавлена вами» ничего не говорит: источник важен, когда сделку завёл агент. */}
      {deal.source === 'manual' ? null : (
        <span className="text-[14px] text-subtle">{t(`sales.source.${deal.source}`)}</span>
      )}
    </button>
  );
}

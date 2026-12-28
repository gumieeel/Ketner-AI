import { useCallback, useEffect, useState, type DragEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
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
    // «Не купили» без причины в итогах ничего не объяснит: спросим.
    if (stage === 'lost') {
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
        className="mt-6 flex flex-wrap gap-2 lg:hidden"
      >
        {DEAL_STAGES.map((stage) => (
          <button
            key={stage}
            type="button"
            aria-pressed={shown === stage}
            onClick={() => setShown(stage)}
            className={cn(
              'min-h-11 rounded-full border px-4 text-[14px]',
              shown === stage
                ? 'border-stroke-strong bg-surface-3 text-text'
                : 'border-stroke text-muted',
            )}
          >
            {t(`sales.stage.${stage}`)} {countOf(stage)}
          </button>
        ))}
      </div>

      <div className="mt-6 grid gap-3 lg:grid-cols-6">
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
              'flex min-w-0 flex-col gap-2 rounded-2xl lg:min-h-60 lg:border lg:p-2',
              over === stage ? 'lg:border-stroke-strong lg:bg-surface-2' : 'lg:border-stroke',
              shown !== stage && 'max-lg:hidden',
            )}
          >
            <header className="px-1 pt-1">
              <h2 className="text-[14px] font-medium text-text">
                {t(`sales.stage.${stage}`)}{' '}
                <span className="font-normal text-muted">{countOf(stage)}</span>
              </h2>
              {totalOf(stage).flatMap(({ currency, amount }) =>
                currency
                  ? [
                      <p key={currency} className="text-[13px] text-muted tabular-nums">
                        {money(amount, currency, language)}
                      </p>,
                    ]
                  : [],
              )}
            </header>
            <ul className="flex flex-col gap-2">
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
      <CrmCard />
      <WinbackCard digest={board.digest} />
      <ReviewsCard />
      <ExportCard what="deals" />
      <label className="mt-8 flex items-start gap-3">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--accent)]"
          checked={board.digest}
          disabled={busy}
          onChange={(event) => save({ digest: event.target.checked })}
        />
        <span className="flex flex-col gap-1">
          <span className="text-[15px] text-text">{t('sales.digest')}</span>
          <span className="text-[13px] leading-5 text-muted">{t('sales.digestHint')}</span>
        </span>
      </label>
      <p className="mt-4 text-[13px] leading-5 text-muted">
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
      className="flex w-full flex-col gap-1 rounded-xl border border-stroke bg-surface px-3 py-3 text-left hover:border-stroke-strong hover:bg-surface-2"
    >
      {deal.customerName ? (
        <span className="text-[13px] break-words text-muted">{deal.customerName}</span>
      ) : null}
      <span className="text-[15px] leading-5 break-words text-text">{deal.title}</span>
      {deal.amount !== null && deal.currency ? (
        <span className="text-[14px] font-medium text-text tabular-nums">
          {money(deal.amount, deal.currency, language)}
        </span>
      ) : null}
      {deal.stage === 'lost' && deal.lostReason ? (
        <span className="text-[13px] text-muted">{t(`sales.lost.${deal.lostReason}`)}</span>
      ) : null}
      {deal.nextStep && deal.stage !== 'won' && deal.stage !== 'lost' ? (
        <span className={cn('text-[13px] break-words', late ? 'text-danger' : 'text-muted')}>
          {deal.nextStep}
          {deal.nextStepOn ? ` · ${dayName(deal.nextStepOn, language)}` : ''}
        </span>
      ) : null}
      <span className="text-[12px] text-subtle">{t(`sales.source.${deal.source}`)}</span>
    </button>
  );
}

/** Вход с «Моих автоматизаций»: пока умения не открыты аккаунту — ничего. */
export function SkillLinks() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    dealsApi.board().then(
      () => setOpen(true),
      () => undefined,
    );
  }, []);
  if (!open) return null;
  return (
    <div className="mt-6 grid gap-3 sm:grid-cols-2">
      {(['sales', 'money', 'stock', 'staff'] as const).map((skill) => (
        <Link
          key={skill}
          to={`/${skill}`}
          className="block rounded-2xl border border-stroke bg-surface px-4 py-3 hover:border-stroke-strong hover:bg-surface-2 sm:px-5"
        >
          <span className="text-[16px] font-medium text-text">{t(`${skill}.title`)}</span>
          <span className="mt-1 block text-[14px] leading-6 text-muted">{t(`${skill}.link`)}</span>
        </Link>
      ))}
    </div>
  );
}

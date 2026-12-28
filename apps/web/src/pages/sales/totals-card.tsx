import { useEffect, useState } from 'react';
import {
  TOTAL_PERIODS,
  dealsApi,
  type Board,
  type SalesTotals,
  type TotalPeriod,
} from '@/features/deals/api';
import { useTranslation } from '@/i18n';
import { dayName, money, selectClass } from './format';

const STEPS = ['leads', 'offered', 'agreed', 'won'] as const;

/** «Итоги продаж» (docs/SKILLS_V4.md, 2.6): сколько заявок, докуда дошли и где теряем. */
export function TotalsCard({ board }: { board: Board }) {
  const { t, language } = useTranslation();
  const [period, setPeriod] = useState<TotalPeriod>('week');
  const [totals, setTotals] = useState<SalesTotals | null>(null);
  const [failed, setFailed] = useState(false);
  // Доска обновилась — сделку могли передвинуть: пересчитываем.
  useEffect(() => {
    let stale = false;
    // Итоги — дополнение: их сбой доску не портит.
    dealsApi.totals(period).then(
      (found) => {
        if (stale) return;
        setTotals(found);
        setFailed(false);
      },
      () => {
        if (stale) return;
        setTotals(null);
        setFailed(true);
      },
    );
    return () => {
      stale = true;
    };
  }, [period, board]);

  const sums = (list: SalesTotals['paid']['sums'], what: 'amount' | 'average') =>
    list.map((item) => money(item[what], item.currency, language)).join(', ');
  const empty = totals && totals.leads === 0 && totals.paid.count === 0;

  return (
    <section
      aria-label={t('sales.totals.title')}
      className="mt-10 flex flex-col gap-4 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-medium text-text">{t('sales.totals.title')}</h2>
          {totals ? (
            <p className="mt-1 text-[13px] text-muted">
              {dayName(totals.from, language)} – {dayName(totals.to, language)}
            </p>
          ) : null}
        </div>
        <label className="flex w-full flex-col gap-1.5 sm:w-52">
          <span className="text-[13px] font-medium text-text">{t('money.period')}</span>
          <select
            className={selectClass}
            value={period}
            onChange={(event) => setPeriod(event.target.value as TotalPeriod)}
          >
            {TOTAL_PERIODS.map((item) => (
              <option key={item} value={item}>
                {t(`sales.totals.${item}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!totals ? (
        <p className="text-[14px] text-muted">
          {t(failed ? 'sales.totals.none' : 'analysis.page.loading')}
        </p>
      ) : empty ? (
        <p className="text-[14px] text-muted">{t('sales.totals.empty')}</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {STEPS.map((step) => (
              <div key={step}>
                <dt className="text-[13px] text-muted">{t(`sales.totals.${step}`)}</dt>
                <dd className="mt-0.5 text-[20px] font-medium text-text tabular-nums">
                  {totals[step]}
                  {step === 'won' && totals.percent !== null ? (
                    <span className="ml-2 text-[14px] font-normal text-muted">
                      {totals.percent}%
                    </span>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
          <ul className="flex flex-col gap-1 border-t border-stroke pt-3 text-[14px] leading-6 text-text">
            <li>
              {t('sales.totals.paid', { count: totals.paid.count })}
              {totals.paid.sums.length > 0
                ? ` · ${sums(totals.paid.sums, 'amount')} · ${t('sales.totals.average', { amount: sums(totals.paid.sums, 'average') })}`
                : ''}
              {totals.paid.unpriced > 0
                ? ` · ${t('sales.totals.unpriced', { count: totals.paid.unpriced })}`
                : ''}
            </li>
            {totals.sources.length > 0 ? (
              <li>
                {t('sales.totals.sources')}:{' '}
                {totals.sources
                  .map(({ source, count }) => `${t(`sales.source.${source}`)} ${count}`)
                  .join(', ')}
              </li>
            ) : null}
            {totals.lost ? (
              <li>
                {t(`sales.totals.lost.${totals.lost.after}`, {
                  count: totals.lost.count,
                  of: totals.lost.of,
                })}
                {totals.lost.reason
                  ? ` ${t('sales.totals.reason', {
                      reason: t(`sales.lost.${totals.lost.reason.code}`),
                      count: totals.lost.reason.count,
                    })}`
                  : ''}
              </li>
            ) : null}
            <li className="text-muted">
              {t('sales.totals.before', {
                leads: totals.before.leads,
                paid: totals.before.paid.count,
              })}
              {totals.before.paid.sums.length > 0
                ? ` · ${sums(totals.before.paid.sums, 'amount')}`
                : ''}
            </li>
          </ul>
          <p className="text-[13px] leading-5 text-muted">
            {t(totals.percent === null ? 'sales.totals.few' : 'sales.totals.note')}
          </p>
        </>
      )}
    </section>
  );
}

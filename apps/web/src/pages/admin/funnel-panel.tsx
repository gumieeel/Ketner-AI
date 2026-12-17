import { useEffect, useState } from 'react';
import { Card } from '@/components/ui/card';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';

type Period = '7d' | '30d' | '90d';
const PERIODS: Period[] = ['7d', '30d', '90d'];
const PERIOD_KEYS: Record<Period, TranslationKey> = {
  '7d': 'admin.regPeriod7d',
  '30d': 'admin.regPeriod30d',
  '90d': 'admin.regPeriod90d',
};

type Step =
  'signedUp' | 'createdAgent' | 'ranCheck' | 'launched' | 'firstConversation' | 'firstLead';
const STEPS: readonly Step[] = [
  'signedUp',
  'createdAgent',
  'ranCheck',
  'launched',
  'firstConversation',
  'firstLead',
];

interface Funnel {
  period: Period;
  steps: Array<{ step: Step; count: number; medianMinutes: number | null }>;
  origin: { starter: number; analysis: number; other: number };
  withinTarget: number;
  targetMinutes: number;
  minGroup: number;
}

/** Чужой или старый ответ не роняет страницу: «не загрузилась». */
function isFunnel(body: unknown): body is Funnel {
  const value = body as Partial<Funnel> | null;
  return (
    !!value &&
    Array.isArray(value.steps) &&
    value.steps.every((row) => STEPS.includes(row?.step) && typeof row.count === 'number') &&
    typeof value.origin?.starter === 'number' &&
    typeof value.withinTarget === 'number'
  );
}

const th = 'px-3 py-2.5 font-medium';
const td = 'px-3 py-2.5';

/**
 * «Путь нового пользователя» (очередь D3): сколько аккаунтов из зарегистрированных за период дошли до
 * агента, проверки, запуска, первого разговора и заявки, и за сколько минут. Только суммы — сервер
 * не отдаёт ни адресов, ни id; медиана скрыта, если шаг прошли меньше `minGroup` аккаунтов.
 */
export function FunnelPanel({
  getHeaders,
  reloadToken = 0,
}: {
  getHeaders: () => HeadersInit;
  reloadToken?: number;
}) {
  const { t } = useTranslation();
  const [period, setPeriod] = useState<Period>('30d');
  const [data, setData] = useState<Funnel | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch(`/api/admin/funnel?period=${period}`, { headers: getHeaders(), credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const body: unknown = await res.json();
        if (!isFunnel(body)) throw new Error('shape');
        if (alive) {
          setData(body);
          setFailed(false);
        }
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [getHeaders, period, reloadToken]);

  const signedUp = data?.steps.find((row) => row.step === 'signedUp')?.count ?? 0;
  const share = (count: number) =>
    signedUp > 0 ? `${Math.round((count / signedUp) * 100)}%` : '—';
  const minutes = (value: number | null) =>
    value === null ? '—' : t('admin.funnel.minutes', { count: value });

  return (
    <Card className="flex flex-col gap-4 rounded-2xl p-4 sm:p-5">
      <section aria-labelledby="admin-funnel-title" className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2
              id="admin-funnel-title"
              className="text-base font-semibold tracking-tight text-text"
            >
              {t('admin.funnel.title')}
            </h2>
            <p className="mt-1 text-sm text-muted">{t('admin.funnel.hint')}</p>
          </div>
          <div
            role="radiogroup"
            aria-label={t('admin.regPeriodLabel')}
            className="flex shrink-0 gap-1 rounded-lg border border-stroke bg-canvas p-1"
          >
            {PERIODS.map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={period === value}
                onClick={() => setPeriod(value)}
                className={cn(
                  'min-h-9 rounded-md px-3 text-[13px] font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none',
                  period === value ? 'bg-surface-3 text-text' : 'text-muted hover:text-text',
                )}
              >
                {t(PERIOD_KEYS[value])}
              </button>
            ))}
          </div>
        </div>
        {failed ? (
          <p className="text-sm text-muted">{t('admin.funnel.unavailable')}</p>
        ) : data ? (
          <>
            <p className="text-sm text-text">
              {t('admin.funnel.target', {
                count: data.withinTarget,
                total: signedUp,
                minutes: data.targetMinutes,
              })}
            </p>
            <div className="overflow-x-auto rounded-xl border border-stroke">
              <table className="w-full min-w-[480px] text-left text-[13px]">
                <thead className="bg-surface-2 text-xs text-muted">
                  <tr>
                    <th scope="col" className={th}>
                      {t('admin.funnel.colStep')}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t('admin.funnel.colCount')}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t('admin.funnel.colShare')}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t('admin.funnel.colMedian')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stroke">
                  {data.steps.map((row) => (
                    <tr key={row.step}>
                      <th scope="row" className={`${td} font-normal text-text`}>
                        {t(`admin.funnel.step.${row.step}` as TranslationKey)}
                      </th>
                      <td className={`${td} text-right tabular-nums`}>{row.count}</td>
                      <td className={`${td} text-right tabular-nums text-muted`}>
                        {share(row.count)}
                      </td>
                      <td className={`${td} text-right tabular-nums text-muted`}>
                        {minutes(row.medianMinutes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-[13px] text-muted">
              {t('admin.funnel.origin', {
                starter: data.origin.starter,
                analysis: data.origin.analysis,
                other: data.origin.other,
              })}
            </p>
            <p className="text-[12px] text-muted">
              {t('admin.funnel.note', { min: data.minGroup })}
            </p>
          </>
        ) : null}
      </section>
    </Card>
  );
}

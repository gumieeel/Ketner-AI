import { useEffect, useState } from 'react';
import { Card } from '@/components/ui/card';
import type { WaitlistCapability } from '@/features/discovery/api';
import { useTranslation, type TranslationKey } from '@/i18n';

interface DemandRow {
  capability: WaitlistCapability;
  total: number;
  last30Days: number;
  last7Days: number;
}

interface RecentRow {
  capability: WaitlistCapability;
  email: string | null;
  industry: string | null;
  createdAt: string;
}

const th = 'px-3 py-2.5 font-medium';
const td = 'px-3 py-2.5';

/**
 * Раздел «Спрос» (docs/ANALYSIS_V2.md, 4.3): сколько раз нажали «Хочу это» у возможностей «скоро» —
 * всего, за 30 и за 7 дней — и последние 50 отметок. Только администраторы (проверка на сервере).
 */
export function DemandPanel({
  getHeaders,
  reloadToken = 0,
}: {
  getHeaders: () => HeadersInit;
  reloadToken?: number;
}) {
  const { t, language } = useTranslation();
  const [data, setData] = useState<{ demand: DemandRow[]; recent: RecentRow[] } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch('/api/admin/waitlist', { headers: getHeaders(), credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { demand?: unknown; recent?: unknown };
        // Чужой или старый ответ не роняет страницу администратора: «не загрузился».
        if (!Array.isArray(body.demand) || !Array.isArray(body.recent)) throw new Error('shape');
        if (alive) {
          setData(body as { demand: DemandRow[]; recent: RecentRow[] });
          setFailed(false);
        }
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [getHeaders, reloadToken]);

  const label = (capability: WaitlistCapability) =>
    t(`admin.demand.cap.${capability}` as TranslationKey);
  const industry = (id: string | null) =>
    id ? t(`profile.industry.${id}` as TranslationKey) : '—';
  const date = (iso: string) =>
    new Date(iso).toLocaleDateString(language === 'ru' ? 'ru-RU' : 'en-US', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });

  return (
    <Card className="flex flex-col gap-4 rounded-2xl p-4 sm:p-5">
      <section aria-labelledby="admin-demand-title" className="flex flex-col gap-4">
        <div>
          <h2 id="admin-demand-title" className="text-base font-semibold tracking-tight text-text">
            {t('admin.demand.title')}
          </h2>
          <p className="mt-1 text-sm text-muted">{t('admin.demand.hint')}</p>
        </div>
        {failed ? (
          <p className="text-sm text-muted">{t('admin.demand.unavailable')}</p>
        ) : data ? (
          <>
            <div className="overflow-x-auto rounded-xl border border-stroke">
              <table className="w-full min-w-[480px] text-left text-[13px]">
                <thead className="bg-surface-2 text-xs text-muted">
                  <tr>
                    <th scope="col" className={th}>
                      {t('admin.demand.colCapability')}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t('admin.demand.colTotal')}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t('admin.demand.col30')}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t('admin.demand.col7')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stroke">
                  {data.demand.map((row) => (
                    <tr key={row.capability}>
                      <th scope="row" className={`${td} font-normal text-text`}>
                        {label(row.capability)}
                      </th>
                      <td className={`${td} text-right tabular-nums`}>{row.total}</td>
                      <td className={`${td} text-right tabular-nums`}>{row.last30Days}</td>
                      <td className={`${td} text-right tabular-nums`}>{row.last7Days}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3 className="text-[13px] font-semibold text-text">{t('admin.demand.recentTitle')}</h3>
            {data.recent.length === 0 ? (
              <p className="text-sm text-muted">{t('admin.demand.empty')}</p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-stroke">
                <table className="w-full min-w-[560px] text-left text-[13px]">
                  <thead className="bg-surface-2 text-xs text-muted">
                    <tr>
                      <th scope="col" className={th}>
                        {t('admin.demand.colWhen')}
                      </th>
                      <th scope="col" className={th}>
                        {t('admin.demand.colCapability')}
                      </th>
                      <th scope="col" className={th}>
                        {t('admin.demand.colEmail')}
                      </th>
                      <th scope="col" className={th}>
                        {t('admin.demand.colIndustry')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stroke">
                    {data.recent.map((row) => (
                      <tr key={`${row.capability}-${row.email}-${row.createdAt}`}>
                        <td className={`${td} tabular-nums text-muted`}>{date(row.createdAt)}</td>
                        <td className={td}>{label(row.capability)}</td>
                        <td className={td}>{row.email ?? '—'}</td>
                        <td className={td}>{industry(row.industry)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </section>
    </Card>
  );
}

import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { useTranslation } from '@/i18n';
import { pilotDate } from './pilot-date';

/** Строка «Пилотов» (`GET /api/admin/pilots`, docs/PILOTS.md). */
export interface PilotRow {
  userId: string;
  email: string | null;
  name: string | null;
  tier: string;
  endsAt: string;
  expired: boolean;
  daysLeft: number;
  note: string | null;
}

const TIER_NAMES: Record<string, string> = {
  start: 'Start',
  growth: 'Growth',
  business: 'Business',
  scale: 'Scale',
};

/** Напоминание владельцу приходит, когда осталось столько дней. */
const SOON_DAYS = 3;

function isPilots(body: unknown): body is { pilots: PilotRow[] } {
  const value = body as { pilots?: unknown } | null;
  return (
    !!value &&
    Array.isArray(value.pilots) &&
    value.pilots.every(
      (row: Partial<PilotRow>) =>
        typeof row?.userId === 'string' &&
        typeof row.endsAt === 'string' &&
        typeof row.daysLeft === 'number',
    )
  );
}

/**
 * «Пилоты» (очередь L): тарифы с датой окончания, ближайшие первыми. За 3 дня до конца владельцу
 * приходит напоминание в Telegram; продлить — открыть пользователя и поставить новую дату.
 */
export function PilotsPanel({
  getHeaders,
  reloadToken = 0,
  onOpen,
}: {
  getHeaders: () => HeadersInit;
  reloadToken?: number;
  onOpen: (userId: string) => void;
}) {
  const { t } = useTranslation();
  const [pilots, setPilots] = useState<PilotRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch('/api/admin/pilots', { headers: getHeaders(), credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const body: unknown = await res.json();
        if (!isPilots(body)) throw new Error('shape');
        if (alive) {
          setPilots(body.pilots);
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

  return (
    <Card className="flex flex-col gap-4 rounded-2xl p-4 sm:p-5">
      <section aria-labelledby="admin-pilots-title" className="flex flex-col gap-3">
        <div>
          <h2 id="admin-pilots-title" className="text-base font-semibold tracking-tight text-text">
            {t('admin.pilots.title')}
          </h2>
          <p className="mt-1 text-sm text-muted">{t('admin.pilots.hint')}</p>
        </div>
        {failed ? (
          <p className="text-sm text-muted">{t('admin.pilots.unavailable')}</p>
        ) : pilots === null ? null : pilots.length === 0 ? (
          <p className="text-sm text-muted">{t('admin.pilots.empty')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-stroke rounded-xl border border-stroke">
            {pilots.map((pilot) => (
              <li
                key={pilot.userId}
                data-testid={`pilot-${pilot.userId}`}
                className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-text">
                    {pilot.name || pilot.email || pilot.userId}
                  </p>
                  <p className="truncate text-[13px] text-muted">
                    {[
                      pilot.name ? pilot.email : null,
                      TIER_NAMES[pilot.tier] ?? pilot.tier,
                      t('admin.pilots.until', { date: pilotDate(pilot.endsAt) }),
                      pilot.note,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {pilot.expired ? (
                    <Badge tone="danger">{t('admin.pilots.ended')}</Badge>
                  ) : (
                    <Badge tone={pilot.daysLeft <= SOON_DAYS ? 'warning' : 'neutral'}>
                      {t('admin.pilots.daysLeft', { count: pilot.daysLeft })}
                    </Badge>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpen(pilot.userId)}
                    className="min-h-9 rounded-lg border border-stroke px-3 text-[13px] text-text hover:border-stroke-strong"
                  >
                    {t('admin.pilots.open')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Card>
  );
}

import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { TrialStart } from '@/components/billing-trial';
import { trialOnOffer, useTrial } from '@/features/billing/trial';
import { planApi, type SkillsPlan } from '@/features/plan/api';
import { useTranslation } from '@/i18n';

/**
 * Что здесь меняет тариф: предел и сколько занято, а у документов, остатков и сотрудников — что новое
 * только на тарифе. На тарифе и пока ответа нет — ничего. `stamp` меняется — спрашиваем заново.
 */
export function PlanNote({
  about,
  stamp,
}: {
  about: 'deals' | 'ledger' | 'skill';
  stamp?: unknown;
}) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const [plan, setPlan] = useState<SkillsPlan | null>(null);
  const trial = useTrial();
  // Пробный период начали прямо здесь — предел снят, строка уходит сама.
  const running = trial?.trial.state === 'active';
  useEffect(() => {
    let gone = false;
    planApi.get().then(
      (value) => !gone && setPlan(value),
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [stamp, running]);
  if (!plan || plan.full) return null;
  const count = about === 'skill' ? undefined : plan[about];
  return (
    <div className="mt-5 flex flex-col gap-3 rounded-md bg-warning-soft px-4 py-3 text-[15px] leading-6 text-text">
      <p>
        {t(`plan.note.${about}`, count)}{' '}
        <Link to="/pricing" className="font-medium text-accent underline underline-offset-4">
          {t('plan.note.link')}
        </Link>
      </p>
      {trialOnOffer(trial) ? <TrialStart from={pathname} size="sm" /> : null}
    </div>
  );
}

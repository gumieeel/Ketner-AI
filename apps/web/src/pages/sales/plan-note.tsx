import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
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
  const [plan, setPlan] = useState<SkillsPlan | null>(null);
  useEffect(() => {
    let gone = false;
    planApi.get().then(
      (value) => !gone && setPlan(value),
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [stamp]);
  if (!plan || plan.full) return null;
  const count = about === 'skill' ? undefined : plan[about];
  return (
    <p className="mt-6 rounded-xl border border-stroke bg-surface px-4 py-3 text-[14px] leading-6 text-muted">
      {t(`plan.note.${about}`, count)}{' '}
      <Link to="/pricing" className="font-medium text-text underline underline-offset-4">
        {t('plan.note.link')}
      </Link>
    </p>
  );
}

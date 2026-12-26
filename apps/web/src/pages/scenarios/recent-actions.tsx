import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { scenariosApi, type ScenarioAction } from '@/features/scenarios/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { ActionCard } from './parts';

const SHOWN = 3;
const ALL = 'self-start text-[14px] text-text underline underline-offset-4';

/**
 * Первые строки журнала на другом экране: «Ждут вас» в списке, «Что сделал» в сценарии. Нечего
 * показать или журнал не ответил — раздела нет: основной экран от него не зависит.
 */
export function RecentActions({
  title,
  scenario,
  waiting = false,
  names,
  open,
  openUrl,
}: {
  title: TranslationKey;
  scenario?: string;
  waiting?: boolean;
  names?: ReadonlyMap<string, string>;
  /** Mini App: адрес сайта открывается во внешнем браузере. */
  open?: (path: string) => void;
  /** Mini App: чужой адрес (таблица, сделка) — тоже. */
  openUrl?: (url: string) => void;
}) {
  const { t } = useTranslation();
  const [actions, setActions] = useState<ScenarioAction[]>([]);
  useEffect(() => {
    let live = true;
    scenariosApi.journal({ ...(scenario ? { scenario } : {}), waiting }).then(
      (page) => {
        if (live) setActions(page.actions);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [scenario, waiting]);
  if (actions.length === 0) return null;
  const query = new URLSearchParams({
    ...(scenario ? { scenario } : {}),
    ...(waiting ? { waiting: '1' } : {}),
  });
  const path = `/scenarios/journal?${query.toString()}`;
  return (
    <section aria-label={t(title)} className="mt-8 flex flex-col gap-3">
      <h2 className="text-[18px] font-medium text-text">{t(title)}</h2>
      {actions.slice(0, SHOWN).map((action) => (
        <ActionCard
          key={action.id}
          initial={action}
          openUrl={openUrl}
          scenarioName={action.scenarioId ? names?.get(action.scenarioId) : undefined}
        />
      ))}
      {actions.length <= SHOWN ? null : open ? (
        <button type="button" className={ALL} onClick={() => open(path)}>
          {t('scenarios.journal.showAll')}
        </button>
      ) : (
        <Link to={path} className={ALL}>
          {t('scenarios.journal.showAll')}
        </Link>
      )}
    </section>
  );
}

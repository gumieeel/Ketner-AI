import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { buttonClasses } from '@/components/ui/button-classes';
import { scenariosApi, type ScenarioView } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { cardClass } from './styles';

/**
 * «Что можно поручить ИИ сразу» в отчёте анализа. Нечего поручить или сценарии аккаунту не
 * открыты — раздела нет: отчёт от него не зависит.
 */
export function AnalysisScenarios({ analysisId }: { analysisId: string }) {
  const { t, language } = useTranslation();
  const [items, setItems] = useState<Array<ScenarioView & { id: string }>>([]);
  useEffect(() => {
    let live = true;
    scenariosApi.suggested(language, analysisId).then(
      (found) => {
        if (live) setItems(found.suggested);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [language, analysisId]);
  if (items.length === 0) return null;
  const title = t('scenarios.analysis.title');
  return (
    <section aria-label={title} className={cardClass}>
      <h2 className="text-[18px] font-medium text-text">{title}</h2>
      <ul className="mt-3 flex list-disc flex-col gap-1 pl-5 text-[15px] leading-6 break-words text-text">
        {items.map((item) => (
          <li key={item.id}>{item.described.name}</li>
        ))}
      </ul>
      <Link
        to={`/scenarios/new?analysis=${encodeURIComponent(analysisId)}`}
        className={`${buttonClasses({ variant: 'primary', size: 'md' })} mt-4`}
      >
        {t('scenarios.analysis.open')}
      </Link>
    </section>
  );
}

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { createFromStarter, listStarters, type StarterCard } from '@/features/builder/api';
import { wizardSetupPath } from '@/features/builder/wizard';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';

/**
 * Заготовки ИИ-агента для клиентов по нишам (очередь D1): агент создаётся сразу, без анализа и без
 * модели, и открывается на шаге «Настройка» — там владелец вписывает свои цены и часы вместо
 * «[ЗАПОЛНИТЕ: …]». Список не загрузился — блока нет, страница работает без него.
 */
export function StarterGallery() {
  const { t } = useTranslation();
  const [starters, setStarters] = useState<StarterCard[]>([]);

  useEffect(() => {
    let alive = true;
    listStarters().then(
      (items) => alive && setStarters(items),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);

  if (starters.length === 0) return null;
  return (
    <section aria-labelledby="starters-title" className="mt-8">
      <h2 id="starters-title" className="text-[20px] font-medium tracking-[-0.01em] text-text">
        {t('starters.title')}
      </h2>
      <p className="mt-2 text-[14px] leading-6 text-muted">{t('starters.lead')}</p>
      <ul className="mt-4 grid gap-3 sm:grid-cols-2">
        {starters.map((starter) => (
          <li key={starter.id}>
            <StarterItem starter={starter} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function StarterItem({ starter }: { starter: StarterCard }) {
  const { t, language } = useTranslation();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const titleId = `starter-${starter.id}`;

  return (
    <article
      aria-labelledby={titleId}
      className="flex h-full flex-col gap-3 rounded-xl border border-stroke bg-surface p-5"
    >
      <div>
        <h3 id={titleId} className="text-[16px] font-medium text-text">
          {starter.label}
        </h3>
        <p className="mt-1 text-[14px] leading-6 text-muted">{starter.summary}</p>
      </div>
      {starter.booking ? (
        <div>
          <Badge tone="neutral">{t('starters.booking')}</Badge>
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} redirect="/solutions/new" /> : null}
      <div className="mt-auto pt-1">
        <Button
          variant="outline"
          size="sm"
          loading={busy}
          disabled={busy}
          aria-describedby={titleId}
          onClick={() => {
            setBusy(true);
            setError(null);
            createFromStarter(starter.id, language)
              .then((solution) => navigate(wizardSetupPath(solution.id)))
              .catch((caught: unknown) => {
                setError(caught);
                setBusy(false);
              });
          }}
        >
          {t('starters.create')}
        </Button>
      </div>
    </article>
  );
}

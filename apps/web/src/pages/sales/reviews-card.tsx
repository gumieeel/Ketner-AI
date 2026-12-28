import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { REVIEW_LINKS_MAX, reviewsApi } from '@/features/reviews/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { areaClass } from './format';

/** «Отзывы» (docs/SKILLS_V4.md, 2.5): куда звать тех, кто ответил на «Как всё прошло?». */
export function ReviewsCard() {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const take = ({ links }: { links: string[] }) => {
    setSaved(links.join('\n'));
    setText(links.join('\n'));
  };
  useEffect(() => {
    // Ссылки — дополнение: их сбой страницу не портит.
    reviewsApi.links().then(take, () => undefined);
  }, []);
  if (saved === null) return null;

  const save = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    reviewsApi
      .save(text.split('\n').flatMap((line) => line.trim() || []))
      .then(take, setError)
      .finally(() => setBusy(false));
  };

  return (
    <form
      aria-label={t('reviews.title')}
      onSubmit={save}
      className="mt-10 flex flex-col items-start gap-3 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <p className="text-[15px] font-medium text-text">{t('reviews.title')}</p>
      <p className="text-[13px] leading-5 text-muted">{t('reviews.lead')}</p>
      <label className="flex w-full flex-col gap-1.5">
        <span className="text-[13px] font-medium text-text">
          {t('reviews.links', { max: REVIEW_LINKS_MAX })}
        </span>
        <textarea
          className={areaClass}
          rows={2}
          inputMode="url"
          placeholder="https://"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {error ? <ErrorNotice error={error} redirect="/sales" /> : null}
      <Button
        type="submit"
        size="sm"
        variant="secondary"
        loading={busy}
        disabled={text.trim() === saved}
      >
        {t('reviews.save')}
      </Button>
    </form>
  );
}

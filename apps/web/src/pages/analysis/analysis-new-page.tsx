import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { useAuth } from '@/features/auth/auth-store';
import {
  createAnalysis,
  DiscoveryApiError,
  fetchOffer,
  type Offer,
} from '@/features/discovery/api';
import { clearDraft, forgetStartKey, readDraft, startKey } from '@/features/discovery/draft';
import { resetTimeText } from '@/features/discovery/format';
import { useTranslation, type TranslationKey } from '@/i18n';
import { siteFeatures } from '@/lib/features';
import { NotFoundPage } from '@/pages/not-found-page';
import { ErrorNotice } from './error-notice';

/**
 * Начало анализа: описание с главной и что доступно сейчас. Анализ одного вида (B6): без тарифа —
 * бесплатный, один в сутки; на тарифе — сколько анализов в сутки даёт тариф. Выбора режима нет.
 */
export function AnalysisNewPage() {
  const translator = useTranslation();
  const { t, language } = translator;
  const navigate = useNavigate();
  const authStatus = useAuth((state) => state.status);
  const [draft] = useState(readDraft);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [offerFailed, setOfferFailed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let alive = true;
    fetchOffer(language).then(
      (value) => alive && setOffer(value),
      () => alive && setOfferFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [language, authStatus]);

  if (!siteFeatures().discovery) return <NotFoundPage />;

  if (!draft) {
    return (
      <Shell title={t('analysis.new.emptyTitle')} lead={t('analysis.new.emptyLead')}>
        <div className="mt-8">
          <Link to="/" className={buttonClasses({ variant: 'primary', size: 'md' })}>
            {t('analysis.new.describe')}
          </Link>
        </div>
      </Shell>
    );
  }

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const analysis = await createAnalysis(
        { text: draft.text, language },
        startKey(draft.text, 'free'),
      );
      clearDraft();
      forgetStartKey();
      navigate(`/analyses/${analysis.id}`, { replace: true });
    } catch (caught) {
      setStarting(false);
      if (
        caught instanceof DiscoveryApiError &&
        ['free_unavailable', 'tier_daily_limit', 'tier_analyses_exhausted'].includes(caught.code)
      ) {
        // Пока человек читал страницу, анализ стал недоступен — показываем почему.
        fetchOffer(language).then(setOffer, () => undefined);
      }
      // Отказ — новая попытка с новым ключом (сервер не создал анализ).
      forgetStartKey();
      setError(caught);
    }
  };

  const loginHref = `/login?redirect=${encodeURIComponent('/analyses/new')}`;
  const free = offer?.free;
  const tier = offer?.tier;

  return (
    <Shell title={t('analysis.new.title')} lead={t('analysis.new.lead')}>
      <figure className="mt-8 rounded-xl border border-stroke bg-surface px-5 py-4">
        <figcaption className="flex items-center justify-between gap-3 text-[13px] text-subtle">
          {t('analysis.new.yourText')}
          <Link to="/" className="text-muted underline underline-offset-4 hover:text-text">
            {t('analysis.new.edit')}
          </Link>
        </figcaption>
        <blockquote className="mt-2 max-h-60 overflow-y-auto text-[16px] leading-[1.6] break-words whitespace-pre-wrap text-text">
          {draft.text}
        </blockquote>
      </figure>

      <div className="mt-8 flex flex-col gap-4" aria-live="polite">
        {!offer && !offerFailed ? (
          <p className="text-[14px] text-muted">{t('analysis.new.loadingOffer')}</p>
        ) : null}
        {offerFailed && !offer ? <ErrorNotice error={null} redirect="/analyses/new" /> : null}

        {free?.available ? (
          <section className="rounded-xl border border-accent/30 bg-accent-soft/40 px-5 py-4">
            <h2 className="text-[16px] font-medium text-text">{t('analysis.new.freeTitle')}</h2>
            <p className="mt-1 text-[14px] leading-6 text-muted">
              {t('analysis.new.freeNote', { model: free.model })}
            </p>
            <Button className="mt-4 max-sm:w-full" disabled={starting} onClick={() => void start()}>
              {starting ? t('analysis.new.starting') : t('analysis.new.start')}
            </Button>
          </section>
        ) : null}

        {free && !free.available ? (
          <div className="rounded-xl border border-warning/25 bg-warning-soft px-4 py-3 text-[14px] leading-6 text-text">
            <p>{t(`analysis.new.free.${free.reason}` as TranslationKey)}</p>
            <p className="text-muted">
              {t('analysis.new.resetsAt', { time: resetTimeText(language, free.resetsAt) })}
            </p>
            {/* Больше анализов в сутки — на тарифе; гостю сначала вход. */}
            <p className="mt-2">
              {offer?.loginRequired ? (
                <Link to={loginHref} className="text-accent underline-offset-4 hover:underline">
                  {t('analysis.new.loginForMore')}
                </Link>
              ) : (
                <Link to="/pricing" className="text-accent underline-offset-4 hover:underline">
                  {t('analysis.new.moreOnTier')}
                </Link>
              )}
            </p>
          </div>
        ) : null}

        {tier ? (
          <section
            className={
              tier.available
                ? 'rounded-xl border border-accent/30 bg-accent-soft/40 px-5 py-4'
                : 'rounded-xl border border-warning/25 bg-warning-soft px-5 py-4'
            }
          >
            <h2 className="text-[16px] font-medium text-text">
              {t('analysis.new.tierTitle', { tier: tier.name })}
            </h2>
            <p className="mt-1 text-[14px] leading-6 text-muted">
              {t('analysis.new.tierNote', {
                used: tier.usedToday,
                perDay: tier.perDay,
                model: tier.model,
              })}
            </p>
            {tier.available ? (
              <Button
                className="mt-4 max-sm:w-full"
                disabled={starting}
                onClick={() => void start()}
              >
                {starting ? t('analysis.new.starting') : t('analysis.new.start')}
              </Button>
            ) : (
              <p className="mt-2 text-[14px] leading-6 text-text">
                {tier.reason === 'daily'
                  ? t('analysis.new.tierDaily', {
                      time: resetTimeText(language, tier.resetsAt),
                    })
                  : t('analysis.new.tierMonth')}
              </p>
            )}
          </section>
        ) : null}

        {error ? <ErrorNotice error={error} redirect="/analyses/new" /> : null}
      </div>
    </Shell>
  );
}

function Shell({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  return (
    <section
      aria-labelledby="analysis-new-title"
      className="mx-auto flex w-full max-w-[40rem] flex-col px-4 pt-[clamp(3rem,10vh,6rem)] pb-20 sm:px-6"
    >
      <h1
        id="analysis-new-title"
        className="text-[clamp(1.75rem,1.6vw+1.25rem,2.375rem)] leading-tight font-[480] tracking-[-0.03em] text-text"
      >
        {title}
      </h1>
      <p className="t-lead mt-4">{lead}</p>
      {children}
    </section>
  );
}

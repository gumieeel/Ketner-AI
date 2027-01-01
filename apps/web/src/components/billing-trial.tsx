import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { STARTING_PRICE } from '@/features/billing/tiers';
import { TRIAL_DAYS, useTrial, useTrialStore, type Trial } from '@/features/billing/trial';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { pluralForm } from '@/lib/format-date';

/**
 * Пробный период тарифа: 7 дней, один раз, без карты (сервер: billing/trials.ts). Начинается кнопкой;
 * сам в платный не превращается — поэтому везде рядом, что будет дальше и сколько это стоит.
 */

const PLAN_PATH = '/settings/billing';

/** «8 января» — по часам того, кто смотрит. */
function useDay() {
  const { language } = useTranslation();
  return (iso: string) =>
    new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'ru-RU', {
      day: 'numeric',
      month: 'long',
    }).format(new Date(iso));
}

/** «осталось 5 дней». */
function useLeft() {
  const { t, language } = useTranslation();
  return ({ daysLeft }: Trial) =>
    t(`trial.left.${pluralForm(daysLeft, language)}` as TranslationKey, { count: daysLeft });
}

/** Кнопка «Начать»; гостю — вход с возвратом туда, где он был. Начать нельзя — ничего. */
export function TrialStart({
  from,
  primary = false,
  size = 'md',
  onStarted,
}: {
  /** Куда вернуть гостя после входа. */
  from: string;
  primary?: boolean;
  size?: 'sm' | 'md' | 'lg';
  onStarted?: () => void;
}) {
  const { t } = useTranslation();
  const reply = useTrial();
  const start = useTrialStore((state) => state.start);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const variant = primary ? 'primary' : 'outline';
  if (reply?.trial.state === 'login_required') {
    return (
      <Link
        to={`/login?redirect=${encodeURIComponent(from)}`}
        className={buttonClasses({ variant, size, className: 'self-start' })}
      >
        {t('trial.login')}
      </Link>
    );
  }
  if (reply?.trial.state !== 'available') return null;
  return (
    <span className="inline-flex flex-col gap-2 self-start">
      <Button
        variant={variant}
        size={size}
        loading={busy}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailed(null);
          start()
            .then(() => onStarted?.())
            .catch((error: unknown) =>
              setFailed(
                error instanceof Error && error.message ? error.message : t('trial.failed'),
              ),
            )
            .finally(() => setBusy(false));
        }}
      >
        {t('trial.start', { days: TRIAL_DAYS })}
      </Button>
      {failed ? (
        <span role="alert" className="text-[14px] leading-5 text-danger">
          {failed}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Пробный период целиком: предложение, сколько осталось или чем закончился. Тариф уже есть, пробный
 * период не положен или сервер не ответил — ничего.
 */
export function TrialPanel({
  from,
  className,
  onStarted,
}: {
  from: string;
  className?: string;
  onStarted?: () => void;
}) {
  const { t } = useTranslation();
  const reply = useTrial();
  const day = useDay();
  const left = useLeft();
  if (!reply) return null;
  const { trial, sections } = reply;
  const panel = (title: string, text: string, action: ReactNode) => (
    <section
      aria-labelledby="trial-title"
      data-testid="trial-panel"
      className={cn(
        'flex flex-col gap-5 rounded-md bg-bar p-5 md:flex-row md:items-center md:justify-between md:p-7',
        className,
      )}
    >
      <div>
        <h2 id="trial-title" className="t-title text-text">
          {title}
        </h2>
        <p className="mt-2 max-w-[60ch] text-[16px] leading-6 text-text">{text}</p>
      </div>
      <div className="flex shrink-0 flex-col">{action}</div>
    </section>
  );
  const next = (
    <Link to={PLAN_PATH} className={buttonClasses({ variant: 'primary', size: 'md' })}>
      {t('trial.continue')}
    </Link>
  );
  if (trial.state === 'available' || trial.state === 'login_required') {
    return panel(
      t('trial.title', { days: TRIAL_DAYS }),
      t(sections ? 'trial.textSections' : 'trial.text', { days: TRIAL_DAYS }),
      <TrialStart from={from} primary {...(onStarted ? { onStarted } : {})} />,
    );
  }
  if (trial.state === 'active' && trial.endsAt) {
    return panel(
      t('trial.active', { date: day(trial.endsAt), left: left(trial) }),
      t('trial.activeText', { price: STARTING_PRICE }),
      from === PLAN_PATH ? null : next,
    );
  }
  if (trial.state === 'ended' && trial.endsAt) {
    return panel(
      t('trial.ended', { date: day(trial.endsAt) }),
      t('trial.endedText', { price: STARTING_PRICE }),
      from === PLAN_PATH ? null : next,
    );
  }
  return null;
}

/** Одна строка, пока период идёт: сколько осталось и куда идти дальше. */
export function TrialTab({ className }: { className?: string }) {
  const reply = useTrial();
  const { t, language } = useTranslation();
  if (reply?.trial.state !== 'active') return null;
  const { daysLeft } = reply.trial;
  return (
    <Link to={PLAN_PATH} data-testid="trial-tab" className={className}>
      {t(`trial.tab.${pluralForm(daysLeft, language)}` as TranslationKey, { count: daysLeft })}
    </Link>
  );
}

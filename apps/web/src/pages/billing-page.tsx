import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { TrialPanel } from '@/components/billing-trial';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { CardText, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from '@/features/auth/auth-store';
import { ApiError } from '@/features/chat/api';
import {
  navigation,
  paymentsApi,
  RETURN_POLL,
  type PaymentSubscriptionState,
  type PaymentSubscriptionView,
  type TierId,
} from '@/features/billing/payments';
import { TIERS } from '@/features/billing/tiers';
import { useTranslation, type TranslationKey } from '@/i18n';
import { useDocumentTitle } from '@/lib/use-document-title';

/**
 * «Тариф» (`/settings/billing`, docs/PAYMENTS_CORE.md, раздел 9): какой тариф и откуда, подписка,
 * оплата и кабинет Dodo. При выключенной оплате (`PAYMENTS=off`) — только состояние и как подключить
 * тариф сейчас. Тариф даёт вебхук Dodo на сервере, страница ничего не решает.
 */

const TIER_NAMES: Record<TierId, string> = {
  start: 'Start',
  growth: 'Growth',
  business: 'Business',
  scale: 'Scale',
};

const STATUS_TONE: Record<PaymentSubscriptionView['status'], BadgeTone> = {
  pending: 'neutral',
  active: 'success',
  on_hold: 'warning',
  past_due: 'warning',
  paused: 'neutral',
  cancelled: 'neutral',
  failed: 'danger',
  expired: 'neutral',
};

/** «17 января 2027 г.» / «January 17, 2027». */
function longDate(iso: string, language: 'ru' | 'en'): string {
  return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(iso));
}

/** Код ошибки сервера → текст; неизвестный — общий. */
function errorKey(error: unknown): TranslationKey {
  const code = error instanceof ApiError ? error.code : '';
  const known = [
    'payments_off',
    'sandbox_only',
    'already_subscribed',
    'too_many_checkouts',
    'checkout_in_progress',
    'no_email',
    'no_subscription',
    'storage_unavailable',
  ];
  return (
    known.includes(code) ? `billing.error.${code}` : 'billing.error.generic'
  ) as TranslationKey;
}

function SubscriptionRow({ sub }: { sub: PaymentSubscriptionView }) {
  const { t, language } = useTranslation();
  let detail: string | null = null;
  if ((sub.status === 'on_hold' || sub.status === 'past_due') && sub.graceUntil) {
    detail = sub.access
      ? t('billing.sub.grace', { date: longDate(sub.graceUntil, language) })
      : t('billing.sub.graceOver');
  } else if (sub.status === 'cancelled' && sub.currentPeriodEnd) {
    detail = t(sub.access ? 'billing.sub.cancelledUntil' : 'billing.sub.cancelledOver', {
      date: longDate(sub.currentPeriodEnd, language),
    });
  } else if (sub.status === 'active' && sub.currentPeriodEnd) {
    detail = t('billing.sub.renews', { date: longDate(sub.currentPeriodEnd, language) });
  }
  return (
    <li className="flex flex-col gap-1.5 py-3" data-testid="billing-subscription">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-text">{TIER_NAMES[sub.tier]}</span>
        <Badge tone={STATUS_TONE[sub.status]}>
          {t(`billing.status.${sub.status}` as TranslationKey)}
        </Badge>
        {sub.mode === 'test' ? <Badge tone="info">{t('billing.sub.test')}</Badge> : null}
      </div>
      {detail ? <CardText className="text-[14px] leading-5">{detail}</CardText> : null}
    </li>
  );
}

export function BillingPage() {
  const { t } = useTranslation();
  useDocumentTitle(`${t('billing.title')} — Ketner AI`);
  const user = useAuth((state) => state.user);
  const [state, setState] = useState<PaymentSubscriptionState | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<TranslationKey | null>(null);
  /** Растёт, когда начат пробный период: тариф перечитываем. */
  const [stamp, setStamp] = useState(0);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    paymentsApi
      .subscription()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [user, stamp]);

  const go = async (key: string, open: () => Promise<string>) => {
    setBusy(key);
    setActionError(null);
    try {
      navigation.assign(await open());
    } catch (error) {
      setActionError(errorKey(error));
      setBusy(null);
    }
  };

  if (!user) {
    return (
      <div className="page flex max-w-[56rem] flex-col gap-8">
        <h1 className="t-page">{t('billing.title')}</h1>
        <section className="panel flex flex-col gap-3">
          <CardText>{t('billing.loginText')}</CardText>
          <div>
            <Link
              to="/login?redirect=%2Fsettings%2Fbilling"
              className={buttonClasses({ variant: 'primary', size: 'sm' })}
            >
              {t('nav.login')}
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const enabled = state?.payments.enabled === true;
  const subs = state?.subscriptions ?? [];
  const hasAccess = subs.some((sub) => sub.access);
  const subscriptionTier = subs.find((sub) => sub.access)?.tier ?? null;

  return (
    <div className="page flex max-w-[56rem] flex-col gap-8" data-testid="billing-page">
      <div className="flex flex-col gap-1">
        <h1 className="t-page">{t('billing.title')}</h1>
        <p className="text-[16px] leading-6 text-muted">{t('billing.lead')}</p>
      </div>

      {loadError ? (
        <section className="panel">
          <CardText>{t('billing.loadError')}</CardText>
        </section>
      ) : !state ? (
        <section className="panel flex flex-col gap-3">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-4 w-72 max-w-full" />
        </section>
      ) : (
        <>
          <TrialPanel from="/settings/billing" onStarted={() => setStamp((value) => value + 1)} />

          {/* Пробный период уже описан выше. */}
          {state.source === 'trial' ? null : (
            <section className="panel flex flex-col gap-3" data-testid="billing-current">
              <CardTitle>
                {state.tier
                  ? t('billing.current', { tier: TIER_NAMES[state.tier] })
                  : t('billing.noTier')}
              </CardTitle>
              <CardText className="text-[14px] leading-5">
                {state.source === 'admin'
                  ? t('billing.source.admin')
                  : state.source === 'subscription'
                    ? t('billing.source.subscription')
                    : t('billing.source.none')}
              </CardText>
              {state.source === 'admin' && subscriptionTier ? (
                <CardText className="text-[14px] leading-5">
                  {t('billing.adminOverSubscription', { tier: TIER_NAMES[subscriptionTier] })}
                </CardText>
              ) : null}
            </section>
          )}

          {subs.length > 0 ? (
            <section className="panel flex flex-col gap-3">
              <CardTitle>{t('billing.subscriptions')}</CardTitle>
              <ul className="ruled">
                {subs.slice(0, 3).map((sub, index) => (
                  <SubscriptionRow key={index} sub={sub} />
                ))}
              </ul>
              {enabled ? (
                <div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void go('portal', paymentsApi.portal)}
                  >
                    {busy === 'portal' ? t('billing.opening') : t('billing.portal')}
                  </Button>
                </div>
              ) : null}
            </section>
          ) : null}

          {enabled && !hasAccess ? (
            <section className="panel flex flex-col gap-3" data-testid="billing-choose">
              <CardTitle>{t('billing.choose')}</CardTitle>
              {state.payments.mode === 'sandbox' ? (
                <CardText className="text-[14px] leading-5">{t('billing.sandbox')}</CardText>
              ) : null}
              <ul className="bars">
                {TIERS.map((tier) => (
                  <li key={tier.id} className="flex items-center justify-between gap-3 px-3 py-3">
                    <span className="text-sm text-text">
                      <span className="font-medium">{tier.name}</span>{' '}
                      <span className="text-muted">
                        ${tier.priceUsd} {t('pricing.perMonth')}
                      </span>
                    </span>
                    <Button
                      size="sm"
                      disabled={busy !== null}
                      onClick={() =>
                        void go(tier.id, () => paymentsApi.checkout(tier.id as TierId))
                      }
                    >
                      {busy === tier.id ? t('billing.opening') : t('billing.subscribe')}
                    </Button>
                  </li>
                ))}
              </ul>
              <CardText className="text-[13px] leading-5">{t('billing.merchant')}</CardText>
            </section>
          ) : null}

          {!enabled && !hasAccess ? (
            <section className="panel flex flex-col gap-3" data-testid="billing-off">
              <CardText>{t('billing.off')}</CardText>
              <div className="flex flex-wrap gap-2">
                <Link to="/pricing" className={buttonClasses({ variant: 'outline', size: 'sm' })}>
                  {t('billing.seePricing')}
                </Link>
                <Link
                  to="/contacts?topic=payment"
                  className={buttonClasses({ variant: 'primary', size: 'sm' })}
                >
                  {t('billing.contact')}
                </Link>
              </div>
            </section>
          ) : null}

          {actionError ? (
            <p role="alert" className="text-sm text-danger">
              {t(actionError)}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * Возврат после оплаты (`/billing/return`): параметрам адреса не доверяем (их может подставить кто
 * угодно) — только опрашиваем `GET /api/payments/subscription`, пока подписка не начнёт давать тариф.
 */
export function BillingReturnPage() {
  const { t } = useTranslation();
  useDocumentTitle(`${t('billing.return.title')} — Ketner AI`);
  const user = useAuth((state) => state.user);
  const [result, setResult] = useState<'waiting' | 'done' | 'slow'>('waiting');
  const [tier, setTier] = useState<TierId | null>(null);
  const attempts = useRef(0);

  const poll = useCallback(async (): Promise<boolean> => {
    attempts.current += 1;
    try {
      const state = await paymentsApi.subscription();
      const paid = state.subscriptions.find((sub) => sub.access && sub.status === 'active');
      if (paid) {
        setTier(paid.tier);
        setResult('done');
        return true;
      }
    } catch {
      // сеть или сервер — пробуем ещё
    }
    if (attempts.current >= RETURN_POLL.attempts) {
      setResult('slow');
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    if (!user) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      if (await poll()) return;
      if (!stopped) timer = setTimeout(() => void tick(), RETURN_POLL.intervalMs);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [user, poll]);

  return (
    <div
      className="mx-auto flex w-full max-w-lg flex-col items-center gap-4 py-10 text-center"
      data-testid="billing-return"
    >
      <h1 className="t-page">
        {result === 'done' && tier
          ? t('billing.return.done', { tier: TIER_NAMES[tier] })
          : t('billing.return.title')}
      </h1>
      <p className="text-sm text-muted" aria-live="polite">
        {!user
          ? t('billing.loginText')
          : result === 'waiting'
            ? t('billing.return.waiting')
            : result === 'done'
              ? t('billing.return.doneText')
              : t('billing.return.slow')}
      </p>
      <Link
        to={user ? '/settings/billing' : '/login?redirect=%2Fbilling%2Freturn'}
        className={buttonClasses({ variant: 'outline', size: 'md' })}
      >
        {user ? t('billing.return.toBilling') : t('nav.login')}
      </Link>
    </div>
  );
}

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Field, Input } from '@/components/ui/input';
import { amocrmApi, type AmocrmStatus } from '@/features/amocrm/api';
import { bitrix24Api, type Bitrix24Status } from '@/features/bitrix24/api';
import { DiscoveryApiError } from '@/features/discovery/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { cardClass } from './styles';

const linkClass = 'text-text underline underline-offset-4';

/** Что не так с подключённым Bitrix24. */
function problemKey({ status, lastErrorCode }: Bitrix24Status): TranslationKey | null {
  if (lastErrorCode === 'no_scope') return 'scenarios.crm.problem.scope';
  if (lastErrorCode === 'no_plan') return 'scenarios.crm.problem.plan';
  return status === 'reconnect_required' ? 'scenarios.crm.problem.link' : null;
}

/**
 * CRM для шага «создать сделку» (docs/BITRIX24.md): Bitrix24 подключается здесь одной ссылкой, amoCRM —
 * на странице агента. Подключить можно одну из двух. Без `agentId` (список сценариев) карточка
 * видна, только если Bitrix24 подключён: отключить его можно и без сценария.
 */
export function CrmCard({
  agentId,
  onChange,
}: {
  agentId?: string;
  /** Подключили или отключили: перечитать, чего не хватает сценарию. */
  onChange?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [bitrix24, setBitrix24] = useState<Bitrix24Status | null>(null);
  const [amocrm, setAmocrm] = useState<AmocrmStatus | null>(null);
  const [link, setLink] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<'connect' | 'disconnect' | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    const [first, second] = await Promise.allSettled([
      bitrix24Api.status(),
      agentId ? amocrmApi.status() : null,
    ]);
    setAmocrm(second.status === 'fulfilled' ? second.value : null);
    if (first.status === 'fulfilled') {
      setBitrix24(first.value);
      return;
    }
    setBitrix24(null);
    const closed =
      first.reason instanceof DiscoveryApiError && first.reason.code === 'feature_unavailable';
    if (agentId && !closed) setError(first.reason);
  }, [agentId]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (name: 'connect' | 'disconnect', request: () => Promise<Bitrix24Status>) => {
    setBusy(name);
    setError(null);
    try {
      setBitrix24(await request());
      setLink('');
      setReplacing(false);
      setConfirming(false);
      await onChange?.().catch(() => undefined);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  };
  const connect = (event: FormEvent) => {
    event.preventDefault();
    void run('connect', () => bitrix24Api.connect(link.trim()));
  };

  const amocrmConnected = amocrm?.connected === true;
  const amocrmOffer = amocrm !== null && amocrm.available !== false;
  if (!bitrix24?.connected && (!agentId || !(bitrix24 || amocrm || error))) return null;

  const problem = bitrix24 && problemKey(bitrix24);
  const { tier = null } = bitrix24 ?? {};
  const noSlot = tier !== null && (!tier.active || tier.servicesUsed >= tier.servicesLimit);
  const amocrmHref = `/solutions/${encodeURIComponent(agentId ?? '')}`;
  const form = (
    <form onSubmit={connect} className="mt-3 flex flex-col gap-3">
      <ol className="flex list-decimal flex-col gap-1 pl-5 text-[14px] leading-6 text-text">
        <li>{t('scenarios.crm.step1')}</li>
        <li>{t('scenarios.crm.step2')}</li>
        <li>{t('scenarios.crm.step3')}</li>
      </ol>
      <Field id="bitrix24-link" label={t('scenarios.crm.link')}>
        {(props) => (
          <Input
            {...props}
            value={link}
            autoComplete="off"
            spellCheck={false}
            maxLength={500}
            placeholder="https://firma.bitrix24.ru/rest/…"
            onChange={(event) => setLink(event.target.value)}
          />
        )}
      </Field>
      <p className="text-[13px] leading-5 text-muted">{t('scenarios.crm.linkHint')}</p>
      <div className="flex flex-wrap gap-3">
        <Button
          type="submit"
          size="sm"
          loading={busy === 'connect'}
          disabled={busy !== null || link.trim() === ''}
        >
          {t('scenarios.crm.connect')}
        </Button>
        {replacing ? (
          <Button size="sm" variant="ghost" onClick={() => setReplacing(false)}>
            {t('scenarios.crm.cancel')}
          </Button>
        ) : null}
      </div>
    </form>
  );

  return (
    <section aria-label={t('scenarios.crm.title')} className={`${cardClass} mt-8`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[16px] font-medium text-text">{t('scenarios.crm.title')}</h2>
        {bitrix24?.connected ? (
          <Badge tone={problem ? 'warning' : 'success'}>
            {t(problem ? 'scenarios.crm.attention' : 'scenarios.crm.connected')}
          </Badge>
        ) : null}
      </div>
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect="/scenarios" />
        </div>
      ) : null}

      {bitrix24?.connected ? (
        <>
          <p className="mt-1 text-[14px] leading-6 break-words text-text">
            Bitrix24: {bitrix24.portal}
          </p>
          {problem ? <p className="mt-1 text-[14px] leading-6 text-text">{t(problem)}</p> : null}
          {!bitrix24.available ? (
            <p className="mt-1 text-[14px] leading-6 text-muted">{t('scenarios.crm.closed')}</p>
          ) : null}
          {replacing ? form : null}
          {confirming ? (
            <p className="mt-3 text-[14px] leading-6 text-text">{t('scenarios.crm.confirm')}</p>
          ) : null}
          {!replacing ? (
            <div className="mt-3 flex flex-wrap gap-3">
              {bitrix24.available && !confirming ? (
                <Button size="sm" variant="outline" onClick={() => setReplacing(true)}>
                  {t('scenarios.crm.replace')}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={confirming ? 'danger' : 'ghost'}
                loading={busy === 'disconnect'}
                disabled={busy !== null}
                onClick={() =>
                  confirming ? void run('disconnect', bitrix24Api.disconnect) : setConfirming(true)
                }
              >
                {t('scenarios.crm.disconnect')}
              </Button>
              {confirming ? (
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                  {t('scenarios.crm.cancel')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : amocrmConnected ? (
        <p className="mt-1 text-[14px] leading-6 text-text">
          {t(
            amocrm.status === 'connected'
              ? 'scenarios.crm.amocrmConnected'
              : 'scenarios.crm.amocrmBroken',
          )}{' '}
          <Link to={amocrmHref} className={linkClass}>
            {t('scenarios.crm.amocrmOpen')}
          </Link>
        </p>
      ) : (
        <>
          {bitrix24 ? (
            <>
              <p className="mt-1 text-[14px] leading-6 text-muted">{t('scenarios.crm.lead')}</p>
              {noSlot ? (
                <p className="mt-2 text-[14px] leading-6 text-text">
                  {t('scenarios.crm.noSlot')}{' '}
                  <Link to="/pricing" className={linkClass}>
                    {t('amocrm.tierLink')}
                  </Link>
                </p>
              ) : (
                form
              )}
            </>
          ) : null}
          {amocrmOffer ? (
            <Link
              to={amocrmHref}
              className={buttonClasses({ variant: 'outline', size: 'sm', className: 'mt-4' })}
            >
              {t('amocrm.connect')}
            </Link>
          ) : null}
        </>
      )}
    </section>
  );
}

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  AMOCRM_TEMPLATE_ID,
  ApiError,
  amocrmApi,
  clearAmocrmReturn,
  readAmocrmReturn,
  type AmocrmPipeline,
  type AmocrmStatus,
  type AmocrmTemplate,
} from '@/features/amocrm/api';
import { useTranslation } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';

/** Воронка и этап: сохранённые у шаблона, иначе главная воронка и её первый этап. */
function choiceOf(
  template: AmocrmTemplate | null,
  pipelines: AmocrmPipeline[],
): { pipelineId: number; statusId: number } | null {
  const savedPipeline = Number(template?.fields.pipelineId);
  const savedStatus = Number(template?.fields.statusId);
  const pipeline =
    pipelines.find((item) => item.id === savedPipeline) ??
    pipelines.find((item) => item.isMain) ??
    pipelines[0];
  if (!pipeline) return null;
  const stage = pipeline.stages.find((item) => item.id === savedStatus) ?? pipeline.stages[0];
  return stage ? { pipelineId: pipeline.id, statusId: stage.id } : null;
}

/**
 * «amoCRM» в «Заявках» (docs/N8N_AMOCRM.md; шаг C2): подключение аккаунта amoCRM (одно на аккаунт
 * Ketner) и шаблон «Заявка → amoCRM» у этого агента — новая сделка с контактом в выбранной воронке
 * и этапе.
 *
 * Закрыто для аккаунта (503: пилот, настройки) — карточки нет. Закрыто, а amoCRM подключена
 * (`available: false`) — только предупреждение и «Отключить amoCRM». Возврат от amoCRM приходит
 * фрагментом адреса (`#amocrm_code=…&amocrm_state=…&amocrm_account=…`): код подтверждается здесь и
 * сразу убирается из адреса.
 */
export function AmocrmCard({
  solutionId,
  onChange,
  onAvailable,
}: {
  solutionId: string;
  onChange: () => void;
  onAvailable: (available: boolean) => void;
}) {
  const { t, language } = useTranslation();
  const [status, setStatus] = useState<AmocrmStatus | null>(null);
  const [template, setTemplate] = useState<AmocrmTemplate | null>(null);
  const [pipelines, setPipelines] = useState<AmocrmPipeline[] | null>(null);
  const [choice, setChoice] = useState<{ pipelineId: number; statusId: number } | null>(null);
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const handledReturn = useRef(false);
  const pipelineId = useId();
  const stageId = useId();

  const fail = useCallback(
    (error: unknown) => {
      setMessage({
        tone: 'error',
        text: error instanceof ApiError && error.message ? error.message : t('amocrm.error'),
      });
    },
    [t],
  );

  const load = useCallback(async () => {
    let next: AmocrmStatus;
    try {
      next = await amocrmApi.status();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'feature_unavailable') {
        setClosed(true);
        onAvailable(false);
        return;
      }
      fail(error);
      return;
    }
    setStatus(next);
    onAvailable(next.available !== false);
    if (next.available === false || next.status !== 'connected') {
      setTemplate(null);
      setPipelines(null);
      setPending(0);
      return;
    }
    try {
      const [templates, list, deliveries] = await Promise.all([
        amocrmApi.templates(solutionId),
        amocrmApi.pipelines(),
        amocrmApi.deliveries([]),
      ]);
      const current = templates.find((item) => item.templateId === AMOCRM_TEMPLATE_ID) ?? null;
      setTemplate(current);
      setPipelines(list);
      setChoice(choiceOf(current, list));
      setPending(deliveries.pending);
    } catch (error) {
      fail(error);
    }
  }, [fail, onAvailable, solutionId]);

  useEffect(() => {
    if (handledReturn.current) return;
    handledReturn.current = true;
    const returned = readAmocrmReturn(window.location.hash);
    if (!returned) {
      void load();
      return;
    }
    clearAmocrmReturn();
    if ('error' in returned) {
      setMessage({
        tone: 'error',
        text:
          returned.error === 'denied'
            ? t('amocrm.denied')
            : returned.error === 'account'
              ? t('amocrm.badAccount')
              : t('amocrm.error'),
      });
      void load();
      return;
    }
    setBusy(true);
    amocrmApi
      .confirm(returned.code, returned.state, returned.account)
      .then((next) => {
        setStatus(next);
        setMessage({ tone: 'ok', text: t('amocrm.connectedNotice') });
        onChange();
      }, fail)
      .finally(() => {
        setBusy(false);
        void load();
      });
  }, [fail, load, onChange, t]);

  const run = async (action: () => Promise<unknown>, notice?: string, reload = true) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (notice) setMessage({ tone: 'ok', text: notice });
      onChange();
      if (reload) await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const { url } = await amocrmApi.start(window.location.href.split('#')[0]!);
      window.location.assign(url);
    } catch (error) {
      fail(error);
      setBusy(false);
    }
  };

  if (closed || (status === null && !message && !busy)) return null;

  const switchedOff = status?.available === false;
  const state = switchedOff ? null : (status?.status ?? null);
  const tier = status?.tier ?? null;
  const tierBlocksConnect = Boolean(
    tier && (!tier.active || tier.servicesUsed >= tier.servicesLimit),
  );
  const lang = language === 'en' ? 'en' : 'ru';
  const pipeline = pipelines?.find((item) => item.id === choice?.pipelineId) ?? null;
  const savedChoice = template ? choiceOf(template, pipelines ?? []) : null;
  const changed =
    Boolean(template && choice) &&
    (template!.fields.pipelineId !== String(choice!.pipelineId) ||
      template!.fields.statusId !== String(choice!.statusId));
  const broken = template?.status === 'needs_attention';
  const enable = (notice: string) =>
    choice ? run(() => amocrmApi.enable(solutionId, choice, lang), notice) : Promise.resolve();

  const disconnectBlock = confirmDisconnect ? (
    <div className="mt-3 rounded-lg border border-stroke px-4 py-3" data-testid="amocrm-confirm">
      <p className="text-[14px] leading-6 text-text">{t('amocrm.disconnectConfirm')}</p>
      <div className="mt-2 flex flex-wrap gap-3">
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => {
            setConfirmDisconnect(false);
            void run(
              async () => setStatus(await amocrmApi.disconnect()),
              t('amocrm.disconnected'),
              !switchedOff,
            );
          }}
        >
          {t('amocrm.disconnect')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmDisconnect(false)}>
          {t('amocrm.cancel')}
        </Button>
      </div>
    </div>
  ) : (
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDisconnect(true)}>
      {t('amocrm.disconnect')}
    </Button>
  );

  return (
    <div className="mt-4 rounded-xl border border-stroke px-5 py-4" data-testid="amocrm-card">
      <p className="text-[15px] font-medium text-text">{t('amocrm.title')}</p>
      {status === null && !message ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}

      {switchedOff && status?.connected ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">{t('amocrm.switchedOff')}</p>
          <div className="mt-2 flex flex-wrap gap-3">{disconnectBlock}</div>
        </div>
      ) : null}

      {status && !switchedOff && (state === null || state === 'disconnected') ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('amocrm.offer')}</p>
          {tierBlocksConnect && tier ? (
            <p className="mt-2 text-[14px] leading-6 text-text" data-testid="amocrm-tier">
              {!tier.active
                ? t('amocrm.tierRequired')
                : t('amocrm.tierFull', {
                    used: String(tier.servicesUsed),
                    limit: String(tier.servicesLimit),
                    tier: tier.name ?? '',
                  })}{' '}
              <Link to="/pricing" className="text-accent underline-offset-4 hover:underline">
                {t('amocrm.tierLink')}
              </Link>
            </p>
          ) : null}
          <Button
            className="mt-3"
            size="sm"
            disabled={busy || tierBlocksConnect}
            onClick={() => void connect()}
          >
            {t('amocrm.connect')}
          </Button>
        </>
      ) : null}

      {state === 'reconnect_required' ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">{t('amocrm.revoked')}</p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Button size="sm" disabled={busy} onClick={() => void connect()}>
              {t('amocrm.reconnect')}
            </Button>
            {disconnectBlock}
          </div>
        </div>
      ) : null}

      {state === 'connected' && status ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">
            {status.account
              ? t('amocrm.connectedAs', { account: status.account })
              : t('amocrm.connected')}
          </p>
          <div className="mt-3 rounded-lg border border-stroke px-4 py-3" data-testid="amocrm-lead">
            <p className="text-[14px] font-medium text-text">{t('amocrm.lead.title')}</p>
            <p className="mt-1 text-[14px] leading-6 text-muted">{t('amocrm.lead.about')}</p>
            {broken ? (
              <p role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3 text-[14px]">
                {template?.lastErrorCode === 'amocrm_unpaid'
                  ? t('amocrm.lead.unpaid')
                  : template?.lastErrorCode === 'amocrm_forbidden'
                    ? t('amocrm.lead.forbidden')
                    : t('amocrm.lead.broken')}
              </p>
            ) : null}
            {pipelines && pipelines.length === 0 ? (
              <p className="mt-2 text-[14px] leading-6 text-text" data-testid="amocrm-no-pipelines">
                {t('amocrm.lead.noPipelines')}
              </p>
            ) : null}
            {pipelines && pipelines.length > 0 && choice ? (
              <div className="mt-3 flex flex-wrap items-end gap-4">
                <label className="flex flex-col gap-1 text-[13px] text-muted" htmlFor={pipelineId}>
                  {t('amocrm.lead.pipeline')}
                  <select
                    id={pipelineId}
                    className="rounded-lg border border-stroke bg-surface px-3 py-2 text-[14px] text-text"
                    value={choice.pipelineId}
                    disabled={busy}
                    onChange={(event) => {
                      const next = pipelines.find((item) => item.id === Number(event.target.value));
                      if (next?.stages[0]) {
                        setChoice({ pipelineId: next.id, statusId: next.stages[0].id });
                      }
                    }}
                  >
                    {pipelines.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[13px] text-muted" htmlFor={stageId}>
                  {t('amocrm.lead.stage')}
                  <select
                    id={stageId}
                    className="rounded-lg border border-stroke bg-surface px-3 py-2 text-[14px] text-text"
                    value={choice.statusId}
                    disabled={busy}
                    onChange={(event) =>
                      setChoice({ ...choice, statusId: Number(event.target.value) })
                    }
                  >
                    {(pipeline?.stages ?? []).map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {template && savedChoice === null && pipelines ? (
              <p className="mt-2 text-[13px] text-muted">{t('amocrm.lead.savedMissing')}</p>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {template ? (
                <>
                  <Button
                    size="sm"
                    disabled={busy || !choice || (!changed && !broken)}
                    onClick={() => void enable(t('amocrm.lead.saved'))}
                  >
                    {t('amocrm.lead.save')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void run(() => amocrmApi.disable(template.id), t('amocrm.lead.disabled'))
                    }
                  >
                    {t('amocrm.lead.disable')}
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  disabled={busy || !choice}
                  onClick={() => void enable(t('amocrm.lead.enabled'))}
                >
                  {t('amocrm.lead.enable')}
                </Button>
              )}
            </div>
            {template?.lastOkAt ? (
              <p className="mt-2 text-[13px] text-subtle">
                {t('amocrm.lead.lastOk', { at: formatDateTime(template.lastOkAt, language) })}
              </p>
            ) : null}
          </div>

          {pending > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-[14px] leading-6 text-text">
                {t('amocrm.pending', { count: String(pending) })}
              </p>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void run(() => amocrmApi.backfill(), t('amocrm.backfilled'))}
              >
                {t('amocrm.backfill')}
              </Button>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-3">{disconnectBlock}</div>
        </>
      ) : null}

      {busy && status !== null ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}
      {message ? (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={
            message.tone === 'error'
              ? 'mt-3 text-[14px] leading-6 text-danger'
              : 'mt-3 text-[14px] leading-6 text-success'
          }
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}

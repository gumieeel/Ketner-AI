import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  ApiError,
  whatsappChannelApi,
  type WhatsAppChannelCard as CardState,
} from '@/features/whatsapp-channel/api';
import { useTranslation } from '@/i18n';

/**
 * Канал WhatsApp агента (docs/WHATSAPP_CHANNEL.md, разделы 2, 10, 12). Пока — пилот: номер Ketner
 * подключается одной кнопкой, токен — только на сервере. Канал закрыт для аккаунта (503) — карточки
 * нет. Канал выключен, а номер ещё подключён (`available: false`) — только «Отключить».
 */
export function WhatsAppChannelCard({ solutionId }: { solutionId: string }) {
  const { t, language } = useTranslation();
  const [state, setState] = useState<CardState | null>(null);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string | null } | null>(
    null,
  );

  const fail = useCallback((error: unknown) => {
    setMessage({
      tone: 'error',
      text: error instanceof ApiError && error.message ? error.message : null,
    });
  }, []);

  const load = useCallback(async () => {
    try {
      setState(await whatsappChannelApi.status(solutionId));
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.code === 'feature_unavailable' ||
          (error.status === 404 && error.code === 'not_found'))
      ) {
        setClosed(true);
        return;
      }
      fail(error);
    }
  }, [fail, solutionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<CardState>, notice: string) => {
    setBusy(true);
    setMessage(null);
    try {
      setState(await action());
      setMessage({ tone: 'ok', text: notice });
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };
  const connect = () =>
    void run(() => whatsappChannelApi.connect(solutionId), t('whatsappChannel.connectedNotice'));
  const disconnect = () =>
    void run(
      () => whatsappChannelApi.disconnect(solutionId),
      t('whatsappChannel.disconnectedNotice'),
    );

  if (closed) return null;
  const channel = state?.channel ?? null;
  const switchedOff = state?.available === false;
  const status = switchedOff ? null : (state?.status ?? null);
  const code = channel?.lastErrorCode ?? null;
  const lastOk = channel?.lastOkAt
    ? new Date(channel.lastOkAt).toLocaleString(language === 'en' ? 'en-US' : 'ru-RU', {
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;

  return (
    <div
      className="mt-4 rounded-xl border border-stroke px-5 py-4"
      data-testid="whatsapp-channel-card"
    >
      <p className="text-[15px] font-medium text-text">{t('whatsappChannel.title')}</p>
      {state === null && !message ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}

      {switchedOff && channel && state?.status !== 'disconnected' ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">
            {t('whatsappChannel.switchedOff', { phone: channel.displayPhone })}
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Button size="sm" variant="secondary" disabled={busy} onClick={disconnect}>
              {t('whatsappChannel.disconnect')}
            </Button>
          </div>
        </div>
      ) : null}

      {status === 'connected' && channel ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-text">
            {t('whatsappChannel.connected', { phone: channel.displayPhone })}
          </p>
          {code === 'payment_required' ? (
            <p role="alert" className="mt-1 text-[14px] leading-6 text-danger">
              {t('whatsappChannel.payment')}
            </p>
          ) : null}
          {lastOk ? (
            <p className="text-[13px] leading-5 text-subtle">
              {t('whatsappChannel.lastOk', { date: lastOk })}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {channel.link ? (
              <a
                href={channel.link}
                target="_blank"
                rel="noreferrer noopener"
                className="text-[14px] font-medium text-accent underline-offset-4 hover:underline"
              >
                {t('whatsappChannel.open')}
              </a>
            ) : null}
            <Button size="sm" variant="ghost" disabled={busy} onClick={disconnect}>
              {t('whatsappChannel.disconnect')}
            </Button>
          </div>
        </>
      ) : null}

      {status === 'token_invalid' && channel ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">
            {code === 'number_unregistered'
              ? t('whatsappChannel.unregistered', { phone: channel.displayPhone })
              : code === 'restricted'
                ? t('whatsappChannel.restricted', { phone: channel.displayPhone })
                : t('whatsappChannel.unauthorized', { phone: channel.displayPhone })}
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Button size="sm" disabled={busy} onClick={connect}>
              {t('whatsappChannel.reconnect')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={disconnect}>
              {t('whatsappChannel.disconnect')}
            </Button>
          </div>
        </div>
      ) : null}

      {status === 'disconnected' ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('whatsappChannel.lead')}</p>
          <div className="mt-3">
            <Button size="sm" disabled={busy} loading={busy} onClick={connect}>
              {busy ? t('whatsappChannel.connecting') : t('whatsappChannel.connect')}
            </Button>
          </div>
        </>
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
          {message.text ?? t('whatsappChannel.error')}
        </p>
      ) : null}
    </div>
  );
}

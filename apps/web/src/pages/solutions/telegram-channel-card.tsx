import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  ApiError,
  telegramChannelApi,
  type TelegramChannelCard as CardState,
} from '@/features/telegram-channel/api';
import { useTranslation } from '@/i18n';

/**
 * Бот Telegram владельца как канал агента (docs/TELEGRAM_CHANNEL.md, разделы 1, 8, 9): подключение по
 * токену из @BotFather, состояние, «Подключить снова», отключение. Канал закрыт для аккаунта и бота
 * нет — сервер отвечает 503: карточки нет, а `onAvailable(false)` сообщает об этом странице. Канал
 * выключен, а бот ещё подключён (`available: false`, раздел 13) — карточка только предупреждает и
 * даёт отключить бота.
 */
export function TelegramChannelCard({
  solutionId,
  onAvailable,
}: {
  solutionId: string;
  onAvailable?: (available: boolean) => void;
}) {
  const { t, language } = useTranslation();
  const inputId = useId();
  const [state, setState] = useState<CardState | null>(null);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [newToken, setNewToken] = useState(false);
  // Текст сервера или ключ перевода: `t` меняется на каждом рендере, загрузка от него не зависит.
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
      setState(await telegramChannelApi.status(solutionId));
      onAvailable?.(true);
    } catch (error) {
      // Закрыто для аккаунта (503) или сервер ещё без канала (404 на адрес) — карточки нет.
      if (
        error instanceof ApiError &&
        (error.code === 'feature_unavailable' ||
          (error.status === 404 && error.code === 'not_found'))
      ) {
        setClosed(true);
        onAvailable?.(false);
        return;
      }
      fail(error);
    }
  }, [fail, onAvailable, solutionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<CardState>, notice: (next: CardState) => string) => {
    setBusy(true);
    setMessage(null);
    try {
      const next = await action();
      setState(next);
      setToken('');
      setNewToken(false);
      setMessage({ tone: 'ok', text: notice(next) });
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!token.trim()) return;
    void run(
      () => telegramChannelApi.connect(solutionId, token.trim()),
      (next) => t('telegramChannel.connectedNotice', { username: next.channel?.username ?? '' }),
    );
  };
  const disconnect = () =>
    void run(
      () => telegramChannelApi.disconnect(solutionId),
      () => t('telegramChannel.disconnectedNotice'),
    );
  const reconnect = () =>
    void run(
      () => telegramChannelApi.reconnect(solutionId),
      () => t('telegramChannel.reconnectedNotice'),
    );

  if (closed) return null;
  const channel = state?.channel ?? null;
  const switchedOff = state?.available === false;
  const status = switchedOff ? null : (state?.status ?? null);
  const code = channel?.lastErrorCode ?? null;
  const webhookBroken =
    status === 'token_invalid' && (code === 'webhook_taken' || code === 'webhook_removed');
  const showForm =
    status === 'disconnected' || (status === 'token_invalid' && (!webhookBroken || newToken));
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
      data-testid="telegram-channel-card"
    >
      <p className="text-[15px] font-medium text-text">{t('telegramChannel.title')}</p>
      {state === null && !message ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}

      {switchedOff && channel && state?.status !== 'disconnected' ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">
            {t('telegramChannel.switchedOff', { username: channel.username })}
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Button size="sm" variant="secondary" disabled={busy} onClick={disconnect}>
              {t('telegramChannel.disconnect')}
            </Button>
          </div>
        </div>
      ) : null}

      {status === 'connected' && channel ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-text">
            {t('telegramChannel.connected', { username: channel.username })}
          </p>
          {lastOk ? (
            <p className="text-[13px] leading-5 text-subtle">
              {t('telegramChannel.lastOk', { date: lastOk })}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <a
              href={channel.link}
              target="_blank"
              rel="noreferrer noopener"
              className="text-[14px] font-medium text-accent underline-offset-4 hover:underline"
            >
              {t('telegramChannel.open', { username: channel.username })}
            </a>
            <Button size="sm" variant="ghost" disabled={busy} onClick={disconnect}>
              {t('telegramChannel.disconnect')}
            </Button>
          </div>
        </>
      ) : null}

      {status === 'token_invalid' && channel ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">
            {code === 'webhook_taken'
              ? t('telegramChannel.taken', { username: channel.username })
              : code === 'webhook_removed'
                ? t('telegramChannel.removed', { username: channel.username })
                : t('telegramChannel.unauthorized', { username: channel.username })}
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            {webhookBroken ? (
              <>
                <Button size="sm" disabled={busy} onClick={reconnect}>
                  {t('telegramChannel.reconnect')}
                </Button>
                {!newToken ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setNewToken(true)}
                  >
                    {t('telegramChannel.newToken')}
                  </Button>
                ) : null}
              </>
            ) : null}
            <Button size="sm" variant="ghost" disabled={busy} onClick={disconnect}>
              {t('telegramChannel.disconnect')}
            </Button>
          </div>
        </div>
      ) : null}

      {showForm ? (
        <>
          {status === 'disconnected' ? (
            <>
              <p className="mt-1 text-[14px] leading-6 text-muted">{t('telegramChannel.lead')}</p>
              <ol className="mt-3 list-decimal space-y-1 pl-5 text-[14px] leading-6 text-text">
                <li>{t('telegramChannel.step1')}</li>
                <li>{t('telegramChannel.step2')}</li>
                <li>{t('telegramChannel.step3')}</li>
                <li>{t('telegramChannel.step4')}</li>
              </ol>
            </>
          ) : null}
          <form className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={submit}>
            <label className="flex min-w-0 flex-1 flex-col gap-1" htmlFor={inputId}>
              <span className="text-[13px] font-medium text-subtle">
                {t('telegramChannel.tokenLabel')}
              </span>
              <input
                id={inputId}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="123456789:AA…"
                className="h-10 rounded-lg border border-stroke bg-surface px-3 text-[14px] text-text"
              />
            </label>
            <Button type="submit" size="sm" disabled={busy || !token.trim()} loading={busy}>
              {busy ? t('telegramChannel.connecting') : t('telegramChannel.connect')}
            </Button>
          </form>
          <p className="mt-2 text-[13px] leading-5 text-subtle">{t('telegramChannel.tokenHint')}</p>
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
          {message.text ?? t('telegramChannel.error')}
        </p>
      ) : null}
    </div>
  );
}

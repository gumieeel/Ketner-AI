import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/features/auth/auth-store';
import {
  ApiError,
  telegramBusinessApi,
  telegramUserLink,
  type TelegramBusinessCardState,
  type TelegramBusinessConnectionView,
} from '@/features/telegram-business/api';
import { useTranslation } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';

/**
 * «Мой Telegram» (docs/PRODUCT_V2.md, 1.3, шаг 1c-3b): агент отвечает клиентам, которые пишут
 * владельцу в личный Telegram (Telegram Business), — пока только черновиками.
 *
 * Подключений нет — три шага настройки в Telegram. Есть — для каждого: какой агент отвечает,
 * «Отвечать этим агентом», «Черновик» / «Выкл.», что мешает отвечать, исключённые чаты с «Открыть в
 * Telegram» и «Отвечать в этом чате». Закрыто для аккаунта (503) или сервер без адреса (404) —
 * карточки нет.
 */
export function TelegramBusinessCard({ solutionId }: { solutionId: string }) {
  const { t, language } = useTranslation();
  const telegramLinked = useAuth((state) =>
    Boolean(state.user?.telegramChatId || state.user?.telegramUsername),
  );
  const [state, setState] = useState<TelegramBusinessCardState | null>(null);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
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
      setState(await telegramBusinessApi.card());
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
  }, [fail]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<unknown>, notice: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ tone: 'ok', text: notice });
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  if (closed) return null;
  const bot = state?.botUsername ? `@${state.botUsername}` : t('telegramBusiness.botFallback');

  return (
    <div
      className="mt-4 rounded-xl border border-stroke px-5 py-4"
      data-testid="telegram-business-card"
    >
      <p className="text-[15px] font-medium text-text">{t('telegramBusiness.title')}</p>
      {state === null && !message ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}

      {state && state.connections.length === 0 ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('telegramBusiness.lead')}</p>
          <ol className="mt-3 list-decimal space-y-1 pl-5 text-[14px] leading-6 text-text">
            <li>{t('telegramBusiness.step1')}</li>
            <li>{t('telegramBusiness.step2', { bot })}</li>
            <li>{t('telegramBusiness.step3')}</li>
          </ol>
          <p className="mt-2 text-[13px] leading-5 text-subtle">{t('telegramBusiness.after')}</p>
          {!telegramLinked ? (
            <p
              className="mt-2 text-[13px] leading-5 text-text"
              data-testid="telegram-business-link"
            >
              {t('telegramBusiness.notLinked')}{' '}
              <Link to="/settings" className="text-accent underline-offset-4 hover:underline">
                {t('telegramBusiness.linkSettings')}
              </Link>
            </p>
          ) : null}
        </>
      ) : null}

      {state?.connections.map((connection) => (
        <ConnectionBlock
          key={connection.ref}
          connection={connection}
          solutionId={solutionId}
          busy={busy}
          language={language}
          onRun={run}
        />
      ))}

      {message ? (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={
            message.tone === 'error'
              ? 'mt-3 text-[14px] leading-6 text-danger'
              : 'mt-3 text-[14px] leading-6 text-success'
          }
        >
          {message.text ?? t('telegramBusiness.error')}
        </p>
      ) : null}
    </div>
  );
}

function ConnectionBlock({
  connection,
  solutionId,
  busy,
  language,
  onRun,
}: {
  connection: TelegramBusinessConnectionView;
  solutionId: string;
  busy: boolean;
  language: ReturnType<typeof useTranslation>['language'];
  onRun: (action: () => Promise<unknown>, notice: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const ref = connection.ref;
  const linked = connection.status === 'connected';
  const mine = connection.agent?.id === solutionId;

  return (
    <div
      className="mt-3 rounded-lg border border-stroke px-4 py-3"
      data-testid="telegram-business-connection"
    >
      <p className="text-[14px] leading-6 text-text">
        {mine
          ? connection.mode === 'off'
            ? t('telegramBusiness.mineOff')
            : t('telegramBusiness.mine')
          : connection.agent
            ? t('telegramBusiness.other', { name: connection.agent.name })
            : t('telegramBusiness.none')}
      </p>
      {mine && connection.mode !== 'off' ? (
        <p className="text-[13px] leading-5 text-subtle">{t('telegramBusiness.draftAbout')}</p>
      ) : null}

      {connection.problem === 'not_linked' ? (
        <p role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3 text-[14px] leading-6">
          {t('telegramBusiness.problem.notLinked')}{' '}
          <Link to="/settings" className="text-accent underline-offset-4 hover:underline">
            {t('telegramBusiness.linkSettings')}
          </Link>
        </p>
      ) : connection.problem === 'no_rights' ? (
        <p role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3 text-[14px] leading-6">
          {t('telegramBusiness.problem.noRights')}
        </p>
      ) : null}

      {linked ? (
        <div className="mt-3 flex flex-wrap gap-3">
          {!mine ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void onRun(
                  () => telegramBusinessApi.update(ref, { solutionId, mode: 'draft' }),
                  t('telegramBusiness.choseNotice'),
                )
              }
            >
              {t('telegramBusiness.choose')}
            </Button>
          ) : connection.mode === 'off' ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void onRun(
                  () => telegramBusinessApi.update(ref, { mode: 'draft' }),
                  t('telegramBusiness.onNotice'),
                )
              }
            >
              {t('telegramBusiness.turnOn')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void onRun(
                  () => telegramBusinessApi.update(ref, { mode: 'off' }),
                  t('telegramBusiness.offNotice'),
                )
              }
            >
              {t('telegramBusiness.turnOff')}
            </Button>
          )}
        </div>
      ) : null}

      {linked && connection.ignoredChats.length > 0 ? (
        <div className="mt-4" data-testid="telegram-business-ignored">
          <p className="text-[14px] font-medium text-text">{t('telegramBusiness.ignored.title')}</p>
          <p className="text-[13px] leading-5 text-subtle">{t('telegramBusiness.ignored.about')}</p>
          <ul className="mt-2 flex flex-col gap-2">
            {connection.ignoredChats.map((chat) => (
              <li
                key={chat.chatId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-3 py-2"
              >
                <span className="text-[14px] leading-6 text-text">
                  {chat.reason === 'personal'
                    ? t('telegramBusiness.ignored.personal')
                    : t('telegramBusiness.ignored.owner')}
                  {chat.ignoredAt ? (
                    <span className="text-subtle">
                      {' '}
                      · {formatDateTime(chat.ignoredAt, language)}
                    </span>
                  ) : null}
                </span>
                <span className="flex flex-wrap items-center gap-3">
                  <a
                    href={telegramUserLink(chat.chatId)}
                    className="text-[14px] font-medium text-accent underline-offset-4 hover:underline"
                  >
                    {t('telegramBusiness.ignored.open')}
                  </a>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void onRun(
                        () => telegramBusinessApi.allowChat(ref, chat.chatId),
                        t('telegramBusiness.ignored.allowedNotice'),
                      )
                    }
                  >
                    {t('telegramBusiness.ignored.allow')}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

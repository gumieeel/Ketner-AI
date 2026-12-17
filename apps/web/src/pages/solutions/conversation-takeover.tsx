import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  releaseConversation,
  sendOwnerReply,
  takeOverConversation,
  type BotMessageView,
  type ConversationChannel,
  type ConversationTakeover,
} from '@/features/builder/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';

/** Ответ клиенту — тот же предел, что у сообщения клиента (сервер: BOT_LIMITS.message). */
const REPLY_MAX = 1000;

/** Окно WhatsApp: ответить можно в течение 24 часов после последнего сообщения клиента (Meta). */
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

function newMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Запасной путь для старых браузеров: uuid v4 из Math.random.
  return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );
}

/**
 * «Ответить самому» в «Диалогах» (docs/OWNER_TAKEOVER.md, раздел 6): владелец берёт разговор,
 * агент молчит; ответ уходит клиенту тем же каналом; «Вернуть агенту» — или сам через 30 минут.
 */
export function ConversationTakeoverPanel({
  solutionId,
  conversationId,
  channel,
  takeover,
  lastCustomerAt,
  onTakeover,
  onMessages,
}: {
  solutionId: string;
  conversationId: string;
  channel: ConversationChannel;
  takeover: ConversationTakeover | null;
  /** Время последнего сообщения клиента — для подсказки про окно 24 часа в WhatsApp. */
  lastCustomerAt?: string | null;
  onTakeover: (takeover: ConversationTakeover | null) => void;
  /** Новые сообщения разговора (уведомление, ваш ответ) — в конец переписки. */
  onMessages: (messages: BotMessageView[]) => void;
}) {
  const { t, language } = useTranslation();
  const replyId = useId();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Один id на сообщение: повтор после сбоя сети не отправит его клиенту второй раз.
  const messageId = useRef(newMessageId());
  const windowHint =
    channel === 'whatsapp' ? (
      <WhatsappWindowHint lastCustomerAt={lastCustomerAt ?? null} language={language} />
    ) : null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  const start = () =>
    run(async () => {
      const result = await takeOverConversation(solutionId, conversationId);
      onTakeover(result.takeover);
      if (result.notice) onMessages([result.notice]);
    });
  const release = () =>
    run(async () => {
      const result = await releaseConversation(solutionId, conversationId);
      onTakeover(null);
      if (result.notice) onMessages([result.notice]);
    });
  const send = () =>
    run(async () => {
      const content = draft.trim();
      if (!content) return;
      const result = await sendOwnerReply(solutionId, conversationId, content, messageId.current);
      messageId.current = newMessageId();
      setDraft('');
      onTakeover(result.takeover);
      if (!result.duplicate) {
        onMessages([...(result.notice ? [result.notice] : []), result.message]);
      }
    });

  if (!takeover) {
    return (
      <div className="mt-4 flex flex-col items-start gap-1">
        <Button
          size="sm"
          variant="outline"
          loading={busy}
          disabled={busy}
          onClick={() => void start()}
        >
          {t('builder.bot.takeover.start')}
        </Button>
        <p className="text-[13px] text-muted">{t('builder.bot.takeover.startHint')}</p>
        {windowHint}
        {error ? <ErrorNotice error={error} redirect={`/solutions/${solutionId}`} /> : null}
      </div>
    );
  }

  return (
    <form
      className="mt-4 flex flex-col gap-2 rounded-xl border border-stroke-strong px-4 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <p role="status" className="text-[14px] leading-6 text-text">
        {t('builder.bot.takeover.active', {
          time: formatDateTime(takeover.until, language),
        })}
      </p>
      {windowHint}
      <label htmlFor={replyId} className="text-[13px] text-muted">
        {t('builder.bot.takeover.replyLabel')}
      </label>
      <textarea
        id={replyId}
        rows={3}
        maxLength={REPLY_MAX}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        className="w-full resize-y rounded-xl border border-stroke bg-canvas px-4 py-2.5 text-[15px] leading-6 text-text focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      />
      {error ? <ErrorNotice error={error} redirect={`/solutions/${solutionId}`} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" loading={busy} disabled={busy || !draft.trim()}>
          {t('builder.bot.takeover.send')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void release()}
        >
          {t('builder.bot.takeover.release')}
        </Button>
      </div>
    </form>
  );
}

/**
 * WhatsApp пускает ответ бизнеса только в течение 24 часов после последнего сообщения клиента.
 * Сервер проверяет сам (`outside_window`); здесь — чтобы владелец знал заранее.
 */
function WhatsappWindowHint({
  lastCustomerAt,
  language,
}: {
  lastCustomerAt: string | null;
  language: ReturnType<typeof useTranslation>['language'];
}) {
  const { t } = useTranslation();
  const last = lastCustomerAt ? Date.parse(lastCustomerAt) : Number.NaN;
  if (Number.isNaN(last)) return null;
  const closes = last + WHATSAPP_WINDOW_MS;
  if (closes <= Date.now()) {
    return (
      <p className="text-[13px] text-danger">{t('builder.bot.takeover.whatsappWindowClosed')}</p>
    );
  }
  return (
    <p className="text-[13px] text-muted">
      {t('builder.bot.takeover.whatsappWindowOpen', {
        time: formatDateTime(new Date(closes).toISOString(), language),
      })}
    </p>
  );
}

/** Почему ваш ответ не дошёл до клиента (код доставки с сервера). */
export function DeliveryNote({ delivery }: { delivery: string | undefined }) {
  const { t } = useTranslation();
  if (!delivery || delivery === 'sent' || delivery === 'in_chat') return null;
  const key: TranslationKey =
    delivery === 'blocked'
      ? 'builder.bot.takeover.notDelivered.blocked'
      : delivery === 'no_channel'
        ? 'builder.bot.takeover.notDelivered.noChannel'
        : delivery === 'outside_window'
          ? 'builder.bot.takeover.notDelivered.outsideWindow'
          : delivery === 'stopped'
            ? 'builder.bot.takeover.notDelivered.stopped'
            : 'builder.bot.takeover.notDelivered.other';
  return <p className="text-[12px] text-danger">{t(key)}</p>;
}

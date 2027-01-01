import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Link } from 'react-router-dom';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Spinner } from '@/components/ui/spinner';
import {
  closeLetter,
  decideBooking,
  decideFollowup,
  editDraft,
  fetchInbox,
  releaseConversation,
  sendDraft,
  sendOwnerReply,
  setBotLeadStatus,
  type InboxItem,
  type InboxView,
} from '@/features/builder/api';
import { deliveryProblemKey, newMessageId } from '@/features/builder/owner-reply';
import { useTranslation, type TranslationKey } from '@/i18n';
import { copyText } from '@/lib/clipboard';
import { formatDateTime } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { MailCard } from './mail-card';

/** Свежесть ленты: опрос раз в 15 секунд, пока вкладка видима (docs/PRODUCT_V2.md, 3.3). */
export const INBOX_POLL_MS = 15_000;
/** Исправленный черновик и ответ клиенту — тот же предел, что в «Диалогах». */
const TEXT_MAX = 1000;

const textareaClass =
  'w-full resize-y rounded-md border border-stroke-strong bg-canvas px-4 py-2.5 text-[16px] leading-6 text-text focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40';

const KIND_TONE: Record<InboxItem['kind'], BadgeTone> = {
  draft: 'warning',
  booking: 'warning',
  followup: 'warning',
  reply: 'info',
  lead: 'brand',
  mail: 'info',
};

type NoticeTone = 'success' | 'warning';

/** Ключ карточки: у разговора «ждёт ответа» своего id нет. */
const itemKey = (item: InboxItem) =>
  item.kind === 'reply' ? `reply:${item.conversationId}` : `${item.kind}:${item.id}`;

/** Разговор в кабинете агента: «Диалоги» откроют его сразу (`?conversation=`). */
const conversationHref = (solutionId: string, conversationId: string | null) =>
  conversationId
    ? `/solutions/${encodeURIComponent(solutionId)}?conversation=${encodeURIComponent(conversationId)}`
    : `/solutions/${encodeURIComponent(solutionId)}`;

/**
 * «Входящие» (docs/PRODUCT_V2.md, раздел 3, шаг 3a-2): один экран того, что ждёт владельца по всем
 * агентам, — черновики, записи на решение, разговоры, где клиент ждёт ответа, новые заявки.
 * Действия — прежние адреса кабинета. Всё, что написал клиент, показывается только текстом.
 */
export function InboxPage() {
  const { t } = useTranslation();
  return (
    <BuilderGate>
      <Page title={t('inbox.title')}>
        <InboxFeed />
        <MailCard />
      </Page>
    </BuilderGate>
  );
}

/**
 * Как открыть адрес кабинета из карточки. По умолчанию — ссылка внутри сайта; в Telegram Mini App
 * (вкладка «Входящие», шаг 3a-3) — сайт во внешнем браузере (`openLink`).
 */
const InboxOpenContext = createContext<((path: string) => void) | null>(null);

export function InboxOpenProvider({
  open,
  children,
}: {
  open: (path: string) => void;
  children: ReactNode;
}) {
  return <InboxOpenContext.Provider value={open}>{children}</InboxOpenContext.Provider>;
}

/** Ссылка на адрес кабинета: внутри сайта — `Link`, в Mini App — кнопка, открывающая сайт. */
function CabinetLink({
  to,
  className,
  children,
}: {
  to: string;
  className: string;
  children: ReactNode;
}) {
  const open = useContext(InboxOpenContext);
  if (open) {
    return (
      <button type="button" className={className} onClick={() => open(to)}>
        {children}
      </button>
    );
  }
  return (
    <Link to={to} className={className}>
      {children}
    </Link>
  );
}

/** Лента «Входящих» без заголовка страницы: на сайте (`/inbox`) и во вкладке Mini App. */
export function InboxFeed() {
  const { t } = useTranslation();
  const [view, setView] = useState<InboxView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<{ text: string; tone: NoticeTone } | null>(null);
  // Номер запроса: ответ старого опроса не затирает ленту после действия.
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const next = await fetchInbox();
      if (mine !== generation.current) return;
      setView(next);
      setError(null);
    } catch (caught) {
      if (mine === generation.current) setError(caught);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void load();
    }, INBOX_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  /** Карточка решена: убрать её сразу и перечитать ленту. */
  const done = (item: InboxItem, message: string | null, tone: NoticeTone = 'success') => {
    const key = itemKey(item);
    generation.current += 1;
    setView((current) =>
      current
        ? {
            ...current,
            items: current.items.filter((other) => itemKey(other) !== key),
            counts: { ...current.counts, [item.kind]: Math.max(0, current.counts[item.kind] - 1) },
          }
        : current,
    );
    setNotice(message ? { text: message, tone } : null);
    void load();
  };

  const waiting = view ? view.counts.draft + view.counts.booking + (view.counts.followup ?? 0) : 0;
  const human = view ? view.counts.reply + view.counts.lead + (view.counts.mail ?? 0) : 0;

  return (
    <>
      {view ? (
        <p className="mt-2 text-[17px] text-muted" aria-live="polite">
          {t('inbox.summary', { decide: waiting, human })}
        </p>
      ) : null}
      {notice ? (
        <p
          role="status"
          data-testid="inbox-notice"
          className={`mt-4 flex items-center gap-3 rounded-md px-4 py-3 text-[16px] leading-6 text-text ${
            notice.tone === 'success' ? 'bg-bar' : 'bg-warning-soft'
          }`}
        >
          {notice.tone === 'success' ? <PenTick /> : null}
          {notice.text}
        </p>
      ) : null}
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/inbox" />
        </div>
      ) : null}
      {view === null && !error ? (
        <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
          <Spinner /> {t('analysis.page.loading')}
        </p>
      ) : null}
      {view && view.items.length === 0 ? (
        <div className="panel mt-8">
          <p className="text-[16px] text-text">{t('inbox.empty.title')}</p>
          <p className="mt-1 text-[15px] leading-6 text-muted">{t('inbox.empty.text')}</p>
          <CabinetLink
            to="/solutions"
            className={`${buttonClasses({ variant: 'outline', size: 'sm' })} mt-4`}
          >
            {t('inbox.empty.agents')}
          </CabinetLink>
        </div>
      ) : null}
      {view && view.items.length > 0 ? (
        <ul className="mt-6 flex flex-col gap-8">
          {view.items.map((item) => (
            <li key={itemKey(item)}>
              <InboxCard
                item={item}
                onDone={(message, tone) => done(item, message, tone)}
                onStale={load}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {view?.truncated ? (
        <p className="mt-4 text-[14px] text-subtle">{t('inbox.truncated')}</p>
      ) : null}
    </>
  );
}

function InboxCard({
  item,
  onDone,
  onStale,
}: {
  item: InboxItem;
  /** Решено: убрать карточку; `message` — что сделано (строка над лентой). */
  onDone: (message: string | null, tone?: NoticeTone) => void;
  /** Отказ сервера (срок вышел, уже решено) — перечитать ленту. */
  onStale: () => Promise<void>;
}) {
  const { t, language } = useTranslation();
  const deadline =
    item.kind === 'draft' || item.kind === 'booking' || item.kind === 'followup'
      ? t('inbox.until', { time: formatDateTime(item.decideUntil, language) })
      : item.kind === 'reply'
        ? t('inbox.replyUntil', { time: formatDateTime(item.until, language) })
        : formatDateTime(item.kind === 'mail' ? item.at : item.createdAt, language);
  const source =
    item.kind === 'mail'
      ? item.account
      : item.kind === 'lead'
        ? item.solutionName
        : `${item.solutionName}, ${t(`builder.bot.booking.channel.${item.channel}` as TranslationKey)}`;

  return (
    <article
      aria-label={t(`inbox.kind.${item.kind}` as TranslationKey)}
      className="panel grid gap-x-8 gap-y-3 sm:grid-cols-[11rem_minmax(0,1fr)]"
    >
      {/* Слева — что это, от какого агента и до когда; справа — сам вопрос и решение. */}
      <div className="flex flex-col items-start gap-1 text-[15px] leading-5 max-sm:flex-row max-sm:flex-wrap max-sm:items-center max-sm:gap-x-3">
        <Badge tone={KIND_TONE[item.kind]}>{t(`inbox.kind.${item.kind}` as TranslationKey)}</Badge>
        <span className="min-w-0 break-words text-text sm:mt-1">{source}</span>
        <span className="text-muted">{deadline}</span>
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        {item.kind === 'draft' ? <DraftBody item={item} onDone={onDone} onStale={onStale} /> : null}
        {item.kind === 'booking' ? (
          <BookingBody item={item} onDone={onDone} onStale={onStale} />
        ) : null}
        {item.kind === 'followup' ? (
          <FollowupBody item={item} onDone={onDone} onStale={onStale} />
        ) : null}
        {item.kind === 'reply' ? <ReplyBody item={item} onDone={onDone} onStale={onStale} /> : null}
        {item.kind === 'lead' ? <LeadBody item={item} onDone={onDone} onStale={onStale} /> : null}
        {item.kind === 'mail' ? <MailBody item={item} onDone={onDone} onStale={onStale} /> : null}
      </div>
    </article>
  );
}

/** Галочка синей ручкой: решение принято. Рисуется один раз, когда появляется строка. */
function PenTick() {
  return (
    <svg
      viewBox="0 0 32 24"
      aria-hidden="true"
      className="pen-tick h-6 w-8 shrink-0 fill-none stroke-accent stroke-[2.5]"
    >
      <path pathLength={1} strokeLinecap="round" d="M3 13c3 2 5 5 7 9C14 13 20 6 29 2" />
    </svg>
  );
}

/** Подпись и текст клиента или агента — только текстом, переносы сохраняются. */
function Quote({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <p className="text-[14px] text-muted">{label}</p>
      <p className="mt-1 rounded-md bg-bar px-3 py-2 text-[16px] leading-6 break-words whitespace-pre-wrap text-text">
        {text}
      </p>
    </div>
  );
}

function OpenLink({
  solutionId,
  conversationId,
}: {
  solutionId: string;
  conversationId: string | null;
}) {
  const { t } = useTranslation();
  return (
    <CabinetLink
      to={conversationHref(solutionId, conversationId)}
      className={buttonClasses({ variant: 'ghost', size: 'sm' })}
    >
      {conversationId ? t('inbox.openConversation') : t('inbox.openAgent')}
    </CabinetLink>
  );
}

interface BodyProps<K extends InboxItem['kind']> {
  item: Extract<InboxItem, { kind: K }>;
  onDone: (message: string | null, tone?: NoticeTone) => void;
  onStale: () => Promise<void>;
}

/** Выполнить действие карточки: успех — `onDone`, отказ — ошибка в карточке и свежая лента. */
function useAction(onStale: () => Promise<void>) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
      void onStale();
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, run };
}

function DraftBody({ item, onDone, onStale }: BodyProps<'draft'>) {
  const { t } = useTranslation();
  const editId = useId();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.proposal.slice(0, TEXT_MAX));
  const { busy, error, run } = useAction(onStale);

  return (
    <>
      <Quote label={t('inbox.customer')} text={item.question} />
      {editing ? (
        <>
          <label htmlFor={editId} className="text-[14px] text-muted">
            {t('builder.bot.draft.editLabel')}
          </label>
          <textarea
            id={editId}
            rows={4}
            maxLength={TEXT_MAX}
            value={text}
            onChange={(event) => setText(event.target.value)}
            className={textareaClass}
          />
        </>
      ) : (
        <Quote label={t('inbox.proposal')} text={item.proposal} />
      )}
      {error ? <ErrorNotice error={error} redirect="/inbox" /> : null}
      <div className="flex flex-wrap gap-2">
        {editing ? (
          <>
            <Button
              size="sm"
              loading={busy === 'edit'}
              disabled={busy !== null || !text.trim()}
              onClick={() =>
                void run('edit', async () => {
                  await editDraft(item.solutionId, item.id, text.trim());
                  onDone(t('inbox.done.sent'));
                })
              }
            >
              {t('builder.bot.draft.sendEdited')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => setEditing(false)}
            >
              {t('builder.bot.draft.cancel')}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              loading={busy === 'send'}
              disabled={busy !== null}
              onClick={() =>
                void run('send', async () => {
                  await sendDraft(item.solutionId, item.id);
                  onDone(t('inbox.done.sent'));
                })
              }
            >
              {t('builder.bot.draft.send')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => setEditing(true)}
            >
              {t('builder.bot.draft.edit')}
            </Button>
            <OpenLink solutionId={item.solutionId} conversationId={item.conversationId} />
          </>
        )}
      </div>
    </>
  );
}

function BookingBody({ item, onDone, onStale }: BodyProps<'booking'>) {
  const { t, language } = useTranslation();
  const { busy, error, run } = useAction(onStale);
  const decide = (decision: 'confirm' | 'decline') =>
    void run(decision, async () => {
      const result = await decideBooking(item.solutionId, item.id, decision);
      onDone(result.message, result.outcome === 'expired' ? 'warning' : 'success');
    });

  return (
    <>
      <p className="t-section break-words">
        {t(`inbox.booking.${item.change}` as TranslationKey, {
          service: item.serviceName,
          time: formatDateTime(item.startsAt, language),
        })}
      </p>
      <p className="text-[14px] break-words text-muted">
        {t('inbox.booking.customer', { name: item.customerName })}
        {item.external ? (
          <span className="block">{t('builder.bot.booking.pending.check')}</span>
        ) : null}
      </p>
      {error ? <ErrorNotice error={error} redirect="/inbox" /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          loading={busy === 'confirm'}
          disabled={busy !== null}
          onClick={() => decide('confirm')}
        >
          {t('builder.bot.booking.confirm')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          loading={busy === 'decline'}
          disabled={busy !== null}
          onClick={() => decide('decline')}
        >
          {t('builder.bot.booking.decline')}
        </Button>
        <OpenLink solutionId={item.solutionId} conversationId={item.conversationId} />
      </div>
    </>
  );
}

/**
 * Напоминание замолчавшему клиенту. Первое отправляет Ketner по кнопке; второе и третье — вы сами:
 * скопировать, открыть чат, отметить «Я отправил».
 */
function FollowupBody({ item, onDone, onStale }: BodyProps<'followup'>) {
  const { t } = useTranslation();
  const { busy, error, run } = useAction(onStale);
  const [copied, setCopied] = useState(false);
  const decide = (action: 'send' | 'owner-sent' | 'dismiss', done: TranslationKey) =>
    void run(action, async () => {
      await decideFollowup(item.solutionId, item.id, action);
      onDone(t(done));
    });

  return (
    <>
      <Quote label={t('inbox.customer')} text={item.question} />
      <Quote label={t('inbox.followup.text')} text={item.proposal} />
      {item.delivery === 'owner' ? (
        <p className="text-[14px] leading-5 text-subtle">{t('inbox.followup.ownerHint')}</p>
      ) : null}
      {error ? <ErrorNotice error={error} redirect="/inbox" /> : null}
      <div className="flex flex-wrap gap-2">
        {item.delivery === 'bot' ? (
          <Button
            size="sm"
            loading={busy === 'send'}
            disabled={busy !== null}
            onClick={() => decide('send', 'inbox.done.followupSent')}
          >
            {t('builder.bot.draft.send')}
          </Button>
        ) : (
          <>
            <Button
              size="sm"
              onClick={() => void copyText(item.proposal).then((ok) => setCopied(ok))}
            >
              {t(copied ? 'inbox.followup.copied' : 'inbox.followup.copy')}
            </Button>
            {item.chatUrl ? (
              <a href={item.chatUrl} className={buttonClasses({ variant: 'outline', size: 'sm' })}>
                {t('inbox.followup.openChat')}
              </a>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              loading={busy === 'owner-sent'}
              disabled={busy !== null}
              onClick={() => decide('owner-sent', 'inbox.done.followupOwnerSent')}
            >
              {t('inbox.followup.ownerSent')}
            </Button>
          </>
        )}
        <Button
          size="sm"
          variant="ghost"
          loading={busy === 'dismiss'}
          disabled={busy !== null}
          onClick={() => decide('dismiss', 'inbox.done.followupDismissed')}
        >
          {t('inbox.followup.dismiss')}
        </Button>
        <OpenLink solutionId={item.solutionId} conversationId={item.conversationId} />
      </div>
    </>
  );
}

function ReplyBody({ item, onDone, onStale }: BodyProps<'reply'>) {
  const { t } = useTranslation();
  const replyId = useId();
  const [text, setText] = useState('');
  // Один id на сообщение: повтор того же запроса клиенту второй раз не уходит.
  const messageId = useRef(newMessageId());
  const { busy, error, run } = useAction(onStale);

  return (
    <>
      <Quote label={t('inbox.customer')} text={item.lastMessage} />
      <label htmlFor={replyId} className="text-[14px] text-muted">
        {t('builder.bot.takeover.replyLabel')}
      </label>
      <textarea
        id={replyId}
        rows={3}
        maxLength={TEXT_MAX}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className={textareaClass}
      />
      {error ? <ErrorNotice error={error} redirect="/inbox" /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          loading={busy === 'reply'}
          disabled={busy !== null || !text.trim()}
          onClick={() =>
            void run('reply', async () => {
              const result = await sendOwnerReply(
                item.solutionId,
                item.conversationId,
                text.trim(),
                messageId.current,
              );
              messageId.current = newMessageId();
              // Ответ сохранён в разговоре в любом случае; не дошёл — причина в строке над лентой.
              const problem = deliveryProblemKey(result.message.delivery);
              onDone(problem ? t(problem) : t('inbox.done.sent'), problem ? 'warning' : 'success');
            })
          }
        >
          {t('builder.bot.takeover.send')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          loading={busy === 'release'}
          disabled={busy !== null}
          onClick={() =>
            void run('release', async () => {
              await releaseConversation(item.solutionId, item.conversationId);
              onDone(t('inbox.done.released'));
            })
          }
        >
          {t('builder.bot.takeover.release')}
        </Button>
        <OpenLink solutionId={item.solutionId} conversationId={item.conversationId} />
      </div>
    </>
  );
}

function LeadBody({ item, onDone, onStale }: BodyProps<'lead'>) {
  const { t } = useTranslation();
  const { busy, error, run } = useAction(onStale);

  return (
    <>
      <p className="t-section break-words">
        {item.name}
        {item.contact ? (
          <span className="ml-3 font-sans text-[16px] font-normal">{item.contact}</span>
        ) : null}
      </p>
      {item.question ? <Quote label={t('inbox.customer')} text={item.question} /> : null}
      {error ? <ErrorNotice error={error} redirect="/inbox" /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          loading={busy === 'done'}
          disabled={busy !== null}
          onClick={() =>
            void run('done', async () => {
              await setBotLeadStatus(item.solutionId, item.id, 'done');
              onDone(t('inbox.done.lead'));
            })
          }
        >
          {t('builder.bot.leads.markDone')}
        </Button>
        <OpenLink solutionId={item.solutionId} conversationId={item.conversationId} />
      </div>
    </>
  );
}

/**
 * Письмо, которому нужен ответ. Отправляет владелец из своей почты: скопировать готовый текст, ответить,
 * отметить «Я ответил». Всё из письма — только текстом: ссылки в нём не нажимаются.
 */
function MailBody({ item, onDone, onStale }: BodyProps<'mail'>) {
  const { t } = useTranslation();
  const { busy, error, run } = useAction(onStale);
  const [copied, setCopied] = useState(false);
  // В Mini App `mailto:` не открывается: там — скопировать и ответить в своей почте.
  const inMiniApp = useContext(InboxOpenContext) !== null;
  const close = (action: 'replied' | 'dismiss', done: TranslationKey) =>
    void run(action, async () => {
      await closeLetter(item.id, action);
      onDone(t(done));
    });

  return (
    <>
      <div className="text-[15px] leading-6 break-words text-text">
        <p>
          {item.fromName ? `${item.fromName}, ` : ''}
          {item.fromAddress}
        </p>
        {item.subject ? <p className="font-medium">{item.subject}</p> : null}
      </div>
      {item.summary ? <Quote label={t('inbox.mail.summary')} text={item.summary} /> : null}
      {!item.sorted ? (
        <p className="text-[14px] leading-5 text-subtle">{t('inbox.mail.unsorted')}</p>
      ) : null}
      {item.text ? (
        <details open={!item.summary}>
          <summary className="cursor-pointer text-[14px] text-muted">
            {t('inbox.mail.text')}
          </summary>
          <p className="mt-1 text-[15px] leading-6 break-words whitespace-pre-wrap text-text">
            {item.text}
          </p>
        </details>
      ) : null}
      {item.proposal ? (
        <Quote label={t('inbox.mail.proposal')} text={item.proposal} />
      ) : item.sorted ? (
        <p className="text-[14px] leading-5 text-subtle">{t('inbox.mail.noDraft')}</p>
      ) : null}
      <p className="text-[14px] leading-5 break-words text-subtle">
        {item.replyTo
          ? t('inbox.mail.replyTo', { address: item.replyTo })
          : t('inbox.mail.noReply')}
      </p>
      {error ? <ErrorNotice error={error} redirect="/inbox" /> : null}
      <div className="flex flex-wrap gap-2">
        {item.proposal ? (
          <Button
            size="sm"
            onClick={() => void copyText(item.proposal!).then((ok) => setCopied(ok))}
          >
            {t(copied ? 'inbox.followup.copied' : 'inbox.mail.copy')}
          </Button>
        ) : null}
        {item.replyTo && !inMiniApp ? (
          <a
            href={mailtoHref(item.replyTo, item.subject)}
            className={buttonClasses({ variant: 'outline', size: 'sm' })}
          >
            {t('inbox.mail.open')}
          </a>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          loading={busy === 'replied'}
          disabled={busy !== null}
          onClick={() => close('replied', 'inbox.done.mailReplied')}
        >
          {t('inbox.mail.replied')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          loading={busy === 'dismiss'}
          disabled={busy !== null}
          onClick={() => close('dismiss', 'inbox.done.mailDismissed')}
        >
          {t('inbox.mail.dismiss')}
        </Button>
      </div>
    </>
  );
}

/** Новое письмо с адресом и темой. Текст не кладём: длинный русский текст в ссылке обрезается. */
function mailtoHref(address: string, subject: string | null): string {
  const title = subject && !/^re:/i.test(subject) ? `Re: ${subject}` : (subject ?? '');
  const to = address.split('@').map(encodeURIComponent).join('@');
  return `mailto:${to}${title ? `?subject=${encodeURIComponent(title)}` : ''}`;
}

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { Spinner } from '@/components/ui/spinner';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import {
  DEMO_MAX_CHARS,
  DEMO_MAX_QUESTIONS,
  DemoApiError,
  fetchDemoAgents,
  sendDemoMessage,
  type DemoAgent,
  type DemoTurn,
} from '@/features/demo/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { appHomePath } from '@/lib/product-switches';
import { useInView } from '@/lib/use-in-view';

interface DemoMessage extends DemoTurn {
  id: number;
  offerContact?: boolean;
}

/** Разговор с одним агентом. Хранится в разделе: вкладка закрывается — разговор остаётся. */
interface ChatState {
  messages: DemoMessage[];
  draft: string;
  sending: boolean;
  error: TranslationKey | null;
}

const EMPTY_CHAT: ChatState = { messages: [], draft: '', sending: false, error: null };
type UpdateChat = (change: (chat: ChatState) => ChatState) => void;

let nextMessageId = 1;

/**
 * «Попробуйте агента» (очередь E, docs/DEMO_AGENTS.md): по демо-агенту на нишу, бизнесы вымышленные.
 * Каталог запрашивается, когда раздел подходит к экрану. Пока он не пришёл, раздела нет; если демо
 * выключено (`DEMO_AGENTS_ENABLED=false`) или сервер недоступен — главная выглядит как раньше.
 * Разговор живёт только в этой вкладке браузера, сервер его не хранит.
 */
export function DemoAgentsSection() {
  const { t, language } = useTranslation();
  const [agents, setAgents] = useState<DemoAgent[] | null>(null);
  const [selected, setSelected] = useState('');
  // Разговоры этого языка: ответ, пришедший после смены языка, в новые разговоры не попадает.
  const [chats, setChats] = useState<{ language: string; byAgent: Record<string, ChatState> }>({
    language,
    byAgent: {},
  });
  const update = useCallback(
    (id: string): UpdateChat =>
      (change) =>
        setChats((all) =>
          all.language === language
            ? { language, byAgent: { ...all.byAgent, [id]: change(all.byAgent[id] ?? EMPTY_CHAT) } }
            : all,
        ),
    [language],
  );

  // Каталог — когда раздел почти на экране: кто не листает вниз, лишнего запроса не делает.
  const [sentinel, near] = useInView<HTMLDivElement>({ rootMargin: '600px 0px' });

  useEffect(() => {
    if (!near) return;
    let alive = true;
    // Новый язык — новые агенты и разговоры с чистого листа.
    setAgents(null);
    setChats({ language, byAgent: {} });
    fetchDemoAgents(language)
      .then((list) => {
        if (!alive) return;
        setAgents(list);
        setSelected((current) =>
          list.some((agent) => agent.id === current) ? current : (list[0]?.id ?? ''),
        );
      })
      .catch(() => {
        if (alive) setAgents([]);
      });
    return () => {
      alive = false;
    };
  }, [language, near]);

  if (!agents || agents.length === 0) return <div ref={sentinel} aria-hidden="true" />;

  return (
    <section id="demo" aria-labelledby="demo-title" className="scroll-mt-24">
      <h2
        id="demo-title"
        className="text-[clamp(1.5rem,1.2vw+1.1rem,2rem)] leading-tight font-[480] tracking-[-0.025em] text-text"
      >
        {t('demoAgents.title')}
      </h2>
      <p className="mt-3 max-w-[44rem] text-[16px] leading-[1.6] text-muted">
        {t('demoAgents.lead')}
      </p>

      <Tabs value={selected} onValueChange={setSelected} className="mt-8 gap-4">
        <TabList
          aria-label={t('demoAgents.tabs')}
          className="flex w-full gap-1 overflow-x-auto overscroll-x-contain rounded-xl bg-surface p-1.5 sm:flex-wrap"
        >
          {agents.map((agent) => (
            <Tab
              key={agent.id}
              value={agent.id}
              className="min-h-10 shrink-0 justify-center rounded-md px-3 text-[14px] whitespace-nowrap sm:flex-1"
            >
              {agent.label}
            </Tab>
          ))}
        </TabList>
        {agents.map((agent) => (
          <TabPanel key={agent.id} value={agent.id} className="mt-0">
            <DemoChat
              agent={agent}
              chat={(chats.language === language && chats.byAgent[agent.id]) || EMPTY_CHAT}
              update={update(agent.id)}
            />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  );
}

const ERROR_KEYS: Record<string, TranslationKey> = {
  rate_limited: 'demoAgents.error.rateLimited',
  demo_daily_limit: 'demoAgents.error.busy',
  demo_busy: 'demoAgents.error.busy',
  demo_unavailable: 'demoAgents.error.unavailable',
  network_error: 'demoAgents.error.network',
};

function DemoChat({
  agent,
  chat,
  update,
}: {
  agent: DemoAgent;
  chat: ChatState;
  update: UpdateChat;
}) {
  const { t, language } = useTranslation();
  const inputId = useId();
  const listRef = useRef<HTMLOListElement>(null);
  const { messages, draft, sending, error } = chat;

  const asked = messages.filter((message) => message.role === 'user').length;
  const finished = asked >= DEMO_MAX_QUESTIONS;

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages, sending]);

  const send = async (text: string) => {
    const content = text.trim().slice(0, DEMO_MAX_CHARS);
    if (!content || sending || finished) return;
    const question: DemoMessage = { id: nextMessageId++, role: 'user', content };
    const history = [...messages, question];
    update(() => ({ messages: history, draft: '', sending: true, error: null }));
    try {
      const answer = await sendDemoMessage(
        agent.id,
        language,
        history.map(({ role, content: body }) => ({ role, content: body })),
      );
      const reply: DemoMessage = {
        id: nextMessageId++,
        role: 'assistant',
        content: answer.reply,
        offerContact: answer.offerContact,
      };
      update((current) => ({ ...current, messages: [...history, reply], sending: false }));
    } catch (caught) {
      // Вопрос без ответа не остаётся в истории: он возвращается в поле, можно отправить снова.
      const code = caught instanceof DemoApiError ? caught.code : 'unknown_error';
      update((current) => ({
        messages,
        draft: current.draft || content,
        sending: false,
        error: ERROR_KEYS[code] ?? 'demoAgents.error.busy',
      }));
    }
  };

  const setDraft = (value: string) => update((current) => ({ ...current, draft: value }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send(draft);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(draft);
    }
  };
  const restart = () => update(() => EMPTY_CHAT);

  return (
    <div className="flex flex-col overflow-hidden rounded-xl border border-stroke bg-canvas">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-stroke px-4 py-3">
        <h3 className="min-w-0 truncate text-[16px] font-medium text-text">{agent.name}</h3>
        <span className="shrink-0 rounded-full border border-warning/40 bg-warning-soft px-2.5 py-0.5 text-[12px] font-medium text-text">
          {t('demoAgents.badge')}
        </span>
      </header>

      <p className="border-b border-stroke bg-surface px-4 py-2.5 text-[13px] leading-5 text-muted">
        {t('demoAgents.notice')}
      </p>

      <ol
        ref={listRef}
        aria-live="polite"
        aria-label={agent.name}
        className="flex h-[22rem] flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-4"
      >
        <Bubble role="assistant" label={agent.name}>
          {agent.greeting}
        </Bubble>
        {messages.map((message) => (
          <Bubble
            key={message.id}
            role={message.role}
            label={message.role === 'user' ? t('botPage.you') : agent.name}
          >
            {message.content}
            {message.offerContact ? (
              <span className="mt-2 block rounded-lg border border-dashed border-accent/40 bg-accent-soft px-3 py-2 text-[13px] leading-5 text-text">
                {t('demoAgents.formNote')}
              </span>
            ) : null}
          </Bubble>
        ))}
        {sending ? (
          <li className="flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('botPage.thinking')}
          </li>
        ) : null}
      </ol>

      <div className="border-t border-stroke px-4 pt-3 pb-4">
        {messages.length === 0 && agent.quickReplies.length > 0 ? (
          <div className="mb-3 flex flex-wrap gap-2">
            {agent.quickReplies.map((reply) => (
              <button
                key={reply}
                type="button"
                disabled={sending}
                onClick={() => void send(reply)}
                className="min-h-9 rounded-full border border-stroke bg-surface px-3.5 py-1.5 text-[14px] text-text hover:border-stroke-strong focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none disabled:opacity-60"
              >
                {reply}
              </button>
            ))}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="mb-2 text-[14px] text-danger">
            {t(error)}
          </p>
        ) : null}
        {finished ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <p className="text-[14px] leading-6 text-muted sm:flex-1">{t('demoAgents.finished')}</p>
            <Button type="button" variant="outline" onClick={restart}>
              {t('demoAgents.restart')}
            </Button>
          </div>
        ) : (
          <form onSubmit={submit} className="flex items-end gap-2">
            <label htmlFor={inputId} className="sr-only">
              {t('demoAgents.input')}
            </label>
            <textarea
              id={inputId}
              value={draft}
              rows={1}
              maxLength={DEMO_MAX_CHARS}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t('demoAgents.placeholder')}
              className="max-h-36 min-h-11 flex-1 resize-none rounded-xl border border-stroke bg-surface px-4 py-2.5 text-[16px] leading-6 text-text [field-sizing:content] placeholder:text-subtle focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
            <Button type="submit" loading={sending} disabled={sending || !draft.trim()}>
              {t('botPage.send')}
            </Button>
          </form>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[13px] text-subtle">
          <span>{t('demoAgents.counter', { asked, max: DEMO_MAX_QUESTIONS })}</span>
          <Link to={appHomePath()} className={buttonClasses({ variant: 'primary', size: 'sm' })}>
            {t('demoAgents.cta')}
          </Link>
        </div>
      </div>
    </div>
  );
}

function Bubble({
  role,
  label,
  children,
}: {
  role: 'user' | 'assistant';
  label: string;
  children: ReactNode;
}) {
  return (
    <li className={cn('flex flex-col', role === 'user' ? 'items-end' : 'items-start')}>
      <p
        className={cn(
          'max-w-[85%] rounded-2xl px-4 py-2.5 text-[15px] leading-6 break-words whitespace-pre-wrap',
          role === 'user'
            ? 'bg-accent-soft text-text'
            : 'border border-stroke bg-surface text-text',
        )}
      >
        <span className="sr-only">{label}: </span>
        {children}
      </p>
    </li>
  );
}

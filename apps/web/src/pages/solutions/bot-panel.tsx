import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { buttonClasses } from '@/components/ui/button-classes';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { ThumbsDownIcon, ThumbsUpIcon } from '@/components/icons';
import { Spinner } from '@/components/ui/spinner';
import {
  BOT_LIMITS,
  fetchBot,
  deleteBotConversation,
  fetchBotConversation,
  fetchBotDiagram,
  listBotConversations,
  listBotLeads,
  rateBotMessage,
  saveBot,
  saveCase,
  LIMITS,
  setBotLeadStatus,
  type BotConversationView,
  type BotDiagram,
  type BotLeadView,
  type BotMessageRating,
  type BotMessageView,
  type BotOverview,
  type BotReplyDraftView,
  type BotSettings,
  type BotSettingsPatch,
  type ConversationChannel,
  type ConversationTakeover,
  type SolutionDetails,
  type SolutionStatus,
} from '@/features/builder/api';
import { wizardLaunchPath } from '@/features/builder/wizard';
import { TIERS } from '@/features/billing/tiers';
import { correctionCaseInput, correctionCriteria } from '@/features/builder/correction-case';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { formatDateTime } from '@/lib/format-date';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BotLinkAndQr, BotSiteInstall } from './bot-install';
import { BotPreviewChat } from './bot-preview-chat';
import { BookingSection } from './booking-section';
import { ConversationTakeoverPanel, DeliveryNote } from './conversation-takeover';
import { DiscountSection } from './discount-section';
import { DraftCard, DraftModeSection } from './draft-review';
import { EmptyState } from './empty-state';
import { GoogleSheetCard } from './google-sheet-card';
import { NotionTemplateCard } from './notion-card';
import { GoogleTemplatesCard } from './google-templates-card';
import { AmocrmCard } from './amocrm-card';
import { amocrmApi, type AmocrmLeadDelivery } from '@/features/amocrm/api';
import {
  GMAIL_TEMPLATE_ID,
  googleTemplatesApi,
  type CalendarLeadDelivery,
} from '@/features/google-templates/api';
import { TelegramChannelCard } from './telegram-channel-card';
import { WhatsAppChannelCard } from './whatsapp-channel-card';
import { TelegramBusinessCard } from './telegram-business-card';
import { telegramBusinessApi } from '@/features/telegram-business/api';
import { ProcessDiagram } from './process-diagram';
import { googleSheetsApi, type LeadDeliveryState } from '@/features/google/api';
import { notionApi, type NotionLeadDelivery } from '@/features/notion/api';

/**
 * Кабинет бота для клиентов (этап B): где живёт бот (ссылка, QR, код для сайта), расход за
 * сегодня, проба «как клиент», заявки, диалоги с исправлением ответов, настройки страницы.
 * Поведение бота (знания, тон, запреты) — в общих настройках версиями, как у помощника.
 */
export function BotPanel({
  details,
  onDetails,
}: {
  details: SolutionDetails;
  /** Вопрос из 👎 добавлен в «Проверку агента»: свежие данные решения (тест-кейсы). */
  onDetails?: (details: SolutionDetails) => void;
}) {
  const id = details.solution.id;
  const [overview, setOverview] = useState<BotOverview | null>(null);
  const [error, setError] = useState<unknown>(null);

  const refresh = useCallback(async () => {
    try {
      setOverview(await fetchBot(id));
    } catch (caught) {
      setError(caught);
    }
  }, [id]);
  useEffect(() => {
    void refresh();
  }, [refresh, details.solution.status]);

  const [settingsSaved, setSettingsSaved] = useState(false);
  // Разговоры, у которых есть записи агента-работника: окно удаления разговора о них говорит.
  const [bookingConversations, setBookingConversations] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Разговор удалён — заявки из него тоже: список заявок и счётчики загружаются заново.
  const [leadsVersion, setLeadsVersion] = useState(0);
  const save = async (patch: BotSettingsPatch) => {
    setOverview(await saveBot(id, patch));
  };

  if (!overview) {
    return error ? (
      <div className="mt-6">
        <ErrorNotice error={error} redirect={`/solutions/${id}`} />
      </div>
    ) : (
      <p className="mt-6 flex items-center gap-2 text-[14px] text-muted">
        <Spinner />
      </p>
    );
  }
  return (
    <>
      <ShareSection details={details} overview={overview} onRefresh={refresh} />
      <PreviewSection id={id} />
      <DiagramSection id={id} overview={overview} />
      <LeadsSection
        key={leadsVersion}
        id={id}
        status={details.solution.status}
        overview={overview}
        onSave={save}
      />
      <BookingSection id={id} onConversations={setBookingConversations} />
      <ConversationsSection
        id={id}
        status={details.solution.status}
        overview={overview}
        bookingConversations={bookingConversations}
        casesLeft={LIMITS.cases - details.cases.length}
        onAddCase={async (input, criteria) => {
          const next = await saveCase(id, { input, criteria });
          onDetails?.(next);
        }}
        onSave={save}
        onDeleted={() => {
          setLeadsVersion((value) => value + 1);
          void refresh();
        }}
      />
      {/* Настройки пересобираются после любого сохранения (и исправления из диалога). */}
      <SettingsSection
        key={settingsKey(overview.settings)}
        solutionId={id}
        overview={overview}
        saved={settingsSaved}
        onEdit={() => setSettingsSaved(false)}
        onSave={async (patch) => {
          await save(patch);
          setSettingsSaved(true);
        }}
      />
    </>
  );
}

/**
 * Ключ формы настроек: пересобрать её после сохранения настроек, но не после переключателей
 * уведомлений о заявках — они сохраняются сразу и не сбрасывают несохранённые правки формы.
 */
function settingsKey({ leadNotify: _ignored, ...rest }: BotSettings): string {
  return JSON.stringify(rest);
}

function Section({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <section className="mt-10 border-t border-stroke pt-8">
      <h2 className="text-[20px] font-medium tracking-[-0.01em] text-text">{title}</h2>
      {lead ? <p className="mt-2 text-[14px] leading-6 text-muted">{lead}</p> : null}
      {children}
    </section>
  );
}

const inputClass =
  'h-11 w-full rounded-xl border border-stroke bg-surface px-4 text-[16px] text-text placeholder:text-subtle focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40';
const textareaClass =
  'block w-full resize-y rounded-xl border border-stroke bg-surface px-4 py-3 text-[16px] leading-6 text-text placeholder:text-subtle focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40';

// ─── Схема ───────────────────────────────────────────────────────────────────

/** Схема только для чтения; перестраивается после каждого сохранения настроек (новый overview). */
function DiagramSection({ id, overview }: { id: string; overview: BotOverview }) {
  const { t } = useTranslation();
  const [diagram, setDiagram] = useState<BotDiagram | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    fetchBotDiagram(id).then(
      (value) => {
        if (current) setDiagram(value);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [id, overview]);
  // Старый сервер без схемы или сбой — раздела нет: остальная страница работает.
  if (failed || !diagram) return null;
  return (
    <Section title={t('builder.bot.diagram.title')} lead={t('builder.bot.diagram.lead')}>
      <ProcessDiagram diagram={diagram} />
    </Section>
  );
}

// ─── Где живёт бот и расход ──────────────────────────────────────────────────

function ShareSection({
  details,
  overview,
  onRefresh,
}: {
  details: SolutionDetails;
  overview: BotOverview;
  onRefresh: () => Promise<void>;
}) {
  const translator = useTranslation();
  const { t } = translator;
  const status = details.solution.status;
  return (
    <Section title={t('builder.bot.share.title')} lead={t('builder.bot.lead')}>
      {status !== 'active' ? (
        <p className="mt-4 rounded-xl border border-warning/25 bg-warning-soft px-4 py-3 text-[14px] leading-6 text-text">
          {status === 'draft' ? t('builder.bot.share.draft') : t('builder.bot.share.paused')}
        </p>
      ) : null}
      {/* Ссылка и QR — первыми: у многих клиентов сайта нет (P10). */}
      <BotLinkAndQr overview={overview} />
      <BotSiteInstall overview={overview} onCheck={onRefresh} />
      {/* Свой бот в Telegram (канал закрыт для аккаунта — 503 — карточки нет). */}
      <TelegramChannelCard solutionId={details.solution.id} />
      {/* WhatsApp — пока пилот (канал закрыт для аккаунта — 503 — карточки нет). */}
      <WhatsAppChannelCard solutionId={details.solution.id} />
      {/* Личный Telegram владельца (Telegram Business; закрыто для аккаунта — карточки нет). */}
      <TelegramBusinessCard solutionId={details.solution.id} />

      <h3 className="mt-8 text-[16px] font-medium text-text">{t('builder.bot.today.title')}</h3>
      <dl className="mt-3 grid grid-cols-2 gap-3">
        {(
          [
            ['builder.bot.today.replies', String(overview.today.replies)],
            ['builder.bot.today.leads', String(overview.today.newLeads)],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="rounded-xl border border-stroke bg-surface px-4 py-3">
            <dt className="text-[13px] text-subtle">{t(label)}</dt>
            <dd className="mt-1 text-[18px] font-medium text-text tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {overview.requests?.tier && overview.requests.included !== null ? (
        // Тариф назначен (P3): сколько обращений посетителей засчитано в этом месяце.
        <p className="mt-3 text-[14px] leading-6 text-text tabular-nums">
          {t('builder.bot.requests', {
            used: overview.requests.used.toLocaleString(
              translator.language === 'en' ? 'en-US' : 'ru-RU',
            ),
            included: overview.requests.included.toLocaleString(
              translator.language === 'en' ? 'en-US' : 'ru-RU',
            ),
          })}
        </p>
      ) : null}
      {overview.requests ? <TierUsageNotice requests={overview.requests} /> : null}
    </Section>
  );
}

/**
 * Предупреждение об объёме тарифа (раздел 3 docs/SUBSCRIPTION_PRICING_DESIGN.md): при 80%, в
 * льготном объёме, в режиме заявок и без тарифа. Только при включённых тарифах — до этого
 * ограничений нет. Письмо о 80% и о режиме заявок уходит владельцу отдельно (billing/tier-alerts.ts).
 */
export function TierUsageNotice({ requests }: { requests: NonNullable<BotOverview['requests']> }) {
  const translator = useTranslation();
  const { t, language } = translator;
  if (!requests.enforced) return null;
  const locale = language === 'en' ? 'en-US' : 'ru-RU';
  const number = (value: number) => value.toLocaleString(locale);
  const lastDay = new Date(Date.parse(requests.periodEnd) - 86_400_000).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
  const tier = TIERS.find((item) => item.id === requests.tier);
  let text: string | null = null;
  let danger = false;
  if (requests.state === 'no_tier') {
    text = t('builder.bot.tier.noTier');
    danger = true;
  } else if (requests.state === 'leads_only') {
    text = t('builder.bot.tier.leadsOnly', { date: lastDay });
    danger = true;
  } else if (requests.state === 'grace' && requests.limit !== null) {
    text = t('builder.bot.tier.grace', { limit: number(requests.limit), date: lastDay });
  } else if (requests.state === 'warning' && requests.included) {
    text = t('builder.bot.tier.warning', {
      percent: Math.floor((requests.used / requests.included) * 100),
      tier: tier?.name ?? '',
      limit: number(requests.limit ?? requests.included),
      date: lastDay,
    });
  }
  if (!text) return null;
  return (
    <div
      role="status"
      data-testid="tier-usage-notice"
      className={cn(
        'mt-3 flex flex-col gap-2 rounded-xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between',
        danger ? 'border-danger/30 bg-danger-soft' : 'border-warning/40 bg-warning-soft',
      )}
    >
      <p className="text-[14px] leading-6 text-text">{text}</p>
      <Link
        to="/contacts?topic=payment"
        className={buttonClasses({
          variant: danger ? 'primary' : 'outline',
          size: 'sm',
          className: 'shrink-0 self-start sm:self-auto',
        })}
      >
        {t('builder.bot.tier.contact')}
      </Link>
    </div>
  );
}

// ─── Проба «как клиент» ──────────────────────────────────────────────────────

function PreviewSection({ id }: { id: string }) {
  const { t } = useTranslation();
  return (
    <Section title={t('builder.bot.preview.title')} lead={t('builder.bot.preview.lead')}>
      <BotPreviewChat id={id} />
    </Section>
  );
}

// ─── Заявки ──────────────────────────────────────────────────────────────────

function LeadsSection({
  id,
  status,
  overview,
  onSave,
}: {
  id: string;
  status: SolutionStatus;
  overview: BotOverview;
  onSave: (patch: Partial<BotSettings>) => Promise<void>;
}) {
  const { t, language } = useTranslation();
  const [leads, setLeads] = useState<BotLeadView[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  // Google Таблица (этап F): открыта ли для этого аккаунта, решает сервер (переключатель или пилот,
  // шаг 5a) — карточка узнаёт это первым запросом статуса; 503 — ни карточки, ни отметок.
  const [sheets, setSheets] = useState(false);
  const [deliveries, setDeliveries] = useState<Record<string, LeadDeliveryState>>({});
  const loadDeliveries = useCallback(() => {
    if (!sheets) return;
    googleSheetsApi.deliveries(id).then(setDeliveries, () => setDeliveries({}));
  }, [id, sheets]);
  useEffect(() => {
    listBotLeads(id).then(setLeads, setError);
    loadDeliveries();
  }, [id, loadDeliveries]);

  // Шаблон «Заявка → Notion» (N8N_TEMPLATES, шаг 5c): открыт ли для аккаунта, решает сервер (503 —
  // ни карточки, ни отметок). Отметки — по строке на каждый шаблон, бравшийся за заявку.
  const [notion, setNotion] = useState(false);
  const [notionDeliveries, setNotionDeliveries] = useState<Record<string, NotionLeadDelivery[]>>(
    {},
  );
  const leadIds = leads?.map((lead) => lead.id).join(',') ?? '';
  const loadNotionDeliveries = useCallback(() => {
    if (!notion || !leadIds) return;
    notionApi.deliveries(leadIds.split(',')).then(
      (result) => setNotionDeliveries(result.deliveries),
      () => setNotionDeliveries({}),
    );
  }, [notion, leadIds]);
  useEffect(() => {
    loadNotionDeliveries();
  }, [loadNotionDeliveries]);

  const retryNotion = async (deploymentId: string, leadId: string) => {
    setError(null);
    try {
      await notionApi.retry(deploymentId, leadId);
    } catch (caught) {
      setError(caught);
    }
    loadNotionDeliveries();
  };

  // Шаблоны Google (шаг 7b-2): только пилот; 503 — ни карточки, ни отметок.
  const [googleTemplates, setGoogleTemplates] = useState(false);
  const [calendarDeliveries, setCalendarDeliveries] = useState<
    Record<string, CalendarLeadDelivery[]>
  >({});
  const loadCalendarDeliveries = useCallback(() => {
    if (!googleTemplates || !leadIds) return;
    googleTemplatesApi.deliveries(leadIds.split(',')).then(
      (result) => setCalendarDeliveries(result.deliveries),
      () => setCalendarDeliveries({}),
    );
  }, [googleTemplates, leadIds]);
  useEffect(() => {
    loadCalendarDeliveries();
  }, [loadCalendarDeliveries]);

  const retryCalendar = async (deploymentId: string, leadId: string) => {
    setError(null);
    try {
      await googleTemplatesApi.retry(deploymentId, leadId);
    } catch (caught) {
      setError(caught);
    }
    loadCalendarDeliveries();
  };

  // «Заявка → amoCRM» (шаг C2): только пилот; 503 — ни карточки, ни отметок.
  const [amocrm, setAmocrm] = useState(false);
  const [amocrmDeliveries, setAmocrmDeliveries] = useState<Record<string, AmocrmLeadDelivery[]>>(
    {},
  );
  const loadAmocrmDeliveries = useCallback(() => {
    if (!amocrm || !leadIds) return;
    amocrmApi.deliveries(leadIds.split(',')).then(
      (result) => setAmocrmDeliveries(result.deliveries),
      () => setAmocrmDeliveries({}),
    );
  }, [amocrm, leadIds]);
  useEffect(() => {
    loadAmocrmDeliveries();
  }, [loadAmocrmDeliveries]);

  const retryAmocrm = async (deploymentId: string, leadId: string) => {
    setError(null);
    try {
      await amocrmApi.retry(deploymentId, leadId);
    } catch (caught) {
      setError(caught);
    }
    loadAmocrmDeliveries();
  };

  const retryDelivery = async (leadId: string) => {
    setError(null);
    try {
      const { state } = await googleSheetsApi.retryLead(leadId);
      if (state) setDeliveries((current) => ({ ...current, [leadId]: state }));
    } catch (caught) {
      setError(caught);
    }
  };

  const toggle = async (lead: BotLeadView) => {
    setError(null);
    try {
      const next = await setBotLeadStatus(id, lead.id, lead.status === 'new' ? 'done' : 'new');
      setLeads((current) => current?.map((item) => (item.id === next.id ? next : item)) ?? null);
    } catch (caught) {
      setError(caught);
    }
  };

  return (
    <Section title={t('builder.bot.leads.title')}>
      <LeadNotifyCard id={id} overview={overview} onSave={onSave} />
      <GoogleSheetCard onChange={loadDeliveries} onAvailable={setSheets} />
      <NotionTemplateCard solutionId={id} onChange={loadNotionDeliveries} onAvailable={setNotion} />
      <GoogleTemplatesCard
        solutionId={id}
        onChange={loadCalendarDeliveries}
        onAvailable={setGoogleTemplates}
      />
      <AmocrmCard solutionId={id} onChange={loadAmocrmDeliveries} onAvailable={setAmocrm} />
      {error ? (
        <div className="mt-4">
          <ErrorNotice error={error} redirect={`/solutions/${id}`} />
        </div>
      ) : null}
      {leads === null && !error ? (
        <p className="mt-4">
          <Spinner />
        </p>
      ) : null}
      {leads && leads.length === 0 ? (
        status === 'active' ? (
          <EmptyState actions={<TryAsCustomer overview={overview} />}>
            {t('builder.bot.leads.empty')} {t('builder.bot.leads.emptyTry')}
          </EmptyState>
        ) : (
          <EmptyState actions={<LaunchLink id={id} status={status} />}>
            {t('builder.bot.leads.emptyNotRunning')}
          </EmptyState>
        )
      ) : null}
      {leads && leads.length > 0 ? (
        <ul className="mt-4 flex flex-col gap-3">
          {leads.map((lead) => (
            <li
              key={lead.id}
              className={cn(
                'rounded-xl border px-5 py-4',
                lead.status === 'new' ? 'border-stroke-strong bg-surface' : 'border-stroke',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 text-[15px] font-medium break-words text-text">
                  {lead.name} · <span className="font-normal select-all">{lead.contact}</span>
                </p>
                <Badge tone={lead.status === 'new' ? 'brand' : 'neutral'}>
                  {lead.status === 'new' ? t('builder.bot.leads.new') : t('builder.bot.leads.done')}
                </Badge>
              </div>
              {lead.question ? (
                <p className="mt-1 text-[14px] leading-6 break-words whitespace-pre-wrap text-muted">
                  {lead.question}
                </p>
              ) : null}
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <span className="text-[13px] text-subtle">
                  {formatDateTime(lead.createdAt, language)}
                </span>
                <Button variant="ghost" size="sm" onClick={() => void toggle(lead)}>
                  {lead.status === 'new'
                    ? t('builder.bot.leads.markDone')
                    : t('builder.bot.leads.markNew')}
                </Button>
                {sheets && deliveries[lead.id] ? (
                  <LeadDeliveryMark
                    state={deliveries[lead.id]!}
                    onRetry={() => void retryDelivery(lead.id)}
                  />
                ) : null}
                {notion
                  ? (notionDeliveries[lead.id] ?? []).map((delivery) => (
                      <NotionDeliveryMark
                        key={delivery.deploymentId}
                        delivery={delivery}
                        onRetry={() => void retryNotion(delivery.deploymentId, lead.id)}
                      />
                    ))
                  : null}
                {googleTemplates
                  ? (calendarDeliveries[lead.id] ?? []).map((delivery) =>
                      delivery.templateId === GMAIL_TEMPLATE_ID ? (
                        <GmailDeliveryMark
                          key={delivery.deploymentId}
                          delivery={delivery}
                          onResend={() => void retryCalendar(delivery.deploymentId, lead.id)}
                        />
                      ) : (
                        <CalendarDeliveryMark
                          key={delivery.deploymentId}
                          delivery={delivery}
                          onRetry={() => void retryCalendar(delivery.deploymentId, lead.id)}
                        />
                      ),
                    )
                  : null}
                {amocrm
                  ? (amocrmDeliveries[lead.id] ?? []).map((delivery) => (
                      <AmocrmDeliveryMark
                        key={delivery.deploymentId}
                        delivery={delivery}
                        onRetry={() => void retryAmocrm(delivery.deploymentId, lead.id)}
                      />
                    ))
                  : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

const DELIVERY_TONE: Record<LeadDeliveryState, 'neutral' | 'info' | 'danger' | 'warning'> = {
  written: 'neutral',
  writing: 'info',
  failed: 'danger',
  waiting: 'warning',
};

/** Отметка «в таблице» / «записывается» / «не записано, повторить» / «ждёт подключения». */
function LeadDeliveryMark({ state, onRetry }: { state: LeadDeliveryState; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <span className="flex items-center gap-2">
      <Badge tone={DELIVERY_TONE[state]}>{t(`google.lead.${state}`)}</Badge>
      {state === 'failed' ? (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          {t('google.lead.retry')}
        </Button>
      ) : null}
    </span>
  );
}

const NOTION_TONE: Record<NotionLeadDelivery['state'], 'neutral' | 'info' | 'danger' | 'warning'> =
  {
    sent: 'neutral',
    sending: 'info',
    failed: 'danger',
    waiting: 'warning',
  };

/** Причина сбоя отправки в Notion по коду журнала. */
const NOTION_REASON: Record<string, TranslationKey> = {
  database_missing: 'notion.reason.databaseMissing',
  fields_rejected: 'notion.reason.fieldsRejected',
  fields_invalid: 'notion.reason.fieldsRejected',
  reconnect_required: 'notion.reason.noAccess',
  disconnected: 'notion.reason.noAccess',
  unauthorized: 'notion.reason.noAccess',
  auth: 'notion.reason.noAccess',
  rate_limit: 'notion.reason.notionBusy',
  provider_5xx: 'notion.reason.notionBusy',
  not_written: 'notion.reason.notionBusy',
  tier_inactive: 'notion.reason.tierInactive',
  stale_event: 'notion.reason.stale',
  template_removed: 'notion.reason.removed',
};

/** Отметка «в Notion» (со ссылкой на запись) / «отправляется» / «не отправлено: причина». */
function NotionDeliveryMark({
  delivery,
  onRetry,
}: {
  delivery: NotionLeadDelivery;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const reason = t(NOTION_REASON[delivery.code ?? ''] ?? 'notion.reason.other');
  return (
    <span className="flex items-center gap-2" data-testid="notion-lead-mark">
      <Badge tone={NOTION_TONE[delivery.state]}>
        {delivery.state === 'failed' || delivery.state === 'waiting'
          ? t(`notion.lead.${delivery.state}`, { reason })
          : t(`notion.lead.${delivery.state}`)}
      </Badge>
      {delivery.state === 'sent' && delivery.url ? (
        <a
          href={delivery.url}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[13px] font-medium text-accent underline-offset-4 hover:underline"
        >
          {t('notion.lead.open')}
        </a>
      ) : null}
      {delivery.state === 'failed' ? (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          {t('notion.lead.retry')}
        </Button>
      ) : null}
    </span>
  );
}

/** Причина сбоя события в Google Календаре по коду журнала. */
const CALENDAR_REASON: Record<string, TranslationKey> = {
  calendar_missing: 'googleTemplates.reason.calendarMissing',
  reconnect_required: 'googleTemplates.reason.noAccess',
  disconnected: 'googleTemplates.reason.noAccess',
  auth: 'googleTemplates.reason.noAccess',
  token_unavailable: 'googleTemplates.reason.busy',
  rate_limit: 'googleTemplates.reason.busy',
  provider_5xx: 'googleTemplates.reason.busy',
  not_written: 'googleTemplates.reason.busy',
  no_status: 'googleTemplates.reason.busy',
  tier_inactive: 'googleTemplates.reason.tierInactive',
  stale_event: 'googleTemplates.reason.stale',
  template_removed: 'googleTemplates.reason.removed',
  feature_off: 'googleTemplates.reason.removed',
};

/** Отметка «в Календаре» / «ставится» / «не в Календаре: причина». */
function CalendarDeliveryMark({
  delivery,
  onRetry,
}: {
  delivery: CalendarLeadDelivery;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const reason = t(CALENDAR_REASON[delivery.code ?? ''] ?? 'googleTemplates.reason.other');
  return (
    <span className="flex items-center gap-2" data-testid="calendar-lead-mark">
      <Badge tone={MAIL_TONE[delivery.state]}>
        {delivery.state === 'failed' || delivery.state === 'waiting'
          ? t(`googleTemplates.lead.${delivery.state}`, { reason })
          : t(
              `googleTemplates.lead.${delivery.state === 'sent' ? 'sent' : 'sending'}` as TranslationKey,
            )}
      </Badge>
      {delivery.state === 'sent' && delivery.url ? (
        <a
          href={delivery.url}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[13px] font-medium text-accent underline-offset-4 hover:underline"
        >
          {t('googleTemplates.lead.open')}
        </a>
      ) : null}
      {delivery.state === 'failed' ? (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          {t('googleTemplates.lead.retry')}
        </Button>
      ) : null}
    </span>
  );
}

const MAIL_TONE: Record<CalendarLeadDelivery['state'], 'neutral' | 'info' | 'danger' | 'warning'> =
  {
    sent: 'neutral',
    sending: 'info',
    failed: 'danger',
    waiting: 'warning',
    skipped: 'neutral',
    unknown: 'warning',
  };

/** Причина, почему письмо клиенту не ушло (код журнала). */
const MAIL_REASON: Record<string, TranslationKey> = {
  ...CALENDAR_REASON,
  no_email: 'googleTemplates.reason.noEmail',
  recipient_recent: 'googleTemplates.reason.recipientRecent',
  daily_limit: 'googleTemplates.reason.dailyLimit',
  before_approval: 'googleTemplates.reason.beforeApproval',
  provider_rejected: 'googleTemplates.reason.gmailRejected',
  scope_missing: 'googleTemplates.reason.gmailMissing',
  scope_revoked: 'googleTemplates.reason.noAccess',
};

/** Повторить можно после сбоя, неясного исхода и лимита; без почты и до включения — нет. */
const MAIL_RESEND = new Set(['recipient_recent', 'daily_limit']);

/**
 * Отметка письма клиенту из Gmail (docs/N8N_GOOGLE_TEMPLATES.md, 4): «отправлено», «не отправлялось:
 * причина», «возможно, не отправлено» — сверки у Gmail нет, «Отправить ещё раз» решает владелец (те
 * же ограничения).
 */
function GmailDeliveryMark({
  delivery,
  onResend,
}: {
  delivery: CalendarLeadDelivery;
  onResend: () => void;
}) {
  const { t } = useTranslation();
  const reason = t(MAIL_REASON[delivery.code ?? ''] ?? 'googleTemplates.reason.other');
  const label =
    delivery.state === 'failed' || delivery.state === 'waiting' || delivery.state === 'skipped'
      ? t(`googleTemplates.mail.${delivery.state}`, { reason })
      : t(`googleTemplates.mail.${delivery.state}`);
  const resend =
    delivery.state === 'failed' ||
    delivery.state === 'unknown' ||
    (delivery.state === 'skipped' && MAIL_RESEND.has(delivery.code ?? ''));
  return (
    <span className="flex items-center gap-2" data-testid="gmail-lead-mark">
      <Badge tone={MAIL_TONE[delivery.state]}>{label}</Badge>
      {resend ? (
        <Button variant="ghost" size="sm" onClick={onResend}>
          {t('googleTemplates.mail.resend')}
        </Button>
      ) : null}
    </span>
  );
}

// ─── Диалоги и исправления ───────────────────────────────────────────────────

function ConversationsSection({
  id,
  status,
  overview,
  bookingConversations,
  casesLeft,
  onAddCase,
  onSave,
  onDeleted,
}: {
  id: string;
  status: SolutionStatus;
  overview: BotOverview;
  bookingConversations: ReadonlySet<string>;
  /** Сколько ещё вопросов можно добавить в «Проверку агента». */
  casesLeft: number;
  onAddCase: (input: string, criteria: string[]) => Promise<void>;
  onSave: (patch: BotSettingsPatch) => Promise<void>;
  onDeleted: () => void;
}) {
  const { t, language } = useTranslation();
  const [items, setItems] = useState<BotConversationView[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [messages, setMessages] = useState<BotMessageView[] | null>(null);
  // «Ответить самому» (docs/OWNER_TAKEOVER.md): состояние открытого разговора.
  const [takeover, setTakeover] = useState<ConversationTakeover | null>(null);
  // «Черновик» (docs/DRAFT_MODE.md): ждущий решения ответ агента в открытом разговоре.
  const [draft, setDraft] = useState<BotReplyDraftView | null>(null);
  const [channel, setChannel] = useState<ConversationChannel>('web');
  // Личный чат владельца (Telegram Business): «Не отвечать в этом чате».
  const [personal, setPersonal] = useState(false);
  const [ignoring, setIgnoring] = useState(false);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<unknown>(null);
  // «Удалить разговор»: сначала подтверждение, потом запрос; итог — строкой над списком.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState<{ leads: number } | null>(null);
  useEffect(() => {
    listBotConversations(id).then(setItems, setError);
  }, [id]);

  const ignoreChat = async (conversationId: string) => {
    setError(null);
    setIgnoring(true);
    try {
      await telegramBusinessApi.ignoreConversation(conversationId);
      setIgnored((current) => new Set(current).add(conversationId));
    } catch (caught) {
      setError(caught);
    } finally {
      setIgnoring(false);
    }
  };

  const remove = async (conversationId: string) => {
    setError(null);
    setDeleting(true);
    try {
      const result = await deleteBotConversation(id, conversationId);
      setItems((current) => current?.filter((item) => item.id !== conversationId) ?? null);
      setOpen(null);
      setConfirming(null);
      setDeleted(result);
      onDeleted();
    } catch (caught) {
      setError(caught);
    } finally {
      setDeleting(false);
    }
  };

  const show = useCallback(
    async (conversationId: string) => {
      setConfirming(null);
      setDeleted(null);
      if (open === conversationId) {
        setOpen(null);
        return;
      }
      setOpen(conversationId);
      setMessages(null);
      setTakeover(null);
      setDraft(null);
      setPersonal(false);
      try {
        const details = await fetchBotConversation(id, conversationId);
        setMessages(details.messages);
        setTakeover(details.takeover);
        setDraft(details.draft);
        setChannel(details.channel);
        setPersonal(details.personalTelegram === true);
      } catch (caught) {
        setError(caught);
      }
    },
    [id, open],
  );

  // Разговор ведёте вы или ждёт черновик: новые сообщения клиента (и черновик на новый вопрос,
  // и его истечение) видны без перезагрузки — раз в 5 секунд, пока вкладка видима.
  const watching = takeover !== null || draft !== null;
  useEffect(() => {
    if (!open || !watching) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      fetchBotConversation(id, open)
        .then((details) => {
          setMessages(details.messages);
          setTakeover(details.takeover);
          setDraft(details.draft);
        })
        .catch(() => undefined);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [id, open, watching]);

  // Ссылка из «Входящих» (`?conversation=`): разговор открывается сам, один раз, если он есть.
  const [searchParams] = useSearchParams();
  const requested = searchParams.get('conversation');
  const openedRequested = useRef(false);
  useEffect(() => {
    if (openedRequested.current || !requested || !items) return;
    openedRequested.current = true;
    if (!items.some((item) => item.id === requested)) return;
    void show(requested);
    document.getElementById(`conversation-${requested}`)?.scrollIntoView?.({ block: 'start' });
  }, [items, requested, show]);

  // Метка «Ведёте вы» в списке — по открытому разговору сразу, по остальным — с сервера.
  const takenOver = (item: BotConversationView) =>
    open === item.id ? takeover !== null : Boolean(item.takeover);

  return (
    <Section
      title={t('builder.bot.conversations.title')}
      lead={t('builder.bot.conversations.lead')}
    >
      <DraftModeSection solutionId={id} settings={overview.settings} onSave={onSave} />
      {overview.discountOpen ? (
        <DiscountSection solutionId={id} settings={overview.settings} onSave={onSave} />
      ) : null}
      {error ? (
        <div className="mt-4">
          <ErrorNotice error={error} redirect={`/solutions/${id}`} />
        </div>
      ) : null}
      <p role="status" className="mt-3 text-[14px] text-muted empty:hidden">
        {deleted
          ? deleted.leads > 0
            ? t('builder.bot.conversations.deletedWithLeads', { count: deleted.leads })
            : t('builder.bot.conversations.deleted')
          : null}
      </p>
      {items && items.length === 0 ? (
        status === 'active' ? (
          <EmptyState
            title={t('builder.bot.conversations.empty')}
            actions={<TryAsCustomer overview={overview} />}
          >
            {t('builder.bot.conversations.emptyShare')}
          </EmptyState>
        ) : (
          <EmptyState
            title={t('builder.bot.conversations.empty')}
            actions={<LaunchLink id={id} status={status} />}
          >
            {status === 'paused'
              ? t('builder.bot.conversations.emptyPaused')
              : t('builder.bot.conversations.emptyDraft')}
          </EmptyState>
        )
      ) : null}
      {items && items.length > 0 ? (
        <ul className="mt-4 flex flex-col gap-2">
          {items.map((item) => (
            <li
              key={item.id}
              id={`conversation-${item.id}`}
              className="scroll-mt-24 rounded-xl border border-stroke"
            >
              <button
                type="button"
                aria-expanded={open === item.id}
                onClick={() => void show(item.id)}
                className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-5 py-3 text-left text-[14px] text-text hover:bg-surface-2/60 focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none"
              >
                <span className="flex flex-wrap items-center gap-2">
                  {t('builder.bot.conversations.item', {
                    count: item.messageCount,
                    date: formatDateTime(item.updatedAt, language),
                  })}
                  {takenOver(item) ? (
                    <Badge tone="brand">{t('builder.bot.takeover.badge')}</Badge>
                  ) : null}
                  {item.personalTelegram ? (
                    <Badge tone="neutral">{t('builder.bot.personal.badge')}</Badge>
                  ) : null}
                </span>
                <span className="text-muted">
                  {open === item.id
                    ? t('builder.bot.conversations.close')
                    : t('builder.bot.conversations.open')}
                </span>
              </button>
              {open === item.id ? (
                <div className="border-t border-stroke px-5 py-4">
                  {messages === null ? (
                    <Spinner />
                  ) : (
                    <ol className="flex flex-col gap-3">
                      {messages.map((message, index) => (
                        <ConversationMessage
                          key={message.id}
                          message={message}
                          onRate={async (rating) => {
                            const updated = await rateBotMessage(id, item.id, message.id, rating);
                            setMessages(
                              (current) =>
                                current?.map((entry) =>
                                  entry.id === updated.id ? updated : entry,
                                ) ?? null,
                            );
                          }}
                          question={
                            message.role === 'assistant'
                              ? (messages
                                  .slice(0, index)
                                  .reverse()
                                  .find((item) => item.role === 'user')?.content ?? '')
                              : ''
                          }
                          canCorrect={overview.settings.corrections.length < BOT_LIMITS.corrections}
                          canAddCase={casesLeft > 0}
                          onAddCase={onAddCase}
                          onCorrect={(question, answer) =>
                            onSave({
                              corrections: [...overview.settings.corrections, { question, answer }],
                            })
                          }
                        />
                      ))}
                    </ol>
                  )}
                  {messages !== null && draft !== null ? (
                    <DraftCard
                      key={draft.id}
                      solutionId={id}
                      draft={draft}
                      question={
                        [...messages].reverse().find((entry) => entry.role === 'user')?.content ??
                        ''
                      }
                      canAddCase={casesLeft > 0}
                      onAddCase={onAddCase}
                      onDecided={(message) => {
                        setDraft(null);
                        if (message) setMessages((current) => [...(current ?? []), message]);
                      }}
                    />
                  ) : null}
                  {messages !== null ? (
                    <ConversationTakeoverPanel
                      solutionId={id}
                      conversationId={item.id}
                      channel={channel}
                      takeover={takeover}
                      lastCustomerAt={lastCustomerMessageAt(messages)}
                      onTakeover={(next) => {
                        setTakeover(next);
                        setItems(
                          (current) =>
                            current?.map((entry) =>
                              entry.id === item.id ? { ...entry, takeover: next } : entry,
                            ) ?? null,
                        );
                      }}
                      onMessages={(added) =>
                        setMessages((current) => [...(current ?? []), ...added])
                      }
                    />
                  ) : null}
                  {messages !== null && personal ? (
                    <div
                      className="mt-4 rounded-lg border border-stroke px-4 py-3"
                      data-testid="personal-telegram-chat"
                    >
                      {ignored.has(item.id) ? (
                        <p role="status" className="text-[14px] leading-6 text-text">
                          {t('builder.bot.personal.ignored')}
                        </p>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <p className="text-[14px] leading-6 text-muted">
                            {t('builder.bot.personal.about')}
                          </p>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={ignoring}
                            onClick={() => void ignoreChat(item.id)}
                          >
                            {t('builder.bot.personal.ignore')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : null}
                  {confirming === item.id ? (
                    <div role="alert" className="mt-4 rounded-lg bg-warning-soft px-4 py-3">
                      <p className="text-[14px] leading-6 text-text">
                        {t('builder.bot.conversations.deleteConfirm')}
                      </p>
                      {bookingConversations.has(item.id) ? (
                        <p className="mt-1 text-[14px] leading-6 text-text">
                          {t('builder.bot.conversations.deleteKeepsBookings')}
                        </p>
                      ) : null}
                      <div className="mt-2 flex flex-wrap gap-3">
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={deleting}
                          onClick={() => void remove(item.id)}
                        >
                          {t('builder.bot.conversations.deleteYes')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={deleting}
                          onClick={() => setConfirming(null)}
                        >
                          {t('builder.bot.conversations.deleteNo')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-4">
                      <Button size="sm" variant="ghost" onClick={() => setConfirming(item.id)}>
                        {t('builder.bot.conversations.delete')}
                      </Button>
                    </div>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

function ConversationMessage({
  message,
  question,
  canCorrect,
  canAddCase,
  onCorrect,
  onAddCase,
  onRate,
}: {
  message: BotMessageView;
  question: string;
  canCorrect: boolean;
  /** В «Проверке агента» есть место для ещё одного вопроса. */
  canAddCase: boolean;
  onCorrect: (question: string, answer: string) => Promise<void>;
  /** Вопрос клиента и исправленный ответ — вопросом «Проверки агента». */
  onAddCase: (input: string, criteria: string[]) => Promise<void>;
  /** 👍/👎 владельца; `null` — снять. 👎 открывает исправление ответа. */
  onRate: (rating: BotMessageRating | null) => Promise<void>;
}) {
  const translator = useTranslation();
  const { t, language } = translator;
  const answerId = useId();
  const caseId = useId();
  // После 👎 исправление сразу становится и вопросом проверки (флажок включён).
  const [addCase, setAddCase] = useState(true);
  const [caseAdded, setCaseAdded] = useState(false);
  const [caseError, setCaseError] = useState<unknown>(null);
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState(message.content);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [rating, setRating] = useState<BotMessageRating | null>(message.rating ?? null);
  const [rateError, setRateError] = useState<unknown>(null);
  const user = message.role === 'user';
  // Ваш ответ клиенту и уведомления — не ответы агента: их не оценивают и не исправляют.
  const agent = !user && !message.author;
  const canFix = agent && Boolean(question) && canCorrect && !saved;
  // Повторное нажатие снимает оценку; 👎 сразу открывает «как надо было ответить».
  const rate = (next: BotMessageRating) => {
    const value = rating === next ? null : next;
    const previous = rating;
    setRating(value);
    setRateError(null);
    if (value === 'bad' && canFix) setEditing(true);
    onRate(value).catch((caught) => {
      setRating(previous);
      setRateError(caught);
    });
  };
  if (message.author === 'notice') {
    return (
      <li className="flex flex-col items-center gap-0.5 text-center">
        <span className="text-[12px] text-subtle">{t('builder.bot.takeover.noticeLabel')}</span>
        <p className="max-w-[85%] text-[13px] leading-5 text-muted">{message.content}</p>
        <DeliveryNote delivery={message.delivery} />
      </li>
    );
  }
  return (
    <li className={cn('flex flex-col gap-1', user ? 'items-end' : 'items-start')}>
      <span className="text-[12px] text-subtle">
        {user
          ? t('builder.bot.conversations.client')
          : message.author === 'owner'
            ? t('builder.bot.takeover.you')
            : t('builder.bot.conversations.bot')}
      </span>
      <p
        className={cn(
          'max-w-[85%] rounded-2xl px-4 py-2.5 text-[15px] leading-6 break-words whitespace-pre-wrap',
          user ? 'bg-accent-soft text-text' : 'border border-stroke bg-surface text-text',
          message.status === 'error' && 'text-danger',
        )}
      >
        {message.content}
      </p>
      {message.author === 'owner' ? <DeliveryNote delivery={message.delivery} /> : null}
      {agent && message.offerContact ? (
        <p className="text-[12px] text-subtle">{t('builder.bot.offerContact')}</p>
      ) : null}
      {agent && message.noAnswer ? (
        <p className="text-[12px] text-muted">{t('builder.bot.noAnswer')}</p>
      ) : null}
      {agent && (message.status === 'complete' || (canFix && !editing)) ? (
        <div className="flex flex-wrap items-center gap-1">
          {message.status === 'complete' ? (
            <div
              className="flex items-center gap-0.5"
              role="group"
              aria-label={t('builder.bot.rating.group')}
            >
              <IconButton
                label={t('builder.bot.rating.good')}
                size="sm"
                aria-pressed={rating === 'good'}
                onClick={() => rate('good')}
                className={cn(
                  'transition-colors',
                  rating === 'good'
                    ? 'bg-success-soft text-success hover:bg-success-soft hover:text-success'
                    : 'text-muted hover:bg-surface-2 hover:text-text',
                )}
              >
                <ThumbsUpIcon className={cn('size-3.5', rating === 'good' && 'fill-current')} />
              </IconButton>
              <IconButton
                label={t('builder.bot.rating.bad')}
                size="sm"
                aria-pressed={rating === 'bad'}
                onClick={() => rate('bad')}
                className={cn(
                  'transition-colors',
                  rating === 'bad'
                    ? 'bg-danger-soft text-danger hover:bg-danger-soft hover:text-danger'
                    : 'text-muted hover:bg-surface-2 hover:text-text',
                )}
              >
                <ThumbsDownIcon className={cn('size-3.5', rating === 'bad' && 'fill-current')} />
              </IconButton>
            </div>
          ) : null}
          {canFix && !editing ? (
            <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
              {t('builder.bot.fix')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {rateError ? <ErrorNotice error={rateError} redirect="/solutions" /> : null}
      {saved ? (
        <p role="status" className="text-[13px] text-success">
          {caseAdded ? t('builder.bot.rating.caseAdded') : t('builder.bot.settings.saved')}
        </p>
      ) : null}
      {caseError ? <ErrorNotice error={caseError} redirect="/solutions" /> : null}
      {editing ? (
        <form
          className="mt-1 flex w-full flex-col gap-2 rounded-xl border border-stroke-strong px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            setError(null);
            const fixed = answer.trim().slice(0, BOT_LIMITS.correctionChars);
            const withCase = rating === 'bad' && canAddCase && addCase;
            onCorrect(question.slice(0, BOT_LIMITS.correctionChars), fixed)
              .then(async () => {
                setEditing(false);
                setSaved(true);
                if (!withCase) return;
                // Исправление уже сохранено; сбой проверки показывается отдельно.
                try {
                  await onAddCase(
                    correctionCaseInput(question),
                    correctionCriteria(fixed, language),
                  );
                  setCaseAdded(true);
                } catch (caught) {
                  setCaseError(caught);
                }
              })
              .catch(setError)
              .finally(() => setBusy(false));
          }}
        >
          <label htmlFor={answerId} className="text-[13px] leading-5 text-muted">
            {rating === 'bad' ? t('builder.bot.rating.badHint') : t('builder.bot.fixHint')}
          </label>
          <textarea
            id={answerId}
            rows={3}
            value={answer}
            maxLength={BOT_LIMITS.correctionChars}
            onChange={(event) => setAnswer(event.target.value)}
            className={textareaClass}
          />
          {rating === 'bad' && canAddCase ? (
            <div className="flex items-start gap-2">
              <input
                id={caseId}
                type="checkbox"
                checked={addCase}
                onChange={(event) => setAddCase(event.target.checked)}
                className="mt-1 size-4 accent-accent"
              />
              <label htmlFor={caseId} className="text-[13px] leading-5 text-muted">
                {t('builder.bot.rating.addCase')}
              </label>
            </div>
          ) : null}
          {error ? <ErrorNotice error={error} redirect="/solutions" /> : null}
          <div className="flex gap-2">
            <Button type="submit" size="sm" loading={busy} disabled={busy || !answer.trim()}>
              {t('builder.bot.fixSave')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
              {t('analysis.new.cancel')}
            </Button>
          </div>
        </form>
      ) : null}
    </li>
  );
}

// ─── Шаг «заявка → менеджер» ─────────────────────────────────────────────────

/**
 * Уведомления о новых заявках (шаг автоматизации «заявка → менеджер»): письмо и Telegram (бот
 * Ketner). Переключатель сохраняется сразу; у новых ботов оба включены.
 */
function LeadNotifyCard({
  id,
  overview,
  onSave,
}: {
  id: string;
  overview: BotOverview;
  onSave: (patch: Partial<BotSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const current = overview.settings.leadNotify;
  // Старый сервер не знает шага — карточки нет.
  if (!current) return null;
  const telegramLinked = overview.leadNotify?.telegramLinked ?? false;

  const set = async (channel: 'email' | 'telegram', value: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await onSave({ leadNotify: { ...current, [channel]: value } });
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset
      className="mt-4 rounded-xl border border-stroke px-5 py-4"
      data-testid="lead-notify-card"
      disabled={busy}
    >
      <legend className="sr-only">{t('builder.bot.notify.title')}</legend>
      <p className="text-[15px] font-medium text-text" aria-hidden="true">
        {t('builder.bot.notify.title')}
      </p>
      <p className="mt-1 text-[14px] leading-6 text-muted">{t('builder.bot.notify.lead')}</p>
      <div className="mt-3 flex flex-col gap-2">
        {(['email', 'telegram'] as const).map((channel) => (
          <label key={channel} className="flex min-h-9 items-center gap-3 text-[15px] text-text">
            <input
              type="checkbox"
              className="size-4 accent-[var(--accent)]"
              checked={current[channel]}
              onChange={(event) => void set(channel, event.target.checked)}
            />
            {t(channel === 'email' ? 'builder.bot.notify.email' : 'builder.bot.notify.telegram')}
          </label>
        ))}
      </div>
      {current.telegram && !telegramLinked ? (
        <p className="mt-2 text-[13px] leading-5 text-subtle">
          {t('builder.bot.notify.telegramNotLinked')}{' '}
          <Link to="/settings" className="text-accent underline-offset-4 hover:underline">
            {t('builder.bot.notify.link')}
          </Link>
        </p>
      ) : null}
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect={`/solutions/${id}`} />
        </div>
      ) : null}
    </fieldset>
  );
}

// ─── Настройки страницы ──────────────────────────────────────────────────────

function SettingsSection({
  solutionId,
  overview,
  saved,
  onEdit,
  onSave,
}: {
  solutionId: string;
  overview: BotOverview;
  saved: boolean;
  onEdit: () => void;
  onSave: (patch: Partial<BotSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<BotSettings>(overview.settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ids = { slug: useId(), greeting: useId() };
  const changed = JSON.stringify(settings) !== JSON.stringify(overview.settings);
  const update = (patch: Partial<BotSettings>) => {
    onEdit();
    setSettings((current) => ({ ...current, ...patch }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // Уведомления о заявках сохраняются своими переключателями — форма их не трогает.
      const { leadNotify: _own, ...rest } = settings;
      await onSave({
        ...rest,
        slug: settings.slug.trim().toLowerCase(),
        quickReplies: settings.quickReplies.map((item) => item.trim()).filter(Boolean),
        corrections: settings.corrections.filter(
          (item) => item.question.trim() && item.answer.trim(),
        ),
      });
    } catch (caught) {
      setError(caught);
      setBusy(false);
    }
  };

  return (
    <Section title={t('builder.bot.settings.title')}>
      <form onSubmit={(event) => void submit(event)} className="mt-4 flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.slug} className="text-[14px] font-medium text-text">
            {t('builder.bot.settings.slug')}
          </label>
          <p id={`${ids.slug}-hint`} className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.settings.slugHint')}
          </p>
          <div className="flex items-center gap-1 text-[15px] text-muted">
            <span className="shrink-0">/b/</span>
            <input
              id={ids.slug}
              aria-describedby={`${ids.slug}-hint`}
              required
              minLength={BOT_LIMITS.slugMin}
              maxLength={BOT_LIMITS.slugMax}
              pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]"
              value={settings.slug}
              onChange={(event) => update({ slug: event.target.value.toLowerCase() })}
              className={cn(inputClass, 'sm:max-w-xs')}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.greeting} className="text-[14px] font-medium text-text">
            {t('builder.bot.settings.greeting')}
          </label>
          <p id={`${ids.greeting}-hint`} className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.settings.greetingHint')}
          </p>
          <textarea
            id={ids.greeting}
            aria-describedby={`${ids.greeting}-hint`}
            rows={2}
            maxLength={BOT_LIMITS.greeting}
            value={settings.greeting}
            onChange={(event) => update({ greeting: event.target.value })}
            className={textareaClass}
          />
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="text-[14px] font-medium text-text">
            {t('builder.bot.settings.quickReplies')}
          </legend>
          <p className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.settings.quickRepliesHint')}
          </p>
          {settings.quickReplies.map((value, index) => (
            <div key={index} className="flex items-center gap-2">
              <input
                aria-label={`${t('builder.bot.settings.quickReply')} ${index + 1}`}
                value={value}
                maxLength={BOT_LIMITS.quickReply}
                onChange={(event) =>
                  update({
                    quickReplies: settings.quickReplies.map((item, at) =>
                      at === index ? event.target.value : item,
                    ),
                  })
                }
                className={inputClass}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`${t('builder.remove')} ${index + 1}`}
                onClick={() =>
                  update({ quickReplies: settings.quickReplies.filter((_, at) => at !== index) })
                }
              >
                {t('builder.remove')}
              </Button>
            </div>
          ))}
          {settings.quickReplies.length < BOT_LIMITS.quickReplies ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => update({ quickReplies: [...settings.quickReplies, ''] })}
            >
              {t('builder.bot.settings.addQuickReply')}
            </Button>
          ) : null}
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="text-[14px] font-medium text-text">
            {t('builder.bot.settings.corrections')}
          </legend>
          <p className="text-[13px] leading-5 text-subtle">
            {t('builder.bot.settings.correctionsHint')}
          </p>
          {settings.corrections.map((value, index) => (
            <div key={index} className="flex items-start gap-2">
              <div className="grid flex-1 gap-2">
                <input
                  aria-label={`${t('builder.bot.settings.correctionQuestion')} ${index + 1}`}
                  placeholder={t('builder.bot.settings.correctionQuestion')}
                  value={value.question}
                  maxLength={BOT_LIMITS.correctionChars}
                  onChange={(event) =>
                    update({
                      corrections: settings.corrections.map((item, at) =>
                        at === index ? { ...item, question: event.target.value } : item,
                      ),
                    })
                  }
                  className={inputClass}
                />
                <textarea
                  aria-label={`${t('builder.bot.settings.correctionAnswer')} ${index + 1}`}
                  placeholder={t('builder.bot.settings.correctionAnswer')}
                  rows={2}
                  value={value.answer}
                  maxLength={BOT_LIMITS.correctionChars}
                  onChange={(event) =>
                    update({
                      corrections: settings.corrections.map((item, at) =>
                        at === index ? { ...item, answer: event.target.value } : item,
                      ),
                    })
                  }
                  className={textareaClass}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`${t('builder.remove')} ${index + 1}`}
                onClick={() =>
                  update({ corrections: settings.corrections.filter((_, at) => at !== index) })
                }
              >
                {t('builder.remove')}
              </Button>
            </div>
          ))}
          {settings.corrections.length < BOT_LIMITS.corrections ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() =>
                update({ corrections: [...settings.corrections, { question: '', answer: '' }] })
              }
            >
              {t('builder.bot.settings.addCorrection')}
            </Button>
          ) : null}
        </fieldset>

        {error ? <ErrorNotice error={error} redirect={`/solutions/${solutionId}`} /> : null}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Button type="submit" loading={busy} disabled={busy || !changed} className="self-start">
            {t('builder.bot.settings.save')}
          </Button>
          <p className="text-[13px] text-subtle" aria-live="polite">
            {changed
              ? t('builder.bot.settings.unsaved')
              : saved
                ? t('builder.bot.settings.saved')
                : ''}
          </p>
        </div>
      </form>
    </Section>
  );
}

/** Причина, по которой заявка не попала в amoCRM, по коду журнала. */
const AMOCRM_REASON: Record<string, TranslationKey> = {
  fields_rejected: 'amocrm.reason.fieldsRejected',
  fields_invalid: 'amocrm.reason.fieldsRejected',
  amocrm_unpaid: 'amocrm.reason.unpaid',
  amocrm_forbidden: 'amocrm.reason.forbidden',
  reconnect_required: 'amocrm.reason.noAccess',
  disconnected: 'amocrm.reason.noAccess',
  auth: 'amocrm.reason.noAccess',
  token_unavailable: 'amocrm.reason.busy',
  rate_limit: 'amocrm.reason.busy',
  provider_5xx: 'amocrm.reason.busy',
  not_written: 'amocrm.reason.busy',
  no_status: 'amocrm.reason.busy',
  tier_inactive: 'amocrm.reason.tierInactive',
  stale_event: 'amocrm.reason.stale',
  template_removed: 'amocrm.reason.removed',
  feature_off: 'amocrm.reason.removed',
};

/** Отметка «в amoCRM» (со ссылкой на сделку) / «отправляется» / «не в amoCRM: причина». */
function AmocrmDeliveryMark({
  delivery,
  onRetry,
}: {
  delivery: AmocrmLeadDelivery;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const reason = t(AMOCRM_REASON[delivery.code ?? ''] ?? 'amocrm.reason.other');
  return (
    <span className="flex items-center gap-2" data-testid="amocrm-lead-mark">
      <Badge tone={MAIL_TONE[delivery.state]}>
        {delivery.state === 'failed' || delivery.state === 'waiting'
          ? t(`amocrm.mark.${delivery.state}`, { reason })
          : t(delivery.state === 'sent' ? 'amocrm.mark.sent' : 'amocrm.mark.sending')}
      </Badge>
      {delivery.state === 'sent' && delivery.url ? (
        <a
          href={delivery.url}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[13px] font-medium text-accent underline-offset-4 hover:underline"
        >
          {t('amocrm.mark.open')}
        </a>
      ) : null}
      {delivery.state === 'failed' ? (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          {t('amocrm.mark.retry')}
        </Button>
      ) : null}
    </span>
  );
}

/** Доставка вашего ответа или уведомления клиенту: показывается только сбой. */
/** Время последнего сообщения клиента в разговоре (окно 24 часа в WhatsApp). */
function lastCustomerMessageAt(messages: BotMessageView[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') return messages[index]!.createdAt;
  }
  return null;
}

/** Открыть страницу агента как клиент — проверить, что разговоры и заявки доходят. */
function TryAsCustomer({ overview }: { overview: BotOverview }) {
  const { t } = useTranslation();
  return (
    <a
      href={overview.publicUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={buttonClasses({ variant: 'outline', size: 'sm' })}
    >
      {t('builder.bot.empty.tryAsCustomer')}
    </a>
  );
}

/** Агент не работает: черновик — к шагу «Запуск» мастера, пауза — к странице агента сверху. */
function LaunchLink({ id, status }: { id: string; status: SolutionStatus }) {
  const { t } = useTranslation();
  if (status !== 'draft') return null;
  return (
    <Link to={wizardLaunchPath(id)} className={buttonClasses({ variant: 'outline', size: 'sm' })}>
      {t('builder.bot.empty.toLaunch')}
    </Link>
  );
}

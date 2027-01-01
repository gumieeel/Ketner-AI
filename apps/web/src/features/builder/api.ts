import { getAuthToken } from '@/features/auth/auth-store';
import planFacts from '@/features/billing/plan-facts.json';
import { checkSessionInvalid, getGuestId } from '@/features/chat/api';
import { readSseStream } from '@/features/chat/sse';
import { DiscoveryApiError } from '@/features/discovery/api';
import { usePreferences, type Language } from '@/features/preferences/preferences-store';
import { API_BASE } from '@/lib/api-config';

/** Клиент Builder (`/api/solutions`, docs/api.md): только после входа. */

export type AssistantTone = 'friendly' | 'neutral' | 'formal' | 'concise';

export interface AssistantConfig {
  name: string;
  purpose: string;
  instructions: string;
  tone: AssistantTone;
  knowledge: string;
  examples: Array<{ input: string; output: string }>;
  restrictions: string[];
  /** «Границы» агента для клиентов: когда передавать человеку, критические ошибки. */
  boundaries?: AssistantBoundaries;
  language: Language;
}

export interface AssistantBoundaries {
  handoff: string[];
  critical: string[];
}

const PLATFORM = planFacts.platform.limits.assistants;

/** Лимиты — как на сервере: plan-facts.json сверяется тестом с services/discovery-limits.ts. */
export const LIMITS = {
  name: 80,
  purpose: 400,
  instructions: PLATFORM.instructionsChars,
  knowledge: PLATFORM.knowledgeChars,
  examples: PLATFORM.examples,
  exampleChars: 1200,
  restrictions: PLATFORM.restrictions,
  restrictionChars: 200,
  cases: PLATFORM.testCases,
  caseInput: 1000,
  criteria: PLATFORM.criteriaPerCase,
  criterionChars: 200,
  message: PLATFORM.messageChars,
} as const;

export type SolutionStatus = 'draft' | 'active' | 'paused';

/** Колонка `solutions.type` на сервере; у бота для клиентов исторически свой тип. */
export type SolutionType = 'assistant' | 'customer_bot' | 'tool' | 'workflow';

/** Вид решения: как им пользуются (разговор, инструмент, процесс). */
export type SolutionKind = 'assistant' | 'tool' | 'workflow';

/** Настройки страницы бота для клиентов (этап B): не версионируются, меняются сразу. */
export interface BotSettings {
  slug: string;
  greeting: string;
  quickReplies: string[];
  dailyCapCredits: number;
  corrections: Array<{ question: string; answer: string }>;
  /**
   * Шаг «заявка → менеджер»: куда сообщать владельцу о новой заявке. Сервер отдаёт его всегда
   * (у ботов, созданных до шага, — письмо да, Telegram нет); у старого сервера поля нет.
   */
  leadNotify?: { email: boolean; telegram: boolean };
  /**
   * «Проверка агента»: тест-кейсы прогоняются сами после изменений. Нет `enabled` — умолчание по
   * тарифу (итог — `SolutionDetails.autoCheck.on`). `models` пишет только сервер; в запросе — только
   * `enabled`.
   */
  autoCheck?: { enabled?: boolean; models?: string };
  /**
   * «Черновик» (docs/DRAFT_MODE.md): ответы агента сначала проверяете вы; срок решения 5–120 минут.
   * Нет поля — выключен.
   */
  draftMode?: { enabled: boolean; minutes: number };
  /** Напоминания замолчавшему клиенту в личном Telegram; нет поля — выключены. */
  followups?: { enabled: boolean };
  /** До какой скидки агент договаривается сам; нет поля — ни до какой. */
  discount?: DiscountRule;
}

export interface DiscountRule {
  percent: number;
  from?: number;
  services?: string[];
}

/** В запросе `discount: null` — убрать. */
export type BotSettingsPatch = Partial<Omit<BotSettings, 'discount'>> & {
  discount?: DiscountRule | null;
};

export const DRAFT_MINUTES = { min: 5, max: 120, default: 15 } as const;

/** Не больше стольких автопроверок агента в сутки (AUTO_CHECKS_PER_DAY на сервере). */
export const AUTO_CHECKS_PER_DAY = 5;

export const BOT_LIMITS = {
  slugMin: 3,
  slugMax: 40,
  greeting: 300,
  quickReplies: 4,
  quickReply: 60,
  dailyCapMin: 50,
  dailyCapMax: 50_000,
  corrections: 30,
  correctionChars: 600,
  message: 1000,
  /** Не больше стольких кредитов за один ответ бота (BOT_REPLY_CAP_USD на сервере). */
  replyMaxCredits: 30,
} as const;

export interface BotToday {
  replies: number;
  credits: number;
  newLeads: number;
}

export interface SolutionView {
  id: string;
  type: SolutionType;
  kind: SolutionKind;
  /** Шаблон из реестра сервера (builder/templates.ts). */
  template: string;
  bot: BotSettings | null;
  /** Только в списке: расход и заявки бота за сегодня. */
  today?: BotToday | null;
  status: SolutionStatus;
  name: string;
  currentVersion: number;
  activeVersion: number | null;
  source: { analysisId: string; opportunityId: string; title: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface TestCase {
  id: string;
  position: number;
  input: string;
  criteria: string[];
  createdAt: string;
  updatedAt: string;
}

export type Verdict = 'pass' | 'fail';

export interface TestResult {
  caseId: string;
  input: string;
  criteria: string[];
  status: 'pending' | 'running' | 'done' | 'failed';
  answer: string;
  model: { id: string; name: string } | null;
  judge: {
    verdict: Verdict;
    notes: string;
    criteria: Array<{ criterion: string; met: boolean; note: string }>;
  } | null;
  manual: Verdict | null;
  error: { code: string; message: string } | null;
  chargedCredits: number;
}

export interface TestRunView {
  id: string;
  versionNumber: number;
  status: 'running' | 'done';
  results: TestResult[];
  chargedCredits: number;
  createdAt: string;
  finishedAt: string | null;
}

export type Readiness =
  | { ready: true }
  | {
      ready: false;
      reason: 'placeholders' | 'no_cases' | 'not_tested' | 'outdated' | 'running' | 'failed_cases';
      failed?: number;
      /** Сколько мест «[ЗАПОЛНИТЕ: …]» заготовки осталось (причина `placeholders`). */
      placeholders?: number;
    };

/** Настройки учебного помощника (инструмент); поле `tool` отличает их от настроек помощника. */
export interface StudyToolConfig {
  tool: 'study_assistant';
  language: Language;
  subject: string;
}

export type ToolConfig = StudyToolConfig;

/** Страница инструмента: свои настройки; материалы и запуски — отдельными запросами. */
export interface ToolSolutionDetails {
  solution: SolutionView;
  config: ToolConfig;
  versions: Array<{ number: number; createdAt: string }>;
}

export interface SolutionDetails {
  solution: SolutionView;
  config: AssistantConfig;
  versions: Array<{ number: number; createdAt: string }>;
  cases: TestCase[];
  run: TestRunView | null;
  readiness: Readiness;
  testQuote: {
    cases: number;
    judgeModel: string;
    typicalCredits: number;
    maxCredits: number;
  } | null;
  /** Автопроверка агента включена: выбор владельца или умолчание по тарифу. Не бот — null. */
  autoCheck?: { on: boolean } | null;
}

export interface ChatThread {
  id: string;
  solutionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  threadId: string;
  role: 'user' | 'assistant';
  content: string;
  model: { id: string; name: string } | null;
  image: { id: string; url: string; downloadUrl: string; modelName: string } | null;
  status: 'complete' | 'error';
  createdAt: string;
}

/**
 * Токен вместо сессии сайта: Telegram Mini App (`/tg`) входит по initData и получает свой токен
 * того же вида, что и вход на сайте; вкладка «Входящие» ходит с ним в `/api/solutions`.
 */
let tokenOverride: string | null = null;

export function setBuilderAuthToken(token: string | null): void {
  tokenOverride = token;
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const result: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Guest-Id': getGuestId(),
    // Язык интерфейса, а не браузера: иначе у схемы агента и ошибок сервера другой язык.
    'Accept-Language': usePreferences.getState().language,
    ...extra,
  };
  const token = tokenOverride ?? getAuthToken();
  if (token) result.Authorization = `Bearer ${token}`;
  return result;
}

/** Запрос к `/api/solutions…` с сессией; ошибка — DiscoveryApiError с кодом сервера. */
export async function callSolutions<T>(path: string, init: RequestInit = {}): Promise<T> {
  return call<T>(path, init);
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  return callApi<T>(`/solutions${path}`, init);
}

/** Запрос к API от вошедшего пользователя; отказ — `DiscoveryApiError` с кодом. */
export async function callApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: headers(init.headers as Record<string, string> | undefined),
      credentials: 'include',
    });
  } catch {
    throw new DiscoveryApiError('network_error', '', 0);
  }
  checkSessionInvalid(response);
  const body = (await response.json().catch(() => null)) as
    (T & { error?: { code?: string; message?: string; details?: Record<string, unknown> } }) | null;
  if (!response.ok) {
    throw new DiscoveryApiError(
      body?.error?.code ?? 'unknown_error',
      body?.error?.message ?? '',
      response.status,
      body?.error?.details ?? {},
    );
  }
  return body as T;
}

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });
const enc = encodeURIComponent;

export async function listSolutions(): Promise<SolutionView[]> {
  return (await listAutomations()).solutions;
}

/** «Мои автоматизации»: решения владельца. */
export function listAutomations(): Promise<{ solutions: SolutionView[] }> {
  return call('');
}

/** Бесплатный лимит на создание и проверку (P2): сколько потрачено за месяц и сутки. */
export interface AllowanceStatus {
  tier: string | null;
  month: { spentCredits: number; limitCredits: number; resetsAt: string };
  day: { spentCredits: number; limitCredits: number; resetsAt: string } | null;
}

/** Доля месячного бесплатного лимита, %: целое, не больше 100. */
export function monthPercent(status: AllowanceStatus): number {
  const { spentCredits, limitCredits } = status.month;
  if (limitCredits <= 0) return 100;
  return Math.min(100, Math.floor((spentCredits / limitCredits) * 100));
}

export async function fetchAllowance(): Promise<AllowanceStatus> {
  return (await call<{ allowance: AllowanceStatus }>('/allowance')).allowance;
}

export function fetchDraftQuote(): Promise<{
  model: string;
  typicalCredits: number;
  maxCredits: number;
}> {
  return call('/draft-quote');
}

export async function createBlankSolution(name: string, language: Language) {
  return (
    await call<{ solution: SolutionView }>('', { method: 'POST', ...json({ name, language }) })
  ).solution;
}

/** Карточка галереи: шаблон-инструмент, реализованный и включённый на сервере. */
export interface TemplateCard {
  id: string;
  kind: SolutionKind;
  label: string;
  description: string;
}

export async function listTemplates(): Promise<TemplateCard[]> {
  return (await call<{ templates: TemplateCard[] }>('/templates')).templates;
}

/** Инструмент из шаблона галереи: сервер создаёт его включённым, вид `tool`. */
export async function createFromTemplate(template: string, language: Language, name?: string) {
  return (
    await call<{ solution: SolutionView }>('', {
      method: 'POST',
      ...json({ template, language, ...(name ? { name } : {}) }),
    })
  ).solution;
}

/** Заготовка агента для клиентов по нише (сервер: builder/starters.ts). */
export interface StarterCard {
  id: string;
  label: string;
  summary: string;
  /** В заготовке есть умолчания записи (агент-работник выключен до решения владельца). */
  booking: boolean;
}

export async function listStarters(): Promise<StarterCard[]> {
  return (await call<{ starters: StarterCard[] }>('/starters')).starters;
}

/** Часовой пояс браузера — для умолчаний записи; сервер проверит его сам. */
function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** Агент из заготовки: без модели и бесплатно, черновик с местами «[ЗАПОЛНИТЕ: …]». */
export async function createFromStarter(starter: string, language: Language) {
  const timeZone = browserTimeZone();
  return (
    await call<{ solution: SolutionView }>('/from-starter', {
      method: 'POST',
      ...json({ starter, language, ...(timeZone ? { timeZone } : {}) }),
    })
  ).solution;
}

export async function createFromOpportunity(analysisId: string, opportunityId: string) {
  return (
    await call<{ solution: SolutionView }>('/from-opportunity', {
      method: 'POST',
      ...json({ analysisId, opportunityId, confirm: true }),
    })
  ).solution;
}

export type AnySolutionDetails = SolutionDetails | ToolSolutionDetails;

export function isAssistantDetails(details: AnySolutionDetails): details is SolutionDetails {
  return details.solution.kind === 'assistant' && !('tool' in details.config);
}

/** Помощник или инструмент — по `solution.kind`; интерфейс выбирает features/solutions/registry. */
export function fetchSolution(id: string): Promise<AnySolutionDetails> {
  return call(`/${enc(id)}`);
}

/**
 * Настройки к сохранению и к сравнению «есть ли несохранённые изменения»: без пустых пунктов
 * списков (добавленный и оставленный пустым пункт сервер отклоняет — `min(1)`), пустые «Границы» —
 * без поля, как их хранит сервер.
 */
export function normalizeConfig(config: AssistantConfig): AssistantConfig {
  const filled = (items: readonly string[]) => items.filter((item) => item.trim() !== '');
  const { boundaries, ...rest } = config;
  const handoff = filled(boundaries?.handoff ?? []);
  const critical = filled(boundaries?.critical ?? []);
  return {
    ...rest,
    examples: config.examples.filter(
      (item) => item.input.trim() !== '' || item.output.trim() !== '',
    ),
    restrictions: filled(config.restrictions),
    ...(handoff.length > 0 || critical.length > 0 ? { boundaries: { handoff, critical } } : {}),
  };
}

/** Настройки поменялись по существу (пустые пункты и пустые «Границы» — не изменение). */
export function configChanged(next: AssistantConfig, saved: AssistantConfig): boolean {
  return JSON.stringify(normalizeConfig(next)) !== JSON.stringify(normalizeConfig(saved));
}

export function saveConfig(id: string, config: AssistantConfig): Promise<SolutionDetails> {
  return call(`/${enc(id)}/config`, {
    method: 'PUT',
    ...json({ config: normalizeConfig(config) }),
  });
}

export function restoreVersion(id: string, number: number): Promise<SolutionDetails> {
  return call(`/${enc(id)}/versions/${number}/restore`, { method: 'POST' });
}

export function saveCase(
  id: string,
  item: { input: string; criteria: string[] },
  caseId?: string,
): Promise<SolutionDetails> {
  return call(caseId ? `/${enc(id)}/cases/${enc(caseId)}` : `/${enc(id)}/cases`, {
    method: caseId ? 'PUT' : 'POST',
    ...json(item),
  });
}

export function deleteCase(id: string, caseId: string): Promise<SolutionDetails> {
  return call(`/${enc(id)}/cases/${enc(caseId)}`, { method: 'DELETE' });
}

export async function startTestRun(id: string): Promise<void> {
  await call(`/${enc(id)}/test-runs`, { method: 'POST', ...json({ confirm: true }) });
}

export function setVerdict(
  id: string,
  runId: string,
  caseId: string,
  verdict: Verdict | null,
): Promise<SolutionDetails> {
  return call(`/${enc(id)}/test-runs/${enc(runId)}/cases/${enc(caseId)}`, {
    method: 'PATCH',
    ...json({ verdict }),
  });
}

/** Что мешает запуску (шаг 4 мастера): тесты и тариф, теми же правилами, что «Запустить». */
export interface LaunchStatus {
  status: SolutionStatus;
  alreadyRunning: boolean;
  readiness: SolutionDetails['readiness'];
  tier: {
    enforced: boolean;
    id: 'start' | 'growth' | 'business' | 'scale' | null;
    name: string | null;
    /** Сколько ИИ-агентов для клиентов уже работает. */
    active: number;
    limit: number | null;
  };
  blocked: { code: 'tier_required' | 'solution_limit'; message: string } | null;
  canLaunch: boolean;
}

export function fetchLaunchStatus(id: string): Promise<LaunchStatus> {
  return call(`/${enc(id)}/launch`);
}

export function activateSolution(id: string): Promise<SolutionDetails> {
  return call(`/${enc(id)}/activate`, { method: 'POST' });
}

export function pauseSolution(id: string): Promise<SolutionDetails> {
  return call(`/${enc(id)}/pause`, { method: 'POST' });
}

export async function deleteSolution(id: string): Promise<void> {
  await call(`/${enc(id)}`, { method: 'DELETE' });
}

export async function listThreads(id: string): Promise<ChatThread[]> {
  return (await call<{ threads: ChatThread[] }>(`/${enc(id)}/threads`)).threads;
}

export async function createThread(id: string): Promise<ChatThread> {
  return (await call<{ thread: ChatThread }>(`/${enc(id)}/threads`, { method: 'POST' })).thread;
}

export async function listMessages(id: string, threadId: string): Promise<ChatMessage[]> {
  return (await call<{ messages: ChatMessage[] }>(`/${enc(id)}/threads/${enc(threadId)}/messages`))
    .messages;
}

/** Сообщение помощнику: ответ приходит потоком (delta), затем done с сохранённым сообщением. */
export async function sendMessage(
  id: string,
  threadId: string,
  content: string,
  handlers: {
    onDelta: (text: string) => void;
    onDone: (message: ChatMessage, chargedCredits: number | null) => void;
    onError: (error: DiscoveryApiError) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/solutions/${enc(id)}/threads/${enc(threadId)}/messages`, {
      method: 'POST',
      headers: headers(),
      credentials: 'include',
      body: JSON.stringify({ content }),
      ...(signal ? { signal } : {}),
    });
  } catch {
    handlers.onError(new DiscoveryApiError('network_error', '', 0));
    return;
  }
  checkSessionInvalid(response);
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    handlers.onError(
      new DiscoveryApiError(
        body?.error?.code ?? 'unknown_error',
        body?.error?.message ?? '',
        response.status,
      ),
    );
    return;
  }
  await readSseStream(response.body, (event) => {
    const data = JSON.parse(event.data) as Record<string, unknown>;
    if (event.event === 'delta') handlers.onDelta(String(data.content ?? ''));
    else if (event.event === 'done')
      handlers.onDone(
        data.message as ChatMessage,
        typeof data.chargedCredits === 'number' ? data.chargedCredits : null,
      );
    else if (event.event === 'error')
      handlers.onError(
        new DiscoveryApiError(String(data.code ?? 'error'), String(data.message ?? ''), 200),
      );
  });
}

// ─── Бот для клиентов: кабинет владельца ─────────────────────────────────────

/** Сайт, где открывали виджет бота (P10): адрес сайта и когда его видели. */
export interface WidgetSiteView {
  origin: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface BotOverview {
  settings: BotSettings;
  today: BotToday;
  publicUrl: string;
  /** Умения открыты: владелец задаёт предел скидки. */
  discountOpen?: boolean;
  /** Привязан ли Telegram владельца (уведомления о заявках); у старого сервера поля нет. */
  leadNotify?: { telegramLinked: boolean };
  /** Где установлен виджет; у старого сервера поля нет. */
  install?: { sites: WidgetSiteView[] };
  /** Каталог автоматизаций с переключателями бота (сервер: builder/automations.ts); у старого сервера поля нет. */
  automations?: AutomationView[];
  /** Обращения в этом месяце по тарифу (P3); у старого сервера поля нет. */
  requests?: {
    tier: 'start' | 'growth' | 'business' | 'scale' | null;
    used: number;
    included: number | null;
    limit: number | null;
    state: 'ok' | 'warning' | 'grace' | 'leads_only' | 'no_tier';
    periodEnd: string;
    /** Тарифы включены (TIER_ENFORCED): ограничения действуют. */
    enforced?: boolean;
  };
}

/** «Ответить самому» (docs/OWNER_TAKEOVER.md): с какого момента и когда разговор сам вернётся агенту. */
export interface ConversationTakeover {
  since: string;
  until: string;
}

/** Канал разговора: страница бота и виджет, Telegram или WhatsApp. */
export type ConversationChannel = 'web' | 'telegram' | 'whatsapp';
/** У записи личный Telegram владельца — отдельный канал. */
export type BookingChannel = ConversationChannel | 'telegram_business';

export interface BotConversationView {
  id: string;
  solutionId: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  /** Разговор ведёт владелец; `null` или нет поля (старый сервер) — агент. */
  takeover?: ConversationTakeover | null;
  channel?: ConversationChannel;
  /** Личный чат владельца в Telegram (Telegram Business); старый сервер поля не присылает. */
  personalTelegram?: boolean;
}

export interface BotMessageView {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  model: { id: string; name: string } | null;
  offerContact: boolean;
  /** Ответа на вопрос клиента не было в ваших данных (попадает в «Вопросы без ответа» сводки). */
  noAnswer?: boolean;
  /** 👍/👎 владельца; нет — не оценён. */
  rating?: BotMessageRating;
  /** Не агент: `owner` — ваш ответ клиенту, `notice` — уведомление клиенту о подключении и возврате. */
  author?: 'owner' | 'notice';
  /** Доставка вашего ответа: `sent`, `in_chat` (сайт) или код ошибки (`blocked`, `no_channel`…). */
  delivery?: string;
  /** «Черновик»: ответ агента ушёл после вашей проверки — как есть или исправленным. */
  reviewed?: 'sent' | 'edited';
  status: 'complete' | 'error';
  chargedCredits: number;
  createdAt: string;
}

export type BotMessageRating = 'good' | 'bad';

export interface BotLeadView {
  id: string;
  solutionId: string;
  conversationId: string | null;
  name: string;
  contact: string;
  question: string;
  status: 'new' | 'done';
  createdAt: string;
  updatedAt: string;
}

export function fetchBot(id: string): Promise<BotOverview> {
  return call(`/${enc(id)}/bot`);
}

export type AutomationTemplateId = 'lead_to_sheet' | 'lead_to_manager' | 'daily_lead_summary';

export interface AutomationView {
  id: AutomationTemplateId;
  version: number;
  event: 'lead.created' | 'schedule.daily';
  enabled: boolean;
  options?: { email: boolean; telegram: boolean };
  available: boolean;
  risk: 'low' | 'medium' | 'high' | 'critical';
  approval: 'none' | 'required' | 'forbidden';
  connections: Array<{
    id: 'google_sheets' | 'owner_email' | 'owner_telegram';
    kind: 'external_service' | 'account';
    optional?: boolean;
  }>;
  /** Анализ предлагал этот шаблон в «Как будет работать»; у старого сервера поля нет. */
  fromAnalysis?: boolean;
}

export type AutomationsPatch = Partial<
  Record<
    AutomationTemplateId,
    { enabled?: boolean; confirmed?: boolean; options?: { email?: boolean; telegram?: boolean } }
  >
>;

/** Переключатели каталога автоматизаций бота: `PUT /bot` с полем `automations`. */
export function saveBotAutomations(
  id: string,
  automations: AutomationsPatch,
): Promise<BotOverview> {
  return call(`/${enc(id)}/bot`, { method: 'PUT', ...json({ automations }) });
}

export function saveBot(id: string, patch: BotSettingsPatch): Promise<BotOverview> {
  return call(`/${enc(id)}/bot`, { method: 'PUT', ...json(patch) });
}

export async function previewBot(
  id: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
): Promise<{ content: string; offerContact: boolean; chargedCredits: number }> {
  return (
    await call<{ reply: { content: string; offerContact: boolean; chargedCredits: number } }>(
      `/${enc(id)}/bot/preview`,
      { method: 'POST', ...json({ messages }) },
    )
  ).reply;
}

export async function listBotConversations(id: string): Promise<BotConversationView[]> {
  return (await call<{ conversations: BotConversationView[] }>(`/${enc(id)}/conversations`))
    .conversations;
}

export interface BotConversationDetails {
  messages: BotMessageView[];
  takeover: ConversationTakeover | null;
  channel: ConversationChannel;
  /** Личный чат владельца в Telegram (Telegram Business); старый сервер поля не присылает. */
  personalTelegram?: boolean;
  /** «Черновик»: ответ агента ждёт вашего решения (клиент его ещё не видел). */
  draft: BotReplyDraftView | null;
}

/** Черновик ответа агента (docs/DRAFT_MODE.md). */
export interface BotReplyDraftView {
  id: string;
  conversationId: string;
  questionMessageId: string;
  content: string;
  offerContact: boolean;
  status: 'pending' | 'sent' | 'edited' | 'expired' | 'superseded' | 'cancelled';
  decideUntil: string;
  createdAt: string;
}

export interface BotDraftsOverview {
  enabled: boolean;
  drafts: BotReplyDraftView[];
  /** За `days` дней: черновиков всего и отправлено без правок («пора выключать»). */
  stats: { days: number; total: number; sentAsIs: number };
}

export async function fetchDrafts(id: string): Promise<BotDraftsOverview> {
  return call(`/${enc(id)}/drafts`);
}

/** «Отправить»: ответ агента уходит клиенту как есть. 409 — срок вышел или уже решено. */
export async function sendDraft(
  id: string,
  draftId: string,
): Promise<{ message: BotMessageView; draft: BotReplyDraftView }> {
  return call(`/${enc(id)}/drafts/${enc(draftId)}/send`, { method: 'POST' });
}

/** «Исправить»: клиенту уходит ваш текст (до 1000 символов). */
export async function editDraft(
  id: string,
  draftId: string,
  content: string,
): Promise<{ message: BotMessageView; draft: BotReplyDraftView }> {
  return call(`/${enc(id)}/drafts/${enc(draftId)}/edit`, {
    method: 'POST',
    ...json({ content }),
  });
}

export async function fetchBotConversation(
  id: string,
  conversationId: string,
): Promise<BotConversationDetails> {
  const found = await call<{
    messages: BotMessageView[];
    takeover?: ConversationTakeover | null;
    channel?: ConversationChannel;
    personalTelegram?: boolean;
    draft?: BotReplyDraftView | null;
  }>(`/${enc(id)}/conversations/${enc(conversationId)}`);
  return {
    messages: found.messages,
    takeover: found.takeover ?? null,
    channel: found.channel ?? 'web',
    personalTelegram: found.personalTelegram === true,
    draft: found.draft ?? null,
  };
}

/** «Ответить самому»: агент в разговоре молчит, клиенту — уведомление о подключении человека. */
export async function takeOverConversation(
  id: string,
  conversationId: string,
): Promise<{ takeover: ConversationTakeover; notice: BotMessageView | null }> {
  return call(`/${enc(id)}/conversations/${enc(conversationId)}/takeover`, { method: 'POST' });
}

/** Вернуть разговор агенту: клиенту — уведомление «снова отвечает ИИ-помощник». */
export async function releaseConversation(
  id: string,
  conversationId: string,
): Promise<{ notice: BotMessageView | null }> {
  return call(`/${enc(id)}/conversations/${enc(conversationId)}/takeover`, { method: 'DELETE' });
}

/**
 * Ваш ответ клиенту тем же каналом (сайт или Telegram). Сам берёт разговор. `clientMessageId` —
 * один на сообщение: повтор запроса второй раз не отправляется.
 */
export async function sendOwnerReply(
  id: string,
  conversationId: string,
  content: string,
  clientMessageId: string,
): Promise<{
  message: BotMessageView;
  notice: BotMessageView | null;
  takeover: ConversationTakeover;
  duplicate: boolean;
}> {
  return call(`/${enc(id)}/conversations/${enc(conversationId)}/replies`, {
    method: 'POST',
    ...json({ content, clientMessageId }),
  });
}

/** 👍/👎 ответу агента в «Диалогах»; `null` — снять оценку. Возвращает сообщение с оценкой. */
export async function rateBotMessage(
  id: string,
  conversationId: string,
  messageId: string,
  rating: BotMessageRating | null,
): Promise<BotMessageView> {
  return (
    await call<{ message: BotMessageView }>(
      `/${enc(id)}/conversations/${enc(conversationId)}/messages/${enc(messageId)}/rating`,
      { method: 'PUT', ...json({ rating }) },
    )
  ).message;
}

/**
 * Удалить разговор: сообщения, заявки из него и чат Telegram — без возврата. `leads` — сколько
 * заявок удалено вместе с ним.
 */
export async function deleteBotConversation(
  id: string,
  conversationId: string,
): Promise<{ leads: number }> {
  const { leads } = await call<{ deleted: true; leads: number }>(
    `/${enc(id)}/conversations/${enc(conversationId)}`,
    { method: 'DELETE' },
  );
  return { leads };
}

/** Схема бота только для чтения (сервер: builder/diagram.ts). */
export interface BotDiagramNode {
  id: string;
  kind: 'trigger' | 'agent' | 'tool' | 'event' | 'step' | 'service';
  label: string;
  risk?: 'low' | 'medium' | 'high' | 'critical';
  state?: 'ok' | 'attention' | 'paused' | 'off';
  stateLabel?: string;
  level: number;
  row: number;
}

export interface BotDiagram {
  nodes: BotDiagramNode[];
  edges: Array<{ from: string; to: string }>;
  description: string[];
}

export async function fetchBotDiagram(id: string): Promise<BotDiagram> {
  return call<BotDiagram>(`/${enc(id)}/bot/diagram`);
}

export async function listBotLeads(id: string): Promise<BotLeadView[]> {
  return (await call<{ leads: BotLeadView[] }>(`/${enc(id)}/leads`)).leads;
}

export async function setBotLeadStatus(
  id: string,
  leadId: string,
  status: BotLeadView['status'],
): Promise<BotLeadView> {
  return (
    await call<{ lead: BotLeadView }>(`/${enc(id)}/leads/${enc(leadId)}`, {
      method: 'PATCH',
      ...json({ status }),
    })
  ).lead;
}

// ─── Агент-работник: запись клиентов (docs/AGENT_WORKER_V1.md) ──────────────────────────────

export const WORKER_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type WorkerWeekday = (typeof WORKER_WEEKDAYS)[number];

export const WORKER_LIMITS = {
  services: 30,
  intervalsPerDay: 4,
  serviceName: 120,
  price: 60,
} as const;

export interface WorkerService {
  key: string;
  name: string;
  minutes: number;
  price?: string;
}

export interface WorkerSettings {
  enabled: boolean;
  timeZone: string;
  services: WorkerService[];
  hours: Record<WorkerWeekday, Array<{ from: string; to: string }>>;
  slotStepMinutes: 15 | 30 | 60;
  bufferMinutes: number;
  minLeadHours: number;
  horizonDays: number;
  perCustomerActive: number;
  requirePhone: boolean;
  confirm: {
    create: 'auto' | 'owner';
    change: 'auto' | 'owner' | 'auto_before';
    changeBeforeHours: number;
    autoPerDay: number;
  };
  reminders: { enabled: boolean; hour: number };
  /** Календарь «Записи Ketner»: пишет только сервер. */
  calendar?: { id: string };
  /** Таблица цен и наличия: пишет только сервер (`saveCatalog`). */
  catalog?: WorkerCatalog;
}

/** Колонки таблицы цен: номер от 0 (A) до 9 (J). */
export interface WorkerCatalogColumns {
  name: number;
  price?: number;
  stock?: number;
  unit?: number;
}

export interface WorkerCatalog {
  fileId: string;
  /** Название файла в Google. */
  title: string;
  sheet: string;
  columns: WorkerCatalogColumns;
}

export type WorkerProblem =
  | 'not_available'
  | 'tier_required'
  | 'not_platform'
  | 'google_not_connected'
  | 'google_reconnect'
  | 'no_services'
  | 'no_hours';

export interface WorkerView {
  available: boolean;
  /**
   * `tier_required` — запись входит в тарифы (все от Start), а у аккаунта такого нет: карточка
   * показывает это и уже созданные записи. Нет поля (старый сервер) — как `available`.
   */
  access?: 'open' | 'tier_required' | 'off';
  platform: boolean;
  google: 'connected' | 'not_connected' | 'reconnect_required' | 'scope_missing';
  settings: WorkerSettings;
  problems: WorkerProblem[];
  /** Таблицу цен можно выбрать (на сервере есть подключение Google Таблицы). */
  prices?: boolean;
}

export type BookingStatus =
  'confirmed' | 'awaiting_owner' | 'declined' | 'expired' | 'cancelled' | 'rescheduled';

export type VisitOutcome = 'came' | 'no_show';

export interface BookingView {
  id: string;
  conversationId: string | null;
  serviceKey: string;
  serviceName: string;
  startsAt: string;
  endsAt: string;
  customerName: string;
  customerContact: string | null;
  channel: BookingChannel;
  status: BookingStatus;
  confirmedBy: 'auto' | 'owner' | null;
  rescheduledFrom: string | null;
  /** Что ждёт решения владельца: новая запись, перенос (эта строка — новое время) или отмена. */
  pendingChange: 'create' | 'reschedule' | 'cancel' | null;
  /** Срок решения; не решили — изменение не применяется. */
  decisionUntil: string | null;
  /** Напоминание клиенту накануне: запланировано (`remindAt`), отправлено, пропущено или не дошло. */
  reminder:
    | 'none'
    | 'scheduled'
    | 'sent'
    | 'skipped_late'
    | 'skipped_no_channel'
    | 'skipped_window'
    | 'failed';
  remindAt: string | null;
  /** Отметка владельца о прошедшем визите. */
  visitOutcome?: VisitOutcome | null;
  calendarSynced: boolean;
  conversationDeleted: boolean;
  /** Копия в Google: записана, идёт, не удалась; null — действия в Google нет. */
  calendar: 'synced' | 'pending' | 'failed' | null;
  /** Запись — в системе бизнеса (Altegio), а не в календаре Ketner. */
  external?: boolean;
  createdAt: string;
}

export async function fetchWorker(id: string): Promise<WorkerView> {
  return (await call<{ worker: WorkerView }>(`/${enc(id)}/worker`)).worker;
}

/**
 * Настройки целиком, без `calendar` и `catalog` (их пишет сервер). Отказ включить —
 * `409 cannot_enable`, `details.problems`.
 */
export async function saveWorker(id: string, settings: WorkerSettings): Promise<WorkerView> {
  const { calendar: _calendar, catalog: _catalog, ...body } = settings;
  return (
    await call<{ worker: WorkerView }>(`/${enc(id)}/worker`, { method: 'PUT', ...json(body) })
  ).worker;
}

/** Файл из Google Picker: название, листы и их первая строка (колонки A–J). */
export async function previewCatalog(
  id: string,
  fileId: string,
): Promise<{ title: string; sheets: Array<{ title: string; headers: string[] }> }> {
  return call(`/${enc(id)}/worker/catalog/preview`, { method: 'POST', ...json({ fileId }) });
}

/** Сохранить таблицу цен: сервер проверит доступ и лист. */
export async function saveCatalog(
  id: string,
  body: { fileId: string; sheet: string; columns: WorkerCatalogColumns },
): Promise<WorkerView> {
  return (
    await call<{ worker: WorkerView }>(`/${enc(id)}/worker/catalog`, {
      method: 'PUT',
      ...json(body),
    })
  ).worker;
}

/** «Обновить сейчас»: таблица читается заново. */
export async function refreshCatalog(id: string): Promise<{ rows: number; readAt: string }> {
  return call(`/${enc(id)}/worker/catalog/refresh`, { method: 'POST' });
}

/** «Отключить»: агент больше не читает таблицу (файл в Google не трогается). */
export async function removeCatalog(id: string): Promise<WorkerView> {
  return (await call<{ worker: WorkerView }>(`/${enc(id)}/worker/catalog`, { method: 'DELETE' }))
    .worker;
}

export async function listBookings(id: string): Promise<BookingView[]> {
  return (await call<{ bookings: BookingView[] }>(`/${enc(id)}/bookings`)).bookings;
}

/** `message` — что владельцу ещё сделать самому. */
export async function cancelBooking(
  id: string,
  bookingId: string,
): Promise<{ booking: BookingView; message?: string }> {
  return call(`/${enc(id)}/bookings/${enc(bookingId)}/cancel`, { method: 'POST' });
}

/** Решение владельца по ожидающей записи, переносу или отмене. `message` — что сделано и сказано клиенту. */
export async function decideBooking(
  id: string,
  bookingId: string,
  decision: 'confirm' | 'decline',
): Promise<{
  booking: BookingView;
  outcome: 'confirmed' | 'declined' | 'expired';
  message: string;
}> {
  const { booking, outcome, message } = await call<{
    booking: BookingView;
    outcome: 'confirmed' | 'declined' | 'expired';
    message: string;
  }>(`/${enc(id)}/bookings/${enc(bookingId)}/decision`, { method: 'POST', ...json({ decision }) });
  return { booking, outcome, message };
}

/** `null` — снять отметку. */
export async function markVisit(
  id: string,
  bookingId: string,
  outcome: VisitOutcome | null,
): Promise<void> {
  await call(`/${enc(id)}/bookings/${enc(bookingId)}/visit`, {
    method: 'POST',
    body: JSON.stringify({ outcome }),
  });
}

export async function syncBooking(id: string, bookingId: string): Promise<BookingView> {
  return (
    await call<{ booking: BookingView }>(`/${enc(id)}/bookings/${enc(bookingId)}/sync`, {
      method: 'POST',
    })
  ).booking;
}

export async function deleteBooking(
  id: string,
  bookingId: string,
): Promise<{ declinedReschedule: boolean; message: string }> {
  const { declinedReschedule, message } = await call<{
    deleted: true;
    declinedReschedule: boolean;
    message: string;
  }>(`/${enc(id)}/bookings/${enc(bookingId)}`, { method: 'DELETE' });
  return { declinedReschedule, message };
}

// ─── «Входящие» (docs/PRODUCT_V2.md, раздел 3): что ждёт владельца по всем агентам ───────────

interface InboxBase {
  solutionId: string;
  solutionName: string;
  /** Срок решения или время события. */
  at: string;
}

/** Карточка ленты. Текст клиента — простой текст, до 300 символов: показывать только текстом. */
export type InboxItem =
  | (InboxBase & {
      kind: 'draft';
      id: string;
      conversationId: string;
      channel: ConversationChannel;
      question: string;
      proposal: string;
      offerContact: boolean;
      decideUntil: string;
    })
  | (InboxBase & {
      kind: 'booking';
      id: string;
      conversationId: string | null;
      channel: BookingChannel;
      change: 'create' | 'reschedule' | 'cancel';
      customerName: string;
      serviceName: string;
      startsAt: string;
      endsAt: string;
      decideUntil: string;
      /** Altegio не ответил: владелец смотрит, есть ли там запись. */
      external?: boolean;
    })
  | (InboxBase & {
      /** Напоминание замолчавшему клиенту личного Telegram. */
      kind: 'followup';
      id: string;
      conversationId: string;
      channel: ConversationChannel;
      step: 1 | 2 | 3;
      /** `bot` — уйдёт по вашему «Отправить»; `owner` — отправляете вы сами в своём чате. */
      delivery: 'bot' | 'owner';
      question: string;
      proposal: string;
      /** Чат с клиентом в приложении Telegram. */
      chatUrl: string | null;
      decideUntil: string;
    })
  | (InboxBase & {
      kind: 'reply';
      conversationId: string;
      channel: ConversationChannel;
      lastMessage: string;
      lastAt: string;
      /** Когда разговор сам вернётся агенту, если не ответить. */
      until: string;
    })
  | (InboxBase & {
      kind: 'lead';
      id: string;
      conversationId: string | null;
      name: string;
      contact: string;
      question: string;
      createdAt: string;
    })
  | {
      /** Письмо владельцу: отвечает он сам из своей почты. */
      kind: 'mail';
      id: string;
      at: string;
      account: string;
      fromName: string | null;
      fromAddress: string;
      /** Куда отвечать; `null` — некуда (`no-reply@…`). */
      replyTo: string | null;
      subject: string | null;
      /** `false` — Ketner письмо не разобрал. */
      sorted: boolean;
      summary: string | null;
      /** До 2 000 символов. */
      text: string | null;
      proposal: string | null;
    };

export interface InboxView {
  items: InboxItem[];
  counts: {
    draft: number;
    booking: number;
    followup: number;
    reply: number;
    lead: number;
    mail: number;
  };
  /** Карточек больше, чем показано. */
  truncated: boolean;
}

/**
 * Напоминание замолчавшему клиенту: `send` — отправить от вашего имени, `owner-sent` — вы отправили
 * сами, `dismiss` — больше не напоминать в этом разговоре.
 */
export async function decideFollowup(
  id: string,
  followupId: string,
  action: 'send' | 'owner-sent' | 'dismiss',
): Promise<void> {
  await call(`/${enc(id)}/followups/${enc(followupId)}/${action}`, { method: 'POST' });
}

/** Письмо закрыто: `replied` — ответили сами, `dismiss` — отвечать не нужно. */
export async function closeLetter(id: string, action: 'replied' | 'dismiss'): Promise<void> {
  await call(`/inbox/mail/${enc(id)}/${action}`, { method: 'POST' });
}

/** Лента «Входящих»: сначала то, у чего есть срок, по сроку; затем новые первыми. */
export async function fetchInbox(): Promise<InboxView> {
  return call<InboxView>('/inbox');
}

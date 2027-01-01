import { getAuthToken } from '@/features/auth/auth-store';
import { checkSessionInvalid, getGuestId } from '@/features/chat/api';
import { API_BASE } from '@/lib/api-config';
import type { Language } from '@/features/preferences/preferences-store';
import type { BusinessProfileData, SolutionType } from '@/features/pricing/api';

/**
 * Клиент API анализа задач (`/api/analyses`, docs/api.md). Гость работает по гостевому id этого
 * браузера; после входа анализ, начатый здесь гостем, сервер переносит в аккаунт.
 */

export type AnalysisMode = 'free' | 'paid' | 'deep';
export type AnalysisStatus = 'analyzing' | 'needs_answers' | 'discovering' | 'ready' | 'failed';
export type StageStatus = 'pending' | 'running' | 'done' | 'failed';
export type FeasibilityStatus = 'ready' | 'needs_setup' | 'needs_integration' | 'not_supported';

export interface Question {
  id: string;
  text: string;
  reason: string;
  optional: boolean;
  kind: 'text' | 'choice';
  options?: string[];
  /**
   * Вопрос о ключевом факте (где пишут клиенты, что после заявки, объёмы, где данные): ответ нужен,
   * пропуска нет — без него анализ получится общим. У старых анализов поля нет.
   */
  fact?: 'channels' | 'after_request' | 'volume' | 'data_location' | null;
}

export type AnswerRecord = { skipped: true } | { value: string };
export type Answers = Record<string, AnswerRecord>;

export interface StageView {
  status: StageStatus;
  model: { id: string; name: string } | null;
  attempts: number;
  error: { code: string; message: string } | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface FeasibilityItem {
  capability: string;
  label: string;
  /** Что сделать или почему нельзя. */
  hint: string;
  status: FeasibilityStatus;
}

export type Impact =
  | {
      kind: 'estimate';
      hoursPerWeek: [number, number];
      formula: string;
      inputs: Array<{ label: string; value: string; source: 'user' }>;
      assumptions: string[];
      benefit: string;
      note: string;
    }
  | { kind: 'qualitative'; benefit: string; missing: string; note: string };

/** Области карты анализа (сервер: discovery/analysis-map.ts). */
export type AreaId = 'clients' | 'sales' | 'content' | 'documents' | 'routine';
/** Готовые автоматизации; сервер отдаёт только доступные. */
export type RecipeId =
  'personal_assistant' | 'customer_bot' | 'study_assistant' | 'weekly_content' | OwnServiceId;

/** Разделы Ketner, которые анализ предлагает сам (сервер: discovery/own-services.ts). */
export type OwnServiceId = 'own_crm' | 'own_money' | 'own_documents' | 'own_stock' | 'own_staff';

/** Подходящий раздел, которого нет среди возможностей, и причина словами человека. */
export interface OwnServiceView {
  id: OwnServiceId;
  path: string;
  name: string;
  does: string;
  reason: string;
  launch: 'now' | 'soon';
}

export interface AreaCoverage {
  area: AreaId;
  status: 'found' | 'not_relevant' | 'unclear';
  opportunities: number;
  note: string;
}

export interface SiteFindingView {
  rule: string;
  text: string;
  /** Путь страницы, к которой относится находка. */
  page: string;
}

export type SiteSourceView =
  | {
      url: string;
      ok: true;
      title: string;
      /** Прочитанные страницы, главная первой (у старых анализов поля нет). */
      pages?: string[];
      /** «Разбор сайта»: что теряет заявки (правила сервера по фактам). */
      review?: SiteFindingView[];
    }
  | { url: string; ok: false; reason: string };

/**
 * Статус возможности от сервера — один источник правды для счётчика, метки, кнопки и блоков:
 * `now` — запускается сейчас, `team` — с командой Ketner, `soon` — скоро.
 */
export type LaunchStatus = 'now' | 'soon' | 'team';

export interface OpportunityView {
  id: string;
  position: number;
  title: string;
  area: AreaId | null;
  recipe: RecipeId | null;
  /** Раздел Ketner, который решает задачу (рецепт `own_…`): название и страница. */
  section?: { name: string; path: string } | null;
  /** У старого сервера поля нет: тогда статус выводится из рецепта (report.tsx, statusOf). */
  launch?: LaunchStatus;
  /** Группа отчёта (анализ v2): `null` или нет поля — прежний список без групп. */
  group?: 'main' | 'today' | 'other' | null;
  /** Что теряется сейчас — с проверенной сервером цитатой. */
  lostNow?: {
    text: string;
    source: 'site' | 'answer' | 'description';
    page: string | null;
    evidence: string;
  } | null;
  /** Как будет работать: событие → шаги → результат. */
  flow?: {
    trigger: string;
    steps: string[];
    result: string;
    /** Событие и шаги из словаря автоматизаций (docs/ANALYSIS_V2.md, 3.4); у старых анализов нет. */
    event?: string | null;
    actions?: string[];
  } | null;
  /** Место по ценности для этого бизнеса (1 — главное) и почему. */
  valueRank?: number | null;
  valueReason?: string;
  /** Анализ v2, B4: возможность листа ожидания «Хочу это» (только у «скоро»); null — кнопки нет. */
  waitlist?: WaitlistCapability | null;
  /** Аккаунт уже отметил эту возможность. */
  wanted?: boolean;
  problem: string;
  solution: string;
  requires: string[];
  otherRequirement: string | null;
  /** Что нужно от владельца для запуска; у новых анализов не пустой (discovery/honesty.ts). */
  dataNeeded: string[];
  /** Честность анализа: хватит простой автоматизации без ИИ — как; иначе null. У старых — нет. */
  simplerOption?: string | null;
  integrationsNeeded: string[];
  effort: 'low' | 'medium' | 'high';
  effortReason: string;
  risks: string[];
  limitations: string[];
  successCriteria: string[];
  firstStep: string;
  feasibilityStatus: FeasibilityStatus;
  /** Вид решения и неизвестные (у анализов до сметы — нет). */
  solutionType?: SolutionType;
  unknowns?: string[];
  assumptions?: string[];
  feasibility: {
    status: FeasibilityStatus;
    blockers: FeasibilityItem[];
    available: FeasibilityItem[];
  };
  impact: Impact;
  priority: number;
}

export interface SourcedText {
  text: string;
  source: 'user' | 'inferred';
}

/** Профиль бизнеса после разбора описания (этап context). У старых анализов части полей нет. */
export interface BusinessContext {
  domain: string;
  summary: string;
  /** Реплика перед уточняющими вопросами. */
  intro?: string;
  goals?: SourcedText[];
  tasks?: Array<{ id: string; title: string }>;
  recurringProcesses?: Array<{ title: string; steps: string[] }>;
  tools?: SourcedText[];
  constraints?: SourcedText[];
  missing?: Array<{ field: string; why: string }>;
  /** Структурированный профиль бизнеса (модель + правки человека). */
  profile?: BusinessProfileData;
}

export interface AnalysisView {
  id: string;
  status: AnalysisStatus;
  mode: AnalysisMode;
  /** Смотрит администратор: показать модель поиска возможностей (сервер, B7). */
  showModel?: boolean;
  language: Language;
  guest: boolean;
  inputText: string;
  context: BusinessContext | null;
  questions: Question[];
  answers: Answers;
  summary: string | null;
  coverage: AreaCoverage[] | null;
  source: SiteSourceView | null;
  saved: boolean;
  stages: { context: StageView | null; discovery: StageView | null };
  opportunities: OpportunityView[];
  /** Разделы Ketner, которые подходят, но среди возможностей не названы; у старого сервера нет. */
  ownServices?: OwnServiceView[];
  cost: { chargedCredits: number; sponsored: boolean };
  createdAt: string;
  updatedAt: string;
}

export interface RerunQuote {
  model: string;
  typicalCredits: number;
  maxCredits: number;
  loginRequired: boolean;
}

export interface PaidOffer {
  model: string;
  typicalCredits: number;
  maxCredits: number;
  loginRequired: boolean;
}

export type FreeUnavailableReason =
  'daily_limit' | 'ip_limit' | 'disposable_email' | 'budget_exhausted';

/** Анализ по тарифу (B6): сколько в сутки и сколько уже запущено; исчерпано — почему. */
export type TierOffer = {
  id: 'start' | 'growth' | 'business' | 'scale';
  name: string;
  perDay: number;
  usedToday: number;
  model: string;
} & ({ available: true } | { available: false; reason: 'daily' | 'month'; resetsAt: string });

/**
 * Что будет, если запустить анализ сейчас (анализ одного вида, B6): без тарифа — бесплатный, с
 * тарифом — по тарифу. Выбора «за кредиты» или «глубокий» нет.
 */
export interface Offer {
  free:
    | { available: true; model: string }
    | { available: false; reason: FreeUnavailableReason; resetsAt: string }
    | null;
  tier: TierOffer | null;
  /** Гостю: больше анализов — после входа и на тарифе. */
  loginRequired?: boolean;
}

/** Ошибка API анализа: код, текст сервера и подробности отказа (цена, причина, время сброса). */
export class DiscoveryApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'DiscoveryApiError';
  }
}

/** Возможности листа ожидания «Хочу это» (docs/ANALYSIS_V2.md, 4.2). */
export type WaitlistCapability =
  'crm' | 'calendar_booking' | 'follow_ups' | 'messengers' | 'email' | 'auto_posting';

async function call<T>(
  path: string,
  init: RequestInit = {},
  language?: Language,
  root = '/analyses',
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Guest-Id': getGuestId(),
  };
  const token = getAuthToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (language) headers['Accept-Language'] = language;
  Object.assign(headers, init.headers ?? {});
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${root}${path}`, {
      ...init,
      headers,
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

export function fetchOffer(language: Language): Promise<Offer> {
  return call<Offer>('/offer', {}, language);
}

export async function createAnalysis(
  input: { text: string; language: Language; mode?: AnalysisMode; confirm?: boolean },
  idempotencyKey: string,
): Promise<AnalysisView> {
  const body = await call<{ analysis: AnalysisView }>('', {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(input),
  });
  return body.analysis;
}

export type RetryQuote =
  | { stage: 'context' | 'discovery'; sponsored: true }
  | ({ stage: 'context' | 'discovery'; sponsored: false } & RerunQuote);

export type PlanStepStatus = 'todo' | 'in_progress' | 'done' | 'skipped';

export interface PlanStep {
  id: string;
  title: string;
  description: string;
  dependsOn: string[];
  doneWhen: string;
  status: PlanStepStatus;
  updatedAt: string | null;
}

export interface PlanView {
  id: string;
  analysisId: string;
  opportunityId: string;
  opportunityTitle: string;
  kind: 'brief' | 'full';
  status: 'generating' | 'ready' | 'failed';
  summary: string | null;
  steps: PlanStep[];
  risks: string[];
  successCriteria: string[];
  model: { id: string; name: string } | null;
  error: { code: string; message: string } | null;
  cost: { chargedCredits: number; sponsored: boolean };
  createdAt: string;
  updatedAt: string;
}

export interface PlansSummary {
  offer: {
    free: { available: true; model: string } | { available: false; usedFor: string | null };
    paid: PaidOffer & {
      confirmationRequired: boolean;
      /** Полный план входит в тариф (B6). */
      included?: boolean;
      /** Полный план — на тарифе: без тарифа к анализу входит один краткий план. */
      tierRequired?: boolean;
    };
  };
  items: Array<{
    id: string;
    opportunityId: string;
    kind: 'brief' | 'full';
    status: PlanView['status'];
  }>;
}

export type PlanRetryQuote = { sponsored: true } | ({ sponsored: false } & RerunQuote);

export interface AnalysisResponse {
  analysis: AnalysisView;
  /** Планы внедрения: что составлено и что доступно (только у готового анализа). */
  plans: PlansSummary | null;
  /** Цена обновления анализа при изменении ответов (только у готового анализа с вопросами). */
  rerun: RerunQuote | null;
  /** Цена повтора упавшего этапа. */
  retry: RetryQuote | null;
  /**
   * Есть ли у вошедшего человека платный тариф — для статуса «С командой Ketner». Разовых смет в
   * отчёте нет (решение владельца от 27.11.2026): сервер их считает, но в ответ не отдаёт.
   */
  paidTier?: boolean;
  /** Этот тариф — пробный период: помощь команды в него не входит. */
  trial?: boolean;
}

export function fetchAnalysis(id: string): Promise<AnalysisResponse> {
  return call(`/${encodeURIComponent(id)}`);
}

export interface AnalysisListItem {
  id: string;
  status: AnalysisStatus;
  mode: AnalysisMode;
  title: string;
  excerpt: string;
  saved: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function listAnalyses(): Promise<AnalysisListItem[]> {
  const body = await call<{ analyses: AnalysisListItem[] }>('');
  return body.analyses;
}

export async function setAnalysisSaved(id: string, saved: boolean): Promise<void> {
  await call(`/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ saved }) });
}

/** «Хочу это»: отметка в листе ожидания (повторная ничего не добавляет). */
export async function joinWaitlist(
  capability: WaitlistCapability,
  analysisId: string,
  opportunityId: string,
): Promise<void> {
  await call(
    '',
    { method: 'POST', body: JSON.stringify({ capability, analysisId, opportunityId }) },
    undefined,
    '/waitlist',
  );
}

export async function leaveWaitlist(capability: WaitlistCapability): Promise<void> {
  await call(`/${encodeURIComponent(capability)}`, { method: 'DELETE' }, undefined, '/waitlist');
}

export async function deleteAnalysis(id: string): Promise<void> {
  await call(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

const planPath = (analysisId: string, planId: string) =>
  `/${encodeURIComponent(analysisId)}/plans/${encodeURIComponent(planId)}`;

export async function createPlan(
  analysisId: string,
  opportunityId: string,
  confirm = false,
): Promise<PlanView> {
  const body = await call<{ plan: PlanView }>(
    `/${encodeURIComponent(analysisId)}/opportunities/${encodeURIComponent(opportunityId)}/plan`,
    { method: 'POST', body: JSON.stringify(confirm ? { confirm: true } : {}) },
  );
  return body.plan;
}

export function fetchPlan(
  analysisId: string,
  planId: string,
): Promise<{ plan: PlanView; retry: PlanRetryQuote | null }> {
  return call(planPath(analysisId, planId));
}

export async function setPlanStepStatus(
  analysisId: string,
  planId: string,
  stepId: string,
  status: PlanStepStatus,
): Promise<PlanView> {
  const body = await call<{ plan: PlanView }>(
    `${planPath(analysisId, planId)}/steps/${encodeURIComponent(stepId)}`,
    { method: 'PATCH', body: JSON.stringify({ status }) },
  );
  return body.plan;
}

export async function retryPlan(analysisId: string, planId: string, confirm = false) {
  await call(`${planPath(analysisId, planId)}/retry`, {
    method: 'POST',
    body: JSON.stringify(confirm ? { confirm: true } : {}),
  });
}

export async function saveAnswersDraft(id: string, answers: Answers): Promise<void> {
  await call(`/${encodeURIComponent(id)}/answers`, {
    method: 'PUT',
    body: JSON.stringify({ answers }),
  });
}

export async function continueAnalysis(
  id: string,
  answers: Answers,
  confirm = false,
): Promise<{ rerun: boolean }> {
  const body = await call<{ rerun: boolean }>(`/${encodeURIComponent(id)}/continue`, {
    method: 'POST',
    body: JSON.stringify({ answers, ...(confirm ? { confirm: true } : {}) }),
  });
  return { rerun: body.rerun };
}

export async function retryAnalysis(id: string, confirm = false): Promise<void> {
  await call(`/${encodeURIComponent(id)}/retry`, {
    method: 'POST',
    body: JSON.stringify(confirm ? { confirm: true } : {}),
  });
}

/** Ключ идемпотентности: повторное нажатие или обрыв сети не создадут второй анализ. */
export function newIdempotencyKey(): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replaceAll('-', '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `an_${random}`.slice(0, 60);
}

/** Совпадают ли ответы по смыслу — так же, как на сервере (discovery/service.ts: sameAnswers). */
export function sameAnswers(a: Answers, b: Answers): boolean {
  const valueOf = (record: AnswerRecord | undefined) =>
    record && 'value' in record ? record.value.trim() : '';
  const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const id of ids) {
    if (valueOf(a[id]) !== valueOf(b[id])) return false;
  }
  return true;
}

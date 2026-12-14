import type { Flow, LostNow } from './schemas.js';
import type { SiteFact } from './site-facts.js';
import type { Language } from '../types.js';
import type { CapabilityId } from './capabilities.js';
import type { Feasibility, FeasibilityStatus } from './feasibility.js';
import type { AreaCoverage, AreaId, RecipeId } from './analysis-map.js';
import type { Impact } from './impact.js';
import type { AnalysisMode, StageName } from './model-policy.js';
import type { ContextOutput, Question } from './schemas.js';
import type { SolutionType } from '../pricing/catalog.js';
import type { WorkItemInput } from '../pricing/engine.js';

/**
 * Состояние анализа:
 * analyzing → needs_answers → discovering → ready; без вопросов — сразу discovering.
 * failed — этап упал; повтор запускает упавший этап снова.
 */
export type AnalysisStatus = 'analyzing' | 'needs_answers' | 'discovering' | 'ready' | 'failed';

export type StageStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StageRun {
  status: StageStatus;
  /** id запуска в учёте шлюза (`runId`). */
  taskId: string;
  model?: { id: string; name: string };
  /** Себестоимость этапа со всеми попытками, $. */
  costUsd: number;
  /** Списано с кредитов пользователя, $. */
  creditsUsd: number;
  attempts: number;
  error?: { code: string; message: string };
  /** Резерв бесплатного бюджета под этап (только бесплатный сценарий). */
  reservationId?: string;
  /**
   * Кто платит за этот запуск этапа. По умолчанию — по режиму анализа (бесплатный — сервис).
   * `user` у бесплатного анализа — повторный поиск возможностей после изменения ответов: он идёт
   * той же моделью, но за кредиты пользователя (бесплатный сценарий не генерирует повторно).
   */
  billing?: 'user';
  /** Бесплатный план (этап `plan` бесплатного анализа): для какой возможности он использован. */
  opportunityId?: string;
  startedAt?: string;
  finishedAt?: string;
}

export type AnswerRecord = { skipped: true } | { value: string };

export interface Analysis {
  id: string;
  /** Пользователь или гость (`guest_…`). */
  ownerId: string;
  guest: boolean;
  /** HMAC адреса (IPv6 — подсеть /64): для лимита бесплатных анализов с одного адреса. */
  ipHash: string | null;
  /** Учитывается в лимите бесплатных анализов с одного адреса (гость или аккаунт младше 7 дней). */
  ipLimited: boolean;
  mode: AnalysisMode;
  language: Language;
  status: AnalysisStatus;
  inputText: string;
  context: ContextOutput | null;
  questions: Question[];
  answers: Record<string, AnswerRecord>;
  summary: string | null;
  /** Карта анализа: что найдено в каждой из пяти областей (null — анализ до этапа A или не готов). */
  coverage: AreaCoverage[] | null;
  /** Сайт из описания, который прочитал сервер (null — ссылки не было). */
  source: SiteSource | null;
  stages: Partial<Record<StageName, StageRun>>;
  /** Сутки бюджета бесплатных анализов (`YYYY-MM-DD` в поясе бюджета); у платных — тоже, для квот. */
  budgetDay: string;
  idempotencyKey: string | null;
  /** Пользователь сохранил анализ (раздел «Сохранённые» в списке). */
  saved: boolean;
  createdAt: string;
  updatedAt: string;
  /** Номер версии записи: защищает от одновременной записи двух этапов. */
  version: number;
}

export interface Opportunity {
  id: string;
  analysisId: string;
  ownerId: string;
  position: number;
  title: string;
  /** Область карты анализа; у возможностей до этапа A — null. */
  area: AreaId | null;
  /** Доступная готовая автоматизация (кнопка «Приступить к автоматизации»), иначе null. */
  recipe: RecipeId | null;
  problem: string;
  solution: string;
  requires: CapabilityId[];
  otherRequirement: string | null;
  /**
   * Что нужно от владельца для запуска (прайс-лист, частые вопросы, часы работы, доступы). У новых
   * анализов не пустой: пустой ответ модели сервер дополняет (discovery/honesty.ts).
   */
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
  /** Вид решения (помощник, инструмент, процесс); у возможностей до сметы — нет. */
  solutionType?: SolutionType;
  /** Работы по внедрению из ответа модели (до проверки каталогом); у старых — нет. */
  workItems?: WorkItemInput[];
  /** Что неизвестно и влияет на объём работ. */
  unknowns?: string[];
  /** Допущения оценки. */
  assumptions?: string[];
  /** Анализ v2 (B3): что теряется сейчас — только с проверенной цитатой (evidence.ts). */
  lostNow?: LostNow | null;
  /** Анализ v2 (B3): событие → шаги → результат. */
  flow?: Flow | null;
  /** Место по ценности для этого бизнеса (1 — главное) и почему; у старых анализов нет. */
  valueRank?: number | null;
  valueReason?: string;
  feasibilityStatus: FeasibilityStatus;
  feasibility: Feasibility;
  impact: Impact;
  /** Порядок в отчёте: меньше — выше. */
  priority: number;
  createdAt: string;
}

export type PlanStepStatus = 'todo' | 'in_progress' | 'done' | 'skipped';

export interface PlanStep {
  id: string;
  title: string;
  description: string;
  /** id шагов, которые нужно сделать раньше (только предыдущие шаги). */
  dependsOn: string[];
  /** Критерий готовности шага. */
  doneWhen: string;
  status: PlanStepStatus;
  updatedAt: string | null;
}

/**
 * План внедрения одной возможности. Краткий (`brief`) — бесплатный план бесплатного анализа,
 * полный (`full`) — за кредиты. На одну возможность — один план.
 */
export interface Plan {
  id: string;
  analysisId: string;
  opportunityId: string;
  ownerId: string;
  kind: 'brief' | 'full';
  /** Чья модель: free — GPT-6 Luna, paid — MiMo-V2.6 Pro, deep — Claude Sonnet 5.5. */
  mode: AnalysisMode;
  /** Оплачивает сервис из бюджета бесплатных анализов. */
  sponsored: boolean;
  status: 'generating' | 'ready' | 'failed';
  opportunityTitle: string;
  summary: string | null;
  steps: PlanStep[];
  risks: string[];
  successCriteria: string[];
  run: StageRun;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** Прочитанный сайт: текст хранится, чтобы повтор этапа не открывал сайт заново. */
export type SiteSource =
  | {
      url: string;
      ok: true;
      title: string;
      description: string;
      /** Текст прочитанных страниц для модели (до 16 000 символов). */
      text: string;
      fetchedAt: string;
      /** Прочитанные страницы, главная первой (анализы до чтения нескольких страниц — без поля). */
      pages?: SiteSourcePage[];
      /** Факты с сайта с доказательствами (discovery/site-facts.ts). */
      facts?: SiteFact[];
    }
  | { url: string; ok: false; reason: string; fetchedAt: string };

export interface SiteSourcePage {
  path: string;
  title: string;
}

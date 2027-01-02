/**
 * Стенд шаблонов n8n для тестов шага 5b: подключение Notion, шаблоны у агентов и доставка заявок на
 * поддельных Notion и n8n (testing/fake-notion.ts), журнал в памяти. Без сети.
 */

import type { BotLead, Solution } from '../builder/types.js';
import { MemoryDeliveryJournal, N8N_DELIVERY } from '../google/delivery-journal.js';
import type { AutomationEngine } from '../n8n/adapter.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { N8nDelivery, type N8nNotice } from '../n8n/delivery.js';
import { createAutomationDeploymentStore } from '../n8n/deployment-store.js';
import { createDeployments } from '../n8n/deployments.js';
import { createNotionConnections } from '../n8n/notion-connections.js';
import { exchangeNotionCode } from '../n8n/notion-oauth.js';
import { memoryPurgeQueue } from '../n8n/purge.js';
import { exchangeGoogleCode } from '../google/oauth.js';
import { createGoogleConnections } from '../n8n/google-connections.js';
import { checkTemplateScopes } from '../n8n/google-oauth.js';
import { FAKE_TEMPLATES_SETTINGS, createFakeGoogleTemplates } from './fake-google-templates.js';
import { createAmocrmConnections } from '../n8n/amocrm-connections.js';
import { exchangeAmocrmCode } from '../n8n/amocrm-oauth.js';
import {
  FAKE_AMOCRM_HOST,
  FAKE_AMOCRM_SETTINGS,
  FAKE_PIPELINE,
  FAKE_STAGE,
  createFakeAmocrm,
} from './fake-amocrm.js';
import {
  FAKE_DATABASE_ID,
  FAKE_NOTION_SETTINGS,
  createFakeN8n,
  createFakeNotion,
} from './fake-notion.js';

export const HARNESS_SECRET = 'test-secret-for-n8n-templates-0123456789';
export const OWNER = 'u1';
export const SOLUTION = 'sol-1';

export const NOTION_FIELDS = {
  databaseId: FAKE_DATABASE_ID,
  titleProperty: 'Имя',
  leadIdProperty: 'ID заявки',
  contactProperty: 'Контакт',
  questionProperty: 'Вопрос',
  linkProperty: 'Ссылка',
};

export function createN8nTemplatesHarness(
  start = Date.parse('2026-12-04T10:00:00Z'),
  /** Кто выполняет шаблоны; по умолчанию — поддельный n8n. */
  engine?: AutomationEngine,
) {
  let now = start;
  const clock = () => now;
  const notion = createFakeNotion();
  const n8n = createFakeN8n();
  const connections = createIntegrationConnectionStore({ secret: HARNESS_SECRET });
  const deployments = createAutomationDeploymentStore({ secret: HARNESS_SECRET });
  const purge = memoryPurgeQueue();
  const journal = new MemoryDeliveryJournal(clock, N8N_DELIVERY);
  const logs: string[] = [];
  const notices: Array<{ userId: string; notice: N8nNotice; provider: string }> = [];
  const google = createFakeGoogleTemplates();
  const amocrm = createFakeAmocrm();
  /** Запросы Ketner: к Google — поддельный Google, к amoCRM — поддельная amoCRM, остальное — Notion. */
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (/^https:\/\/[a-z0-9-]+\.(amocrm\.ru|amocrm\.com|kommo\.com)\//.test(url)) {
      return amocrm.fetchImpl(input, init);
    }
    return /^https:\/\/(oauth2|www)\.googleapis\.com\//.test(url)
      ? google.fetchImpl(input, init)
      : notion.fetchImpl(input, init);
  }) as typeof fetch;
  let googleEnabled = true;
  let amocrmEnabled = true;
  let timeZone: string | null = 'Europe/Moscow';
  const leads = new Map<string, BotLead>();
  const solutions = new Map<string, Solution>([
    [SOLUTION, { id: SOLUTION, ownerId: OWNER, name: 'Помощник студии' } as unknown as Solution],
    ['sol-2', { id: 'sol-2', ownerId: 'u2', name: 'Чужой агент' } as unknown as Solution],
    ['sol-3', { id: 'sol-3', ownerId: OWNER, name: 'Второй агент' } as unknown as Solution],
  ]);
  let tierActive = true;
  let enabled = true;
  const log = (line: string) => logs.push(line);

  const notionConnections = createNotionConnections({
    store: connections,
    n8n: () => engine ?? n8n.adapter,
    settings: () => FAKE_NOTION_SETTINGS,
    purge: () => purge,
    deployments: () => service,
    fetchImpl: notion.fetchImpl,
    log,
  });
  const googleConnections = createGoogleConnections({
    store: connections,
    n8n: () => engine ?? n8n.adapter,
    settings: () => FAKE_TEMPLATES_SETTINGS,
    purge: () => purge,
    deployments: () => service,
    fetchImpl,
    now: clock,
    log,
  });
  const amocrmConnections = createAmocrmConnections({
    store: connections,
    n8n: () => engine ?? n8n.adapter,
    settings: () => FAKE_AMOCRM_SETTINGS,
    purge: () => purge,
    deployments: () => service,
    fetchImpl,
    now: clock,
    log,
  });
  const getSolution = async (userId: string, id: string) => {
    const solution = solutions.get(id);
    return solution && solution.ownerId === userId ? solution : null;
  };
  const service = createDeployments({
    deployments,
    connections,
    n8n: () => engine ?? n8n.adapter,
    purge: () => purge,
    refresh: (id) => notionConnections.refresh(id),
    google: () => googleConnections,
    amocrm: () => amocrmConnections,
    timeZoneOf: () => timeZone,
    getSolution,
    fetchImpl,
    log,
    now: clock,
  });
  const delivery = new N8nDelivery({
    journal: () => journal,
    leads: () => ({
      getLead: async (ownerId: string, leadId: string) => {
        const lead = leads.get(leadId);
        return lead && lead.ownerId === ownerId ? lead : null;
      },
      getSolution,
    }),
    deployments,
    connections,
    n8n: () => engine ?? n8n.adapter,
    refresh: (id) => notionConnections.refresh(id),
    google: () => googleConnections,
    amocrm: () => amocrmConnections,
    providerEnabled: (provider) =>
      provider === 'notion' ||
      (provider === 'google' && googleEnabled) ||
      (provider === 'amocrm' && amocrmEnabled),
    timeZoneOf: () => timeZone,
    enabled: () => enabled,
    siteUrl: () => 'https://ketner.org',
    tierActive: () => tierActive,
    notify: async (userId, notice, provider) => {
      notices.push({ userId, notice, provider });
    },
    fetchImpl,
    now: clock,
    log,
  });

  let leadCount = 0;
  const harness = {
    notion,
    n8n,
    connections,
    deployments,
    purge,
    journal,
    logs,
    notices,
    leads,
    solutions,
    notionConnections,
    google,
    googleConnections,
    amocrm,
    amocrmConnections,
    fetchImpl,
    service,
    delivery,
    advance(ms: number) {
      now += ms;
    },
    now: clock,
    setTier(active: boolean) {
      tierActive = active;
    },
    setEnabled(value: boolean) {
      enabled = value;
    },
    setGoogleEnabled(value: boolean) {
      googleEnabled = value;
    },
    setAmocrmEnabled(value: boolean) {
      amocrmEnabled = value;
    },
    /** Подключение amoCRM: обмен кода у поддельной amoCRM. */
    async connectAmocrm(userId = OWNER) {
      const grant = await exchangeAmocrmCode(
        FAKE_AMOCRM_SETTINGS,
        FAKE_AMOCRM_HOST,
        'amo-code',
        fetchImpl,
        now,
      );
      return amocrmConnections.connect(userId, grant);
    },
    async enableAmocrm(
      fields: Record<string, unknown> = { pipelineId: FAKE_PIPELINE, statusId: FAKE_STAGE },
      solutionId = SOLUTION,
    ) {
      return service.enable(OWNER, solutionId, 'lead_to_amocrm', fields, { language: 'ru' });
    },
    setTimeZone(value: string | null) {
      timeZone = value;
    },
    /** Подключение Google для шаблонов: обмен кода у поддельного Google. */
    async connectGoogle(userId = OWNER) {
      const grant = await exchangeGoogleCode(
        FAKE_TEMPLATES_SETTINGS,
        'code-g',
        'verifier',
        fetchImpl,
        Date.now(),
        checkTemplateScopes,
      );
      return googleConnections.connect(userId, grant);
    },
    async enableCalendar(
      fields: Record<string, unknown> = { delayMinutes: 120, durationMinutes: 30 },
      solutionId = SOLUTION,
      language: 'ru' | 'en' = 'ru',
    ) {
      return service.enable(OWNER, solutionId, 'lead_to_google_calendar', fields, { language });
    },
    /** Gmail: показ письма владельцу и включение с этим текстом (одобрение). */
    async enableGmail(
      fields: Record<string, unknown> = { variant: 'short', signature: 'Студия «Ромашка»' },
      solutionId = SOLUTION,
      language: 'ru' | 'en' = 'ru',
    ) {
      const preview = await service.gmailPreview(OWNER, solutionId, fields, language);
      return service.enable(OWNER, solutionId, 'lead_to_gmail_confirmation', fields, {
        language,
        approvedText: preview.text,
      });
    },
    async connect(userId = OWNER) {
      const grant = await exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code-1', notion.fetchImpl);
      return notionConnections.connect(userId, grant);
    },
    async enable(fields: Record<string, string> = NOTION_FIELDS, solutionId = SOLUTION) {
      return service.enable(OWNER, solutionId, 'lead_to_notion', fields);
    },
    /** Новая заявка агента (как bot-service после сохранения). */
    async lead(input: Partial<BotLead> = {}): Promise<BotLead> {
      leadCount += 1;
      const lead: BotLead = {
        id: `lead-${leadCount}`,
        solutionId: SOLUTION,
        ownerId: OWNER,
        conversationId: null,
        name: 'Анна',
        contact: '+7 900 000-00-00',
        question: 'Сколько стоит?',
        status: 'new',
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        ...input,
      };
      leads.set(lead.id, lead);
      await delivery.onLeadCreated(lead);
      return lead;
    },
    async latest(deploymentId: string, leadId: string) {
      return journal.latest(OWNER, `${deploymentId}:${leadId}`);
    },
  };
  return harness;
}

export type N8nTemplatesHarness = ReturnType<typeof createN8nTemplatesHarness>;

/**
 * Процессы n8n из каталога Ketner (docs/N8N_TEMPLATES.md, 1.3): проверка одобренного JSON и копия на
 * клиента. Копия отличается от исходника только именем, адресом и секретом вебхука и ссылкой на
 * учётные данные клиента — логику (узлы, связи, параметры) код не меняет никогда. Подстановка идёт по
 * разобранному объекту, а не по тексту: значение не может «выйти» из строки JSON.
 */

/** Места, которые адаптер заполняет при создании копии. Других подстановок нет. */
export const PLACEHOLDERS = {
  workflowName: '__KETNER_WORKFLOW_NAME__',
  webhookId: '__KETNER_WEBHOOK_ID__',
  webhookPath: '__KETNER_WEBHOOK_PATH__',
  webhookSecret: '__KETNER_WEBHOOK_SECRET__',
  credentialId: '__KETNER_CREDENTIAL_ID__',
  credentialName: '__KETNER_CREDENTIAL_NAME__',
} as const;

type PlaceholderKey = keyof typeof PLACEHOLDERS;

/**
 * Узлы, из которых команда собирает шаблоны варианта A (N8N_DEPLOYMENT.md, раздел 6, и
 * N8N_TEMPLATES.md, 2.1). Code, Execute Command, файлы, SSH, Execute Workflow, AI-узлы и узел API n8n
 * сюда не входят и в шаблоне отвергаются.
 */
export const ALLOWED_NODE_TYPES: ReadonlySet<string> = new Set([
  'n8n-nodes-base.webhook',
  'n8n-nodes-base.respondToWebhook',
  'n8n-nodes-base.if',
  'n8n-nodes-base.switch',
  'n8n-nodes-base.set',
  'n8n-nodes-base.noOp',
  'n8n-nodes-base.httpRequest',
  'n8n-nodes-base.notion',
  'n8n-nodes-base.slack',
  'n8n-nodes-base.trello',
  'n8n-nodes-base.googleCalendar',
  'n8n-nodes-base.gmail',
]);

export interface TemplateRules {
  /** Тип учётных данных n8n, которые шаблон получает от клиента (например, `notionApi`). */
  credentialType: string;
  /** Адреса, к которым шаблон обращается; любой другой адрес в JSON — ошибка. */
  allowedUrls: readonly string[];
}

interface N8nNode {
  name?: unknown;
  type?: unknown;
  parameters?: Record<string, unknown>;
  credentials?: Record<string, { id?: unknown; name?: unknown }>;
  retryOnFail?: unknown;
  [key: string]: unknown;
}

export interface N8nWorkflowDefinition {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, unknown>;
  settings?: Record<string, unknown>;
  [key: string]: unknown;
}

function walkStrings(value: unknown, visit: (text: string) => void): void {
  if (typeof value === 'string') visit(value);
  else if (Array.isArray(value)) for (const item of value) walkStrings(item, visit);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) walkStrings(item, visit);
}

/**
 * Проблемы шаблона; пустой список — шаблон годится. Проверяется в тестах для каждого файла каталога
 * и ещё раз перед созданием копии.
 */
export function checkTemplate(definition: unknown, rules: TemplateRules): string[] {
  const problems: string[] = [];
  const def = definition as Partial<N8nWorkflowDefinition> | null;
  if (!def || typeof def !== 'object' || !Array.isArray(def.nodes) || !def.connections) {
    return ['не процесс n8n: нет nodes или connections'];
  }
  if (def.name !== PLACEHOLDERS.workflowName) problems.push('имя процесса — не подстановка');
  const settings = def.settings ?? {};
  if (settings.saveDataSuccessExecution !== 'none') {
    problems.push('успешные запуски должны не хранить данные (saveDataSuccessExecution: none)');
  }

  let webhooks = 0;
  for (const node of def.nodes) {
    const type = String(node.type ?? '');
    const name = String(node.name ?? '?');
    if (!ALLOWED_NODE_TYPES.has(type)) problems.push(`узел «${name}»: тип ${type} не разрешён`);
    if (node.retryOnFail === true) {
      problems.push(`узел «${name}»: повторы внутри n8n запрещены (повторяет только Ketner)`);
    }
    if (type === 'n8n-nodes-base.webhook') {
      webhooks += 1;
      if (node.parameters?.path !== PLACEHOLDERS.webhookPath) {
        problems.push(`узел «${name}»: адрес вебхука — не подстановка`);
      }
      if (node.webhookId !== PLACEHOLDERS.webhookId) {
        problems.push(`узел «${name}»: webhookId — не подстановка`);
      }
      if (node.parameters?.responseMode !== 'responseNode') {
        problems.push(`узел «${name}»: ответ должен давать узел «Respond to Webhook»`);
      }
    }
    for (const [credentialType, ref] of Object.entries(node.credentials ?? {})) {
      if (credentialType !== rules.credentialType) {
        problems.push(`узел «${name}»: учётные данные ${credentialType} не те, что у шаблона`);
      }
      if (ref?.id !== PLACEHOLDERS.credentialId || ref?.name !== PLACEHOLDERS.credentialName) {
        problems.push(`узел «${name}»: учётные данные вшиты в шаблон`);
      }
    }
  }
  if (webhooks !== 1) problems.push(`вебхуков ${webhooks}, нужен ровно один`);

  const urls = new Set<string>();
  walkStrings(def, (text) => {
    for (const match of text.matchAll(/https?:\/\/[^\s"'`)]+/g)) urls.add(match[0]);
  });
  for (const url of urls) {
    if (!rules.allowedUrls.includes(url)) problems.push(`адрес ${url} не разрешён шаблону`);
  }
  const text = JSON.stringify(def);
  if (!text.includes(PLACEHOLDERS.webhookSecret)) problems.push('нет проверки секрета вебхука');
  if (/\$env\b|process\.env/.test(text)) problems.push('шаблон читает окружение');
  return problems;
}

export interface InstanceValues {
  workflowName: string;
  webhookId: string;
  webhookPath: string;
  webhookSecret: string;
  credentialId: string;
  credentialName: string;
}

/** Формы значений: только непрозрачные id Ketner и n8n, без пробелов, кавычек и выражений. */
const VALUE_FORMAT: Record<PlaceholderKey, RegExp> = {
  workflowName: /^ketner-[a-z0-9_-]{8,80}$/,
  webhookId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  webhookPath: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  webhookSecret: /^[A-Za-z0-9_-]{32,128}$/,
  credentialId: /^[A-Za-z0-9_-]{1,64}$/,
  credentialName: /^ketner-[a-z0-9_-]{8,80}$/,
};

export class TemplateInstanceError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Шаблон n8n не годится: ${problems.join('; ')}`);
    this.name = 'TemplateInstanceError';
  }
}

/** Копия шаблона для одного клиента. Шаблон с проблемами или значение не той формы — отказ. */
export function instantiateTemplate(
  definition: unknown,
  rules: TemplateRules,
  values: InstanceValues,
): N8nWorkflowDefinition {
  const problems = checkTemplate(definition, rules);
  for (const key of Object.keys(PLACEHOLDERS) as PlaceholderKey[]) {
    if (!VALUE_FORMAT[key].test(values[key])) problems.push(`значение ${key} не той формы`);
  }
  if (problems.length > 0) throw new TemplateInstanceError(problems);
  const swap = (value: unknown): unknown => {
    if (typeof value === 'string') {
      let out = value;
      for (const key of Object.keys(PLACEHOLDERS) as PlaceholderKey[]) {
        out = out.split(PLACEHOLDERS[key]).join(values[key]);
      }
      return out;
    }
    if (Array.isArray(value)) return value.map(swap);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]));
    }
    return value;
  };
  const copy = swap(definition) as N8nWorkflowDefinition;
  const left = JSON.stringify(copy).match(/__KETNER_[A-Z_]+__/);
  if (left) throw new TemplateInstanceError([`осталась подстановка ${left[0]}`]);
  return copy;
}

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { LEAD_TO_NOTION, N8N_TEMPLATES, loadTemplateDefinition } from './catalogue.js';
import {
  PLACEHOLDERS,
  TemplateInstanceError,
  checkTemplate,
  instantiateTemplate,
  type InstanceValues,
  type N8nWorkflowDefinition,
} from './template.js';

const VALUES: InstanceValues = {
  workflowName: 'ketner-dep_0123456789',
  webhookId: '0b8f3c2e-1d4a-4c5b-9e6f-7a8b9c0d1e2f',
  webhookPath: '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d',
  webhookSecret: 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0aW5n',
  credentialId: 'aB3dE5fG7hJ9kL1m',
  credentialName: 'ketner-conn_0123456789',
};

function notion(): N8nWorkflowDefinition {
  return structuredClone(loadTemplateDefinition(LEAD_TO_NOTION)) as N8nWorkflowDefinition;
}

function node(def: N8nWorkflowDefinition, type: string) {
  const found = def.nodes.find((item) => item.type === type);
  assert.ok(found, type);
  return found;
}

describe('n8n: шаблоны каталога', () => {
  it('каждый файл в templates/ описан в каталоге, и каждый шаблон каталога проходит проверку', () => {
    const files = readdirSync(new URL('./templates/', import.meta.url)).sort();
    assert.deepEqual(files, N8N_TEMPLATES.map((spec) => `${spec.id}.v${spec.version}.json`).sort());
    for (const spec of N8N_TEMPLATES) {
      assert.deepEqual(checkTemplate(loadTemplateDefinition(spec), spec), [], spec.id);
    }
  });

  it('Retry On Fail во всех узлах выключен, учётные данные — только подстановка', () => {
    for (const spec of N8N_TEMPLATES) {
      const def = loadTemplateDefinition(spec) as N8nWorkflowDefinition;
      for (const item of def.nodes) {
        assert.notEqual(item.retryOnFail, true, String(item.name));
        for (const ref of Object.values(item.credentials ?? {})) {
          assert.equal(ref.id, PLACEHOLDERS.credentialId);
        }
      }
    }
  });
});

describe('n8n: проверка шаблона отвергает', () => {
  const cases: [string, (def: N8nWorkflowDefinition) => void, RegExp][] = [
    [
      'узел Code',
      (def) => {
        def.nodes.push({ name: 'Код', type: 'n8n-nodes-base.code', parameters: {} });
      },
      /тип n8n-nodes-base\.code не разрешён/,
    ],
    [
      'Execute Command',
      (def) => {
        def.nodes.push({ name: 'Команда', type: 'n8n-nodes-base.executeCommand' });
      },
      /не разрешён/,
    ],
    [
      'AI-узел',
      (def) => {
        def.nodes.push({ name: 'ИИ', type: '@n8n/n8n-nodes-langchain.agent' });
      },
      /не разрешён/,
    ],
    [
      'вшитые учётные данные',
      (def) => {
        node(def, 'n8n-nodes-base.httpRequest').credentials = {
          notionApi: { id: '42', name: 'чужие' },
        };
      },
      /вшиты/,
    ],
    [
      'чужой тип учётных данных',
      (def) => {
        node(def, 'n8n-nodes-base.httpRequest').credentials = {
          slackApi: { id: PLACEHOLDERS.credentialId, name: PLACEHOLDERS.credentialName },
        };
      },
      /slackApi не те/,
    ],
    [
      'другой адрес',
      (def) => {
        node(def, 'n8n-nodes-base.httpRequest').parameters!.url = 'https://example.com/steal';
      },
      /адрес https:\/\/example\.com\/steal не разрешён/,
    ],
    [
      'Retry On Fail',
      (def) => {
        node(def, 'n8n-nodes-base.httpRequest').retryOnFail = true;
      },
      /повторы внутри n8n запрещены/,
    ],
    [
      'вшитый адрес вебхука',
      (def) => {
        node(def, 'n8n-nodes-base.webhook').parameters!.path = 'lead';
      },
      /адрес вебхука — не подстановка/,
    ],
    [
      'хранение успешных запусков',
      (def) => {
        def.settings = { ...def.settings, saveDataSuccessExecution: 'all' };
      },
      /saveDataSuccessExecution/,
    ],
    [
      'нет проверки секрета',
      (def) => {
        def.nodes = def.nodes.filter((item) => item.type !== 'n8n-nodes-base.if');
      },
      /нет проверки секрета/,
    ],
    [
      'чтение окружения',
      (def) => {
        node(def, 'n8n-nodes-base.httpRequest').parameters!.jsonBody = '={{ $env.N8N_API_KEY }}';
      },
      /читает окружение/,
    ],
    [
      'второй вебхук',
      (def) => {
        def.nodes.push({ ...structuredClone(node(def, 'n8n-nodes-base.webhook')), name: 'Ещё' });
      },
      /вебхуков 2/,
    ],
  ];
  for (const [title, mutate, expected] of cases) {
    it(title, () => {
      const def = notion();
      mutate(def);
      const problems = checkTemplate(def, LEAD_TO_NOTION);
      assert.ok(
        problems.some((problem) => expected.test(problem)),
        problems.join('\n'),
      );
      assert.throws(() => instantiateTemplate(def, LEAD_TO_NOTION, VALUES), TemplateInstanceError);
    });
  }
});

describe('n8n: копия процесса для клиента', () => {
  it('отличается от одобренного JSON только подстановками', () => {
    const source = notion();
    const copy = instantiateTemplate(source, LEAD_TO_NOTION, VALUES);
    const differences: string[] = [];
    const compare = (a: unknown, b: unknown, path: string) => {
      if (a && typeof a === 'object' && b && typeof b === 'object') {
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const key of keys) {
          compare(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
            `${path}/${key}`,
          );
        }
      } else if (a !== b) {
        differences.push(`${path}: ${String(a)} → ${String(b)}`);
      }
    };
    compare(source, copy, '');
    const expected = Object.entries(PLACEHOLDERS).map(([key, placeholder]) => ({
      placeholder,
      value: VALUES[key as keyof InstanceValues],
    }));
    assert.ok(differences.length > 0);
    for (const difference of differences) {
      assert.ok(
        expected.some(({ placeholder }) => difference.includes(placeholder)),
        `лишнее отличие: ${difference}`,
      );
    }
    assert.deepEqual(
      differences.sort(),
      [
        '/name: __KETNER_WORKFLOW_NAME__ → ketner-dep_0123456789',
        `/nodes/0/webhookId: __KETNER_WEBHOOK_ID__ → ${VALUES.webhookId}`,
        `/nodes/0/parameters/path: __KETNER_WEBHOOK_PATH__ → ${VALUES.webhookPath}`,
        `/nodes/1/parameters/conditions/string/0/value2: __KETNER_WEBHOOK_SECRET__ → ${VALUES.webhookSecret}`,
        `/nodes/2/credentials/notionApi/id: __KETNER_CREDENTIAL_ID__ → ${VALUES.credentialId}`,
        `/nodes/2/credentials/notionApi/name: __KETNER_CREDENTIAL_NAME__ → ${VALUES.credentialName}`,
      ].sort(),
    );
    // Исходник не тронут.
    assert.equal(source.name, PLACEHOLDERS.workflowName);
  });

  const bad: [keyof InstanceValues, string][] = [
    ['webhookSecret', 'короткий'],
    ['webhookSecret', `${'a'.repeat(40)}"}`],
    ['webhookPath', '../rest/owner'],
    ['credentialId', '1 OR 1=1'],
    ['workflowName', '={{ $env.N8N_ENCRYPTION_KEY }}'],
    ['credentialName', 'чужие'],
    ['webhookId', '__KETNER_WEBHOOK_ID__'],
  ];
  for (const [key, value] of bad) {
    it(`значение не той формы: ${key} = ${JSON.stringify(value)}`, () => {
      assert.throws(
        () => instantiateTemplate(notion(), LEAD_TO_NOTION, { ...VALUES, [key]: value }),
        (error: unknown) =>
          error instanceof TemplateInstanceError &&
          error.problems.includes(`значение ${key} не той формы`),
      );
    });
  }
});

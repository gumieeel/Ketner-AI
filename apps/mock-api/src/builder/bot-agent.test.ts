/**
 * Бот на пути платформы (этап D): ядро цикла + настоящий AIGateway (выбор модели, учёт, списание)
 * + журнал исполнений. Провайдер поддельный, без сети.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type {
  AgentProviderRequest,
  AgentProviderResult,
  AgentStreamEvent,
} from '../ai/agent/agent-types.js';
import { TOOL_ERROR_MESSAGES } from '../agent-core/types.js';
import { CircuitBreaker } from '../ai/circuit-breaker.js';
import { AIGateway } from '../ai/gateway.js';
import type { AIProvider, ProviderResponse } from '../ai/gateway-types.js';
import { ModelRegistry } from '../ai/model-registry.js';
import { ProviderManager } from '../ai/providers/provider-factory.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import {
  MemoryExecutionJournal,
  PostgresExecutionJournal,
  type ExecutionJournal,
} from '../platform/journal.js';
import { memoryCredits, setBalance } from '../services/credits-fixture.js';
import { UsageStore } from '../store/usage-store.js';
import { openTestSql } from '../testing/sql.js';
import { BotAgentRuntime, searchKnowledge, type BotAgentInput } from './bot-agent.js';
import { buildBotInstructions } from './bot-prompt.js';
import { BOT_REPLY_CAP_USD, BOT_REPLY_TOKENS } from './bot-service.js';
import { defaultConfig } from './service.js';

const OWNER = 'owner-d';
const aiConfig = {
  thinkingMs: [0, 0],
  chunkMs: [0, 0],
  failureRate: 0,
  random: () => 0.5,
} as const;

type Turn = (
  request: AgentProviderRequest,
  emit: (event: AgentStreamEvent) => void,
) => Partial<AgentProviderResult>;

function setup(
  turns: Turn[] | ((n: number) => Turn),
  journal: ExecutionJournal = new MemoryExecutionJournal(),
  limits: ConstructorParameters<typeof BotAgentRuntime>[0]['limits'] = {},
) {
  const journalErrors: string[] = [];
  const calls: AgentProviderRequest[] = [];
  const provider = {
    type: 'openrouter' as const,
    name: 'Fake',
    isAvailable: () => true,
    async generateText(): Promise<ProviderResponse> {
      throw new Error('not used');
    },
    async streamText(): Promise<ProviderResponse> {
      throw new Error('the platform path must not use streamText');
    },
    async streamAgent(
      request: AgentProviderRequest,
      hooks: { onEvent: (e: AgentStreamEvent) => void },
    ) {
      calls.push(request);
      const turn =
        typeof turns === 'function'
          ? turns(calls.length)
          : turns[Math.min(calls.length, turns.length) - 1]!;
      const partial = turn(request, hooks.onEvent);
      return {
        content: partial.content ?? '',
        toolCalls: partial.toolCalls ?? [],
        finishReason:
          partial.finishReason ?? ((partial.toolCalls?.length ?? 0) > 0 ? 'tool_calls' : 'stop'),
        usage: partial.usage ?? { inputTokens: 100, outputTokens: 20 },
        cost: partial.cost ?? 0.0002,
        model: request.model,
      } satisfies AgentProviderResult;
    },
  } as unknown as AIProvider;
  const providers = new ProviderManager();
  providers.setProvider('openrouter', provider);
  const usage = new UsageStore(join(mkdtempSync(join(tmpdir(), 'ketner-d-')), 'usage.json'));
  const credits = memoryCredits();
  setBalance(credits, OWNER, 'credits', 1_000);
  const gateway = new AIGateway({
    registry: new ModelRegistry(),
    providers,
    usageStore: usage,
    aiConfig,
    circuitBreaker: new CircuitBreaker({ failureThreshold: 3, cooldownMs: 30_000 }),
    useMockEngine: false,
    credits,
  });
  const runtime = new BotAgentRuntime({
    gateway,
    journal,
    limits,
    log: (message, details) => journalErrors.push(`${message} ${JSON.stringify(details)}`),
  });
  return { calls, usage, credits, runtime, journal, journalErrors };
}

const config = {
  ...defaultConfig('Керамика', 'ru'),
  knowledge: 'Доставка по Алматы — 1 500 ₸. Мастер-класс — 12 000 ₸.',
};
const bot = {
  slug: 'keramika',
  greeting: '',
  quickReplies: [],
  dailyCapCredits: 1000,
  corrections: [{ question: 'Работаете в воскресенье?', answer: 'Да, с 11 до 17.' }],
};

function input(overrides: Partial<BotAgentInput> = {}): BotAgentInput {
  return {
    caller: { userId: OWNER, plan: 'credits', isVip: false, anonymous: false, language: 'ru' },
    solutionId: 'sol-d',
    version: 1,
    config,
    bot,
    gatewayConversationId: 'bot:conv-d',
    triggerKind: 'public_page',
    triggerRef: 'conversation:conv-d',
    messages: [{ role: 'user', content: 'Сколько стоит доставка?' }],
    maxOutputTokens: BOT_REPLY_TOKENS,
    replyCapUsd: BOT_REPLY_CAP_USD,
    ...overrides,
  };
}

const toolCall = (name: string, args: string, id = 'call_1') => ({
  id,
  type: 'function' as const,
  function: { name, arguments: args },
});
const answer =
  (text: string, cost = 0.0003): Turn =>
  (_request, emit) => {
    emit({ kind: 'content', text });
    return { content: text, cost };
  };
const balance = (env: ReturnType<typeof setup>) =>
  env.credits.balance(OWNER, 'credits').remainingUsd;

test('этап D: бот ищет в знаниях и отвечает; учёт как у прежнего пути, журнал по шагам', async () => {
  const env = setup([
    () => ({ toolCalls: [toolCall('knowledge_search', '{"query":"доставка Алматы"}')] }),
    answer('Доставка по Алматы — 1 500 ₸.'),
  ]);
  const before = balance(env);
  const result = await env.runtime.answer(input());
  assert.deepEqual(
    { text: result.text, error: result.error, offerContact: result.offerContact },
    { text: 'Доставка по Алматы — 1 500 ₸.', error: null, offerContact: false },
  );
  // Провайдер: промпт бота (как у прежнего пути) + инструменты; результат поиска — во втором шаге.
  const system = env.calls[0]!.messages[0]!;
  assert.ok(
    system.role === 'system' &&
      system.content.includes('Доставка по Алматы — 1 500 ₸') &&
      system.content.includes('knowledge_search'),
  );
  assert.deepEqual(
    env.calls[0]!.tools?.map((t) => t.function.name),
    ['knowledge_search', 'offer_contact'],
  );
  const found = env.calls[1]!.messages.at(-1);
  assert.ok(found?.role === 'tool' && found.content.includes('1 500 ₸'));
  // Учёт: запись на шаг, поля — как у ответа бота сейчас; списано ровно за два шага.
  const records = env.usage.getByUser(OWNER).slice().reverse();
  assert.deepEqual(
    records.map((r) => [r.kind, r.runId, r.conversationId, r.estimatedCost, r.creditsUsd]),
    [
      ['assistant', 'sol-d', 'bot:conv-d', 0.0002, 0.0002],
      ['assistant', 'sol-d', 'bot:conv-d', 0.0003, 0.0003],
    ],
  );
  assert.equal(result.creditsUsd, 0.0005);
  assert.equal(Number((before - balance(env)).toFixed(6)), 0.0005);
  // Журнал Slice A: пишется пакетом после ответа.
  await env.runtime.drain();
  const journal = env.journal as MemoryExecutionJournal;
  const [execution] = [...journal.executions.values()];
  assert.equal(execution?.status, 'succeeded');
  assert.equal(execution?.stopReason, 'answer');
  assert.equal(execution?.creditsUsd, 0.0005);
  assert.deepEqual(
    [...journal.effects.values()].map((e) => [e.stepKey, e.action, e.authorizedBy, e.status]),
    [
      ['model-1', 'reply.draft', 'risk_low', 'committed'],
      ['tool-1-call_1', 'knowledge.search', 'risk_low', 'committed'],
      ['model-2', 'reply.draft', 'risk_low', 'committed'],
      ['reply', 'reply.send_in_session', 'legacy_bot_enablement:sol-d', 'committed'],
    ],
  );
  assert.equal(journal.deployments.length, 1);
  assert.ok(journal.specs.has('sol-d:1'));
  assert.deepEqual(
    journal.events.map((e) => [e.seq, e.type]),
    [
      [1, 'cost'],
      [2, 'authorization'],
      [3, 'cost'],
      [4, 'status'],
    ],
  );
  assert.deepEqual(env.journalErrors, []);
});

// ── Обязательные сценарии через настоящий шлюз ───────────────────────────────────────────────

test('этап D, обязательный: неизвестный вопрос → эскалация, форма контакта, одна оплата шага', async () => {
  const env = setup([
    (_r, emit) => {
      emit({ kind: 'content', text: 'Это уточнит сотрудник.' });
      return {
        content: 'Это уточнит сотрудник.',
        toolCalls: [toolCall('offer_contact', '{"reason":"unknown_answer"}')],
      };
    },
    answer('не должно вызываться'),
  ]);
  const result = await env.runtime.answer(
    input({ messages: [{ role: 'user', content: 'Возите в Астану?' }] }),
  );
  assert.equal(result.offerContact, true);
  assert.equal(result.noAnswer, true, 'ответа нет в данных — вопрос в «Вопросы без ответа»');
  assert.equal(result.text, 'Это уточнит сотрудник.');
  assert.equal(result.error, null);
  assert.equal(env.calls.length, 1, 'после эскалации модель не вызывается');
  await env.runtime.drain();
  const [execution] = [...(env.journal as MemoryExecutionJournal).executions.values()];
  assert.deepEqual([execution?.status, execution?.stopReason], ['succeeded', 'escalated']);
});

test('этап D, обязательный: сбой инструмента — модель получает ошибку и отвечает', async () => {
  const env = setup([
    () => ({ toolCalls: [toolCall('knowledge_search', '{}')] }),
    answer('Уточню у сотрудника.'),
  ]);
  const result = await env.runtime.answer(input());
  assert.equal(result.text, 'Уточню у сотрудника.');
  const failed = env.calls[1]!.messages.at(-1);
  assert.ok(failed?.role === 'tool' && failed.content === TOOL_ERROR_MESSAGES.invalid_arguments);
});

/** На шаге без инструментов (`toolChoice: 'none'`, последний ответ после лимита) модель отвечает текстом. */
const FINAL_TEXT = 'Доставка по Алматы — 1 500 ₸. Остальное уточнит сотрудник.';
const orFinal =
  (turn: Turn, cost?: number): Turn =>
  (request, emit) =>
    request.toolChoice === 'none'
      ? answer(FINAL_TEXT, cost ?? 0.0003)(request, emit)
      : turn(request, emit);

test('этап D, обязательный: сбои инструмента подряд — последний ответ без инструментов, форма контакта', async () => {
  const env = setup(() =>
    orFinal(() => ({ toolCalls: [toolCall('knowledge_search', 'not json')] })),
  );
  const result = await env.runtime.answer(input());
  // 3a: после двух сбоев подряд — шаг без инструментов; посетитель получает ответ и форму контакта.
  assert.deepEqual(
    { text: result.text, error: result.error, offerContact: result.offerContact },
    { text: FINAL_TEXT, error: null, offerContact: true },
  );
  assert.equal(env.calls.length, 3);
  assert.equal(env.calls[2]!.toolChoice, 'none');
  assert.ok(env.calls[2]!.tools && env.calls[2]!.tools.length > 0, 'описания инструментов те же');
  // 3d: модель видит безопасное сообщение; подробность разбора — только в журнале.
  const toolMessages = env.calls[2]!.messages.filter((m) => m.role === 'tool');
  assert.deepEqual(
    toolMessages.map((m) => m.role === 'tool' && m.content),
    [TOOL_ERROR_MESSAGES.invalid_json, TOOL_ERROR_MESSAGES.invalid_json],
  );
  await env.runtime.drain();
  const journal = env.journal as MemoryExecutionJournal;
  const [execution] = [...journal.executions.values()];
  assert.deepEqual(
    [execution?.status, execution?.stopReason, execution?.outputMeta.finalStep],
    ['succeeded', 'failures', true],
  );
  const errors = journal.events.filter((e) => e.type === 'error');
  assert.equal(errors.length, 2);
  assert.equal(errors[0]!.data.code, 'invalid_json');
  assert.match(String(errors[0]!.data.detail), /JSON/);
  assert.ok(!JSON.stringify(env.calls[2]!.messages).includes(String(errors[0]!.data.detail)));
});

test('этап D, обязательный: лимит шагов — последний шаг без инструментов, списание не больше потолка', async () => {
  const looping = (n: number): Turn =>
    orFinal(() => ({
      toolCalls: [toolCall('knowledge_search', `{"query":"цены ${n}"}`, `call_${n}`)],
      cost: 0.0004,
    }));
  // Лимит шагов AgentSpec бота (6); лимит вызовов инструментов поднят, чтобы сработал именно лимит шагов.
  const env = setup(looping, new MemoryExecutionJournal(), { maxToolCalls: 20 });
  const result = await env.runtime.answer(input());
  assert.equal(result.error, null);
  assert.equal(result.text, FINAL_TEXT);
  assert.equal(result.offerContact, true);
  assert.equal(env.calls.length, 6, 'AgentSpec бота: maxSteps = 6, последний шаг входит в лимит');
  assert.deepEqual(
    env.calls.map((c) => c.toolChoice ?? 'auto'),
    ['auto', 'auto', 'auto', 'auto', 'auto', 'none'],
  );
  assert.equal(env.usage.getByUser(OWNER).length, 6);
  assert.ok(result.creditsUsd <= BOT_REPLY_CAP_USD);
  await env.runtime.drain();
  const [execution] = [...(env.journal as MemoryExecutionJournal).executions.values()];
  assert.deepEqual([execution?.status, execution?.stopReason], ['succeeded', 'max_steps']);
  // С лимитами AgentSpec как есть раньше срабатывает лимит вызовов инструментов (4): 5 шагов + последний.
  const defaults = setup(looping);
  const stopped = await defaults.runtime.answer(input());
  assert.equal(stopped.text, FINAL_TEXT);
  assert.equal(defaults.calls.length, 6);
  await defaults.runtime.drain();
  const [capped] = [...(defaults.journal as MemoryExecutionJournal).executions.values()];
  assert.equal(capped?.stopReason, 'max_tool_calls');
});

test('этап D, обязательный: потолок кредитов на ответ по сумме шагов — 0,03 $, последний ответ на резерве', async () => {
  // Шаг дороже трети потолка (0,02 $): после первого шага остаток 0,01 $ меньше резерва — сразу
  // последний шаг без инструментов на весь остаток. Без резерва (прежнее поведение) владелец платил
  // те же 0,03 $, а посетитель получал ошибку.
  const env = setup((n) =>
    orFinal(
      () => ({
        toolCalls: [toolCall('knowledge_search', '{"query":"цены"}', `call_${n}`)],
        cost: 0.02,
      }),
      0.02,
    ),
  );
  const before = balance(env);
  const result = await env.runtime.answer(input());
  assert.equal(result.error, null);
  assert.equal(result.text, FINAL_TEXT);
  assert.equal(result.offerContact, true);
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[1]!.toolChoice, 'none');
  const records = env.usage.getByUser(OWNER).slice().reverse();
  assert.deepEqual(
    records.map((r) => [r.estimatedCost, r.creditsUsd]),
    [
      [0.02, 0.02],
      [0.02, 0.01],
    ],
  );
  assert.equal(result.creditsUsd, BOT_REPLY_CAP_USD);
  assert.equal(Number((before - balance(env)).toFixed(6)), BOT_REPLY_CAP_USD);
  await env.runtime.drain();
  const [execution] = [...(env.journal as MemoryExecutionJournal).executions.values()];
  assert.deepEqual([execution?.status, execution?.stopReason], ['succeeded', 'budget']);
});

test('этап D: повтор исполнения с тем же ключом — без вызова модели и без списания', async () => {
  const env = setup([answer('Здравствуйте!')]);
  const first = await env.runtime.answer(input({ idempotencyKey: 'bot_message:m1' }));
  const second = await env.runtime.answer(input({ idempotencyKey: 'bot_message:m1' }));
  assert.equal(first.text, 'Здравствуйте!');
  assert.equal(second.error?.code, 'duplicate_execution');
  assert.equal(env.calls.length, 1);
});

test('этап D: поиск в знаниях находит фразы и исправленные ответы', () => {
  assert.deepEqual(searchKnowledge(config, bot, 'Сколько стоит доставка?'), [
    'Доставка по Алматы — 1 500 ₸.',
  ]);
  assert.deepEqual(searchKnowledge(config, bot, 'воскресенье'), [
    'Работаете в воскресенье? — Да, с 11 до 17.',
  ]);
  assert.deepEqual(searchKnowledge(config, bot, '??'), []);
});

test('этап D: журнал на PostgreSQL — исполнение, события, эффекты, спецификация, включение', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
       VALUES ('sol-d', $1, 'customer_bot', 'active', 'Керамика', 2, 1, 'customer_bot')`,
      [OWNER],
    );
    await sql.runner.query(
      `INSERT INTO solution_versions (solution_id, number, config) VALUES ('sol-d', 1, '{}'), ('sol-d', 2, '{}')`,
    );
    const env = setup(
      [
        () => ({ toolCalls: [toolCall('knowledge_search', '{"query":"доставка"}')] }),
        answer('1 500 ₸.'),
      ],
      new PostgresExecutionJournal(sql.runner),
    );
    const result = await env.runtime.answer(input({ idempotencyKey: 'bot_message:pg1' }));
    assert.equal(result.text, '1 500 ₸.');
    await env.runtime.drain();
    assert.deepEqual(env.journalErrors, []);
    const [execution] = await sql.runner.query<{
      status: string;
      stop_reason: string;
      credits_usd: string;
      runtime: string;
    }>(`SELECT status, stop_reason, credits_usd, runtime FROM executions WHERE user_id = $1`, [
      OWNER,
    ]);
    assert.deepEqual(
      { ...execution, credits_usd: Number(execution?.credits_usd) },
      { status: 'succeeded', stop_reason: 'answer', credits_usd: 0.0005, runtime: 'agent_gateway' },
    );
    const effects = await sql.runner.query<{
      step_key: string;
      status: string;
      authorized_by: string;
    }>(
      `SELECT step_key, status, authorized_by FROM execution_effects ORDER BY reserved_at, step_key`,
    );
    assert.deepEqual(effects.map((e) => [e.step_key, e.status, e.authorized_by]).sort(), [
      ['model-1', 'committed', 'risk_low'],
      ['model-2', 'committed', 'risk_low'],
      ['reply', 'committed', 'legacy_bot_enablement:sol-d'],
      ['tool-1-call_1', 'committed', 'risk_low'],
    ]);
    // События: расход двух шагов, право на поиск, причина остановки; ни одна запись журнала не сорвалась.
    const events = await sql.runner.query<{ seq: number; type: string; action: string | null }>(
      `SELECT seq, type, action FROM execution_events ORDER BY seq`,
    );
    assert.deepEqual(
      events.map((e) => [e.seq, e.type, e.action]),
      [
        [1, 'cost', null],
        [2, 'authorization', 'knowledge.search'],
        [3, 'cost', null],
        [4, 'status', null],
      ],
    );
    assert.deepEqual(env.journalErrors, []);
    // Повтор с тем же ключом не создаёт исполнения и не вызывает модель.
    const again = await env.runtime.answer(input({ idempotencyKey: 'bot_message:pg1' }));
    assert.equal(again.error?.code, 'duplicate_execution');
    assert.equal(env.calls.length, 2);
    // Новая версия бота: прежнее включение закрывается, открывается новое.
    await env.runtime.answer(input({ version: 2, idempotencyKey: 'bot_message:pg2' }));
    await env.runtime.drain();
    const deployments = await sql.runner.query<{ agent_version: number; state: string }>(
      `SELECT agent_version, state FROM agent_deployments ORDER BY activated_at, agent_version`,
    );
    assert.deepEqual(
      deployments.map((d) => [d.agent_version, d.state]),
      [
        [1, 'ended'],
        [2, 'active'],
      ],
    );
    // JSON хранится объектами, а не строками (проверка снимка спецификации работает по полю).
    const [kinds] = await sql.runner.query<Record<string, string>>(
      `SELECT (SELECT jsonb_typeof(spec) FROM solution_version_specs LIMIT 1) AS spec,
              (SELECT spec ->> 'specVersion' FROM solution_version_specs LIMIT 1) AS spec_version,
              (SELECT jsonb_typeof(input_meta) FROM executions LIMIT 1) AS input_meta,
              (SELECT jsonb_typeof(output_meta) FROM executions WHERE status = 'succeeded' LIMIT 1) AS output_meta,
              (SELECT string_agg(DISTINCT jsonb_typeof(data), ',') FROM execution_events) AS event_data,
              (SELECT string_agg(DISTINCT jsonb_typeof(result_meta), ',') FROM execution_effects) AS result_meta`,
    );
    assert.deepEqual(kinds, {
      spec: 'object',
      spec_version: '1',
      input_meta: 'object',
      output_meta: 'object',
      event_data: 'object',
      result_meta: 'object',
    });
    const [{ specs }] = await sql.runner.query<{ specs: string }>(
      `SELECT count(*) AS specs FROM solution_version_specs`,
    );
    assert.equal(Number(specs), 2);
  } finally {
    await sql.close();
  }
});

// ── Ответ при эскалации: тема вопроса, а не одна фраза на все вопросы ─────────────────────────

const FALLBACK = 'Этот вопрос уточнит сотрудник. Оставьте, пожалуйста, контакт — вам ответят.';

test('эскалация: модель без текста — посетитель видит reply с темой вопроса; разные вопросы — разные ответы', async () => {
  // Поддельная модель ведёт себя как послушная настоящая: текста нет, тема — в аргументе reply.
  const topicOf = (question: string) => question.replace(/[?？!.]+$/, '');
  const env = setup(() => (request) => {
    const question = [...request.messages].reverse().find((m) => m.role === 'user')!;
    const reply = `${topicOf(String(question.content))} — уточнит менеджер, оставьте контакт, и вам ответят.`;
    return {
      content: '',
      toolCalls: [toolCall('offer_contact', JSON.stringify({ reason: 'unknown_answer', reply }))],
    };
  });
  const questions = [
    'Возите в Астану?',
    'Можно оплатить в рассрочку?',
    'Есть скидка для пенсионеров?',
    // Не из данных владельца: иначе offer_contact сначала вернёт найденное (contact-policy).
    'Принимаете карты Visa?',
  ];
  const replies: string[] = [];
  for (const [n, question] of questions.entries()) {
    const result = await env.runtime.answer(
      input({
        messages: [{ role: 'user', content: question }],
        idempotencyKey: `bot_message:e${n}`,
      }),
    );
    assert.equal(result.offerContact, true);
    assert.equal(result.error, null);
    assert.ok(result.text.startsWith(topicOf(question)), `ответ называет тему: ${result.text}`);
    replies.push(result.text);
  }
  assert.equal(new Set(replies).size, questions.length, 'четыре разных ответа');
  assert.ok(!replies.includes(FALLBACK), 'запасная фраза не используется');
  assert.equal(env.calls.length, questions.length, 'по одному шагу модели на вопрос');

  // Модель получает требование: reply обязателен в схеме инструмента и описан в инструкциях.
  const request = env.calls[0]!;
  const offer = request.tools?.find((tool) => tool.function.name === 'offer_contact');
  assert.deepEqual((offer?.function.parameters as { required?: string[] }).required, [
    'reason',
    'reply',
  ]);
  const system = request.messages[0]!;
  assert.ok(system.role === 'system' && system.content.includes('Всегда передавай reply'));
  assert.ok(system.content.includes('Не повторяй одну и ту же фразу'));

  // В журнал — только длина ответа, не текст.
  await env.runtime.drain();
  const effects = [...(env.journal as MemoryExecutionJournal).effects.values()];
  const toolEffect = effects.find((e) => e.action === 'lead.create')!;
  assert.equal(toolEffect.resultMeta.replyChars, replies[0]!.length);
  assert.ok(!JSON.stringify(effects).includes('Астану'));
});

test('эскалация: текст модели важнее reply; без текста и без reply — запасная фраза', async () => {
  const withText = setup([
    (_request, emit) => {
      emit({ kind: 'content', text: 'Про рассрочку расскажет менеджер.' });
      return {
        content: 'Про рассрочку расскажет менеджер.',
        toolCalls: [
          toolCall(
            'offer_contact',
            '{"reason":"unknown_answer","reply":"Рассрочку уточнит менеджер."}',
          ),
        ],
      };
    },
  ]);
  assert.equal(
    (
      await withText.runtime.answer(
        input({ messages: [{ role: 'user', content: 'Есть рассрочка?' }] }),
      )
    ).text,
    'Про рассрочку расскажет менеджер.',
  );

  const empty = setup([
    () => ({ content: '', toolCalls: [toolCall('offer_contact', '{"reason":"unknown_answer"}')] }),
  ]);
  const result = await empty.runtime.answer(
    input({ messages: [{ role: 'user', content: 'Есть рассрочка?' }] }),
  );
  assert.equal(
    result.text,
    FALLBACK,
    'запасная фраза — только когда ответа нет ни в тексте, ни в reply',
  );
  assert.equal(result.offerContact, true);
  assert.equal(empty.calls.length, 1, 'вызов без reply не отклоняется и не стоит лишнего шага');

  const blank = setup([
    () => ({
      content: '  ',
      toolCalls: [toolCall('offer_contact', '{"reason":"customer_asks_human","reply":"   "}')],
    }),
  ]);
  assert.equal((await blank.runtime.answer(input())).text, FALLBACK);
});

// ── Пробелы в тексте ответа на пути платформы ───────────────────────────────────────────────

test('пробелы: части текста склеиваются без потерь — ответ после инструмента, последний шаг, эскалация', async () => {
  const parts = ['Менеджер', ' ', 'свяжется', ' с', ' вами ', 'завтра.', '\n', 'Хорошего', ' дня!'];
  const expected = parts.join('');
  const streamed: Turn = (_request, emit) => {
    for (const part of parts) emit({ kind: 'content', text: part });
    return { content: expected };
  };
  const search = () => ({
    toolCalls: [toolCall('knowledge_search', '{"query":"доставка"}', `call_${Math.random()}`)],
  });

  // 1. Шаг с инструментом, затем ответ.
  const afterTool = setup([search, streamed]);
  assert.equal((await afterTool.runtime.answer(input())).text, expected);

  // 2. Последний шаг без инструментов после лимита шагов (toolChoice: 'none').
  const finalStep = setup(
    () => (request, emit) => (request.toolChoice === 'none' ? streamed(request, emit) : search()),
    new MemoryExecutionJournal(),
    { maxToolCalls: 20 },
  );
  const final = await finalStep.runtime.answer(input());
  assert.equal(final.text, expected);
  assert.equal(finalStep.calls.at(-1)!.toolChoice, 'none');

  // 3. Эскалация: текст модели в том же шаге, что и вызов offer_contact.
  const escalation = setup([
    (request, emit) => ({
      ...streamed(request, emit),
      toolCalls: [toolCall('offer_contact', '{"reason":"unknown_answer","reply":"не это"}')],
    }),
  ]);
  const escalated = await escalation.runtime.answer(
    input({ messages: [{ role: 'user', content: 'Есть рассрочка?' }] }),
  );
  assert.equal(escalated.text, expected);
  assert.equal(escalated.offerContact, true);
});

// ── Форма — только когда ответа нет в данных владельца (builder/contact-policy.ts) ────────────

test('форма: ответ есть в данных — offer_contact без поиска возвращает найденное, модель отвечает без формы', async () => {
  const env = setup([
    () => ({ content: '', toolCalls: [toolCall('offer_contact', '{"reason":"unknown_answer"}')] }),
    answer('Доставка по Алматы — 1 500 ₸.'),
  ]);
  const result = await env.runtime.answer(
    input({ messages: [{ role: 'user', content: 'Сколько стоит доставка?' }] }),
  );
  assert.equal(result.offerContact, false);
  assert.equal(result.text, 'Доставка по Алматы — 1 500 ₸.');
  const toolMessage = env.calls[1]!.messages.at(-1);
  assert.ok(toolMessage?.role === 'tool' && toolMessage.content.includes('1 500 ₸'));
});

test('форма: найденное не про то — повторный offer_contact показывает форму; просьба о человеке — сразу', async () => {
  const insists = setup([
    () => ({ content: '', toolCalls: [toolCall('offer_contact', '{"reason":"unknown_answer"}')] }),
    () => ({
      content: '',
      toolCalls: [
        toolCall(
          'offer_contact',
          '{"reason":"unknown_answer","reply":"Это уточнит менеджер."}',
          'call_2',
        ),
      ],
    }),
  ]);
  const second = await insists.runtime.answer(
    input({ messages: [{ role: 'user', content: 'Доставка в субботу будет?' }] }),
  );
  assert.equal(second.offerContact, true);
  assert.equal(insists.calls.length, 2);

  const human = setup([
    () => ({
      content: '',
      toolCalls: [
        toolCall('offer_contact', '{"reason":"customer_asks_human","reply":"Передам менеджеру."}'),
      ],
    }),
  ]);
  const asked = await human.runtime.answer(
    input({ messages: [{ role: 'user', content: 'Хочу заказать доставку, позовите менеджера' }] }),
  );
  assert.equal(asked.offerContact, true);
  assert.equal(asked.noAnswer, undefined, 'просьба о человеке — не «вопрос без ответа»');
  assert.equal(human.calls.length, 1, 'просьба о человеке — без проверки данных');
});

test('промпт: в reply offer_contact — сначала то, что есть в данных, потом фраза про сотрудника', async () => {
  const env = setup([answer('Ок.')]);
  await env.runtime.answer(input());
  const system = env.calls[0]!.messages[0]!;
  assert.ok(system.role === 'system' && system.content.includes('сначала то, что по вопросу есть'));
});

test('промпт: состояние разговора — форма уже была или заявка уже оставлена', async () => {
  const env = setup([answer('Ок.')]);
  await env.runtime.answer(
    input({ contactState: { formShown: true, leadLeft: false }, idempotencyKey: 'bot_message:s1' }),
  );
  const system = env.calls[0]!.messages[0]!;
  assert.ok(system.role === 'system' && system.content.includes('форма заявки уже показана'));

  const after = setup([answer('Ок.')]);
  await after.runtime.answer(
    input({ contactState: { formShown: true, leadLeft: true }, idempotencyKey: 'bot_message:s2' }),
  );
  const prompt = after.calls[0]!.messages[0]!;
  assert.ok(prompt.role === 'system' && prompt.content.includes('посетитель уже оставил заявку'));
});

test('агент-работник: инструменты записи в цикле, промпт дописан, перенос — по постоянному разрешению', async () => {
  const { WORKER_ACTIONS, workerApprovalPolicy } = await import('./worker/policy.js');
  const { defaultWorkerSettings } = await import('./worker/settings.js');
  const executed: string[] = [];
  const fakeTool = (name: string, action: string) => ({
    name,
    action,
    description: name,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    parse: () => ({ ok: true as const, value: null }),
    execute: async () => {
      executed.push(name);
      return { content: `${name} done`, meta: { result: 'ok' } };
    },
  });
  const settings = { ...defaultWorkerSettings(), enabled: true };
  const env = setup([
    () => ({
      toolCalls: [toolCall('book', '{}', 'call_1'), toolCall('reschedule', '{}', 'call_2')],
    }),
    answer('Готово: перенесла на пятницу.'),
  ]);
  const result = await env.runtime.answer(
    input({
      worker: {
        tools: [fakeTool('book', 'booking.create'), fakeTool('reschedule', 'booking.change')],
        instructions: '\nЗапись (ты — администратор записи): тестовая дописка',
        policy: workerApprovalPolicy(settings),
        actions: WORKER_ACTIONS,
      },
    }),
  );
  assert.equal(result.text, 'Готово: перенесла на пятницу.');
  assert.deepEqual(executed, ['book', 'reschedule']);
  assert.deepEqual(
    env.calls[0]!.tools?.map((t) => t.function.name),
    ['knowledge_search', 'offer_contact', 'book', 'reschedule'],
  );
  const system = env.calls[0]!.messages[0]!;
  assert.ok(system.role === 'system' && system.content.includes('тестовая дописка'));
  await env.runtime.drain();
  const journal = env.journal as MemoryExecutionJournal;
  assert.deepEqual(
    [...journal.effects.values()]
      .filter((e) => e.stepKey.startsWith('tool-'))
      .map((e) => [e.action, e.authorizedBy, e.status]),
    [
      ['booking.create', 'risk_low', 'committed'],
      ['booking.change', 'standing_permission:booking.change', 'committed'],
    ],
  );
});

test('агент-работник: без хода работника — инструментов записи нет', async () => {
  const env = setup([answer('Здравствуйте!')]);
  await env.runtime.answer(input({ worker: null }));
  assert.deepEqual(
    env.calls[0]!.tools?.map((t) => t.function.name),
    ['knowledge_search', 'offer_contact'],
  );
});

test('личный чат: ведём к записи, форм нет — и в промпте, и в инструменте; остальным каналам ничего', async () => {
  const contact = () => ({
    content: '',
    toolCalls: [toolCall('offer_contact', '{"reason":"customer_asks_human"}')],
  });
  const personal = setup([contact]);
  const reply = await personal.runtime.answer(input({ personal: true }));
  const system = personal.calls[0]!.messages[0]!;
  assert.ok(system.role === 'system');
  assert.match(system.content, /Веди разговор к записи или заказу/);
  assert.match(system.content, /Форма не показывается/);
  assert.doesNotMatch(system.content, /оставьте контакт, и вам ответят/);
  assert.equal(reply.offerContact, true, 'владелец узнаёт, что нужен человек');
  // Запасная фраза (модель не передала reply) тоже не просит контакт.
  assert.equal(reply.text, 'Этот вопрос уточнит сотрудник и ответит прямо здесь.');

  const page = setup([contact]);
  const other = await page.runtime.answer(input());
  const prompt = page.calls[0]!.messages[0]!;
  assert.ok(prompt.role === 'system');
  assert.doesNotMatch(prompt.content, /личная переписка|Веди разговор к записи/);
  assert.match(prompt.content, /оставьте контакт, и вам ответят/);
  assert.match(other.text, /Оставьте, пожалуйста, контакт/);
});

test('личный чат: правила по-английски и до настроек владельца — их данные правил не отменяют', () => {
  const en = buildBotInstructions({ ...config, language: 'en' }, bot, undefined, {
    personal: true,
  });
  assert.match(en, /Lead the conversation to a booking/);
  assert.ok(en.indexOf('Lead the conversation') < en.indexOf('\n<assistant_settings>\n'));
  assert.equal(
    buildBotInstructions(config, bot, undefined, { personal: false }),
    buildBotInstructions(config, bot),
  );
});

test('документы для клиентов: найденное — в промпте и в поиске; без документов промпт прежний', async () => {
  const plain = setup([answer('Ок.')]);
  await plain.runtime.answer(input());
  const before = plain.calls[0]!.messages[0]!.content as string;
  assert.doesNotMatch(before, /документах владельца/);

  const env = setup([
    () => ({ content: '', toolCalls: [toolCall('knowledge_search', '{"query":"гарантия"}')] }),
    answer('Гарантия — год.'),
  ]);
  const asked: string[] = [];
  const files = {
    names: ['Правила «<b>» .docx'],
    ready: ['[Правила] Самовывоз бесплатный.'],
    search: async (query: string) => {
      asked.push(query);
      return ['[Правила] Гарантия — 1 год.'];
    },
  };
  await env.runtime.answer(input({ files }));
  const system = env.calls[0]!.messages[0]!.content as string;
  assert.match(system, /Самовывоз бесплатный/);
  assert.match(system, /документах владельца: «Правила b \.docx»/);
  assert.deepEqual(asked, ['гарантия']);
  const tool = env.calls[1]!.messages.at(-1);
  assert.ok(tool?.role === 'tool' && tool.content.includes('Гарантия — 1 год'));
});

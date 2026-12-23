import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { defaultConfig } from './service.js';
import { MemoryBuilderStore, PostgresBuilderStore, type BuilderStore } from './store.js';
import type { BotMessage, BotReplyDraft, Solution, TestCase, TestRun } from './types.js';
import { isToolConfig } from './types.js';

const NOW = '2026-10-31T10:00:00.000Z';

function solution(id: string, ownerId: string): Solution {
  return {
    id,
    ownerId,
    type: 'assistant',
    template: 'personal_assistant',
    bot: null,
    status: 'draft',
    name: `Помощник ${id}`,
    currentVersion: 1,
    activeVersion: null,
    source: { analysisId: 'an-1', opportunityId: 'o-1', title: 'Возможность' },
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
  };
}

function testCase(id: string, solutionId: string, position: number): TestCase {
  return {
    id,
    solutionId,
    position,
    input: `Вопрос ${position}`,
    criteria: ['Вежливо'],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function contract(store: BuilderStore): Promise<void> {
  await store.createSolution(
    solution('s1', 'alice'),
    { solutionId: 's1', number: 1, config: defaultConfig('Помощник', 'ru'), createdAt: NOW },
    [testCase('c1', 's1', 0)],
  );
  await store.createSolution(
    solution('s2', 'bob'),
    { solutionId: 's2', number: 1, config: defaultConfig('Чужой', 'ru'), createdAt: NOW },
    [],
  );

  // Владелец видит своё, чужое — нет.
  assert.equal((await store.getSolution('alice', 's1'))?.source?.opportunityId, 'o-1');
  // Шаблон решения сохраняется и читается как есть.
  assert.equal((await store.getSolution('alice', 's1'))?.template, 'personal_assistant');
  assert.equal((await store.listSolutions('alice'))[0]?.template, 'personal_assistant');
  assert.equal(await store.getSolution('alice', 's2'), null);
  assert.deepEqual(
    (await store.listSolutions('alice')).map((item) => item.id),
    ['s1'],
  );

  // Версии: только своему помощнику, номер не повторяется.
  assert.equal(
    await store.addVersion('alice', {
      solutionId: 's1',
      number: 2,
      config: { ...defaultConfig('Помощник', 'ru'), instructions: 'Кратко' },
      createdAt: NOW,
    }),
    true,
  );
  assert.equal(
    await store.addVersion('alice', {
      solutionId: 's1',
      number: 2,
      config: defaultConfig('x', 'ru'),
      createdAt: NOW,
    }),
    false,
  );
  assert.equal(
    await store.addVersion('bob', {
      solutionId: 's1',
      number: 3,
      config: defaultConfig('x', 'ru'),
      createdAt: NOW,
    }),
    false,
  );
  const second = (await store.getVersion('alice', 's1', 2))?.config;
  assert.ok(second && !isToolConfig(second));
  assert.equal(second.instructions, 'Кратко');
  assert.equal(await store.getVersion('bob', 's1', 2), null);
  assert.deepEqual(
    (await store.listVersions('alice', 's1')).map((item) => item.number),
    [2, 1],
  );

  // Запись помощника — с версией.
  const current = (await store.getSolution('alice', 's1')) as Solution;
  const updated = await store.updateSolution(
    { ...current, currentVersion: 2, status: 'active', activeVersion: 2 },
    current.version,
  );
  assert.equal(updated?.activeVersion, 2);
  assert.equal(await store.updateSolution({ ...current, name: 'x' }, current.version), null);
  assert.equal(await store.updateSolution({ ...current, ownerId: 'bob' }, updated!.version), null);

  // Кейсы.
  assert.equal(await store.saveCase('alice', testCase('c2', 's1', 1)), true);
  assert.equal(await store.saveCase('bob', testCase('c3', 's1', 2)), false);
  assert.equal(
    await store.saveCase('alice', { ...testCase('c1', 's1', 0), input: 'Изменённый' }),
    true,
  );
  assert.deepEqual(
    (await store.listCases('alice', 's1')).map((item) => item.input),
    ['Изменённый', 'Вопрос 1'],
  );
  assert.equal(await store.deleteCase('bob', 's1', 'c2'), false);
  assert.equal(await store.deleteCase('alice', 's1', 'c2'), true);

  // Прогоны.
  const run: TestRun = {
    id: 'r1',
    solutionId: 's1',
    ownerId: 'alice',
    versionNumber: 2,
    casesHash: 'h',
    status: 'running',
    results: [],
    createdAt: NOW,
    finishedAt: null,
    version: 1,
  };
  assert.equal(await store.createRun(run), true);
  assert.equal(await store.createRun({ ...run, id: 'r2', ownerId: 'bob' }), false);
  const done = await store.updateRun({ ...run, status: 'done', finishedAt: NOW }, 1);
  assert.equal(done?.status, 'done');
  assert.equal(await store.updateRun({ ...run, status: 'done' }, 1), null);
  assert.equal((await store.latestRun('alice', 's1'))?.id, 'r1');
  assert.equal(await store.getRun('bob', 'r1'), null);

  // Чат.
  assert.equal(
    await store.createThread({
      id: 't1',
      solutionId: 's1',
      ownerId: 'alice',
      title: 'Чат',
      createdAt: NOW,
      updatedAt: NOW,
    }),
    true,
  );
  assert.equal(
    await store.createThread({
      id: 't2',
      solutionId: 's1',
      ownerId: 'bob',
      title: 'Чужой',
      createdAt: NOW,
      updatedAt: NOW,
    }),
    false,
  );
  for (let index = 0; index < 3; index += 1) {
    await store.addMessage({
      id: `m${index}`,
      threadId: 't1',
      ownerId: 'alice',
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `Сообщение ${index}`,
      model: index % 2 === 1 ? { id: 'ketner-pro', name: 'MiMo-V2.6 Pro' } : null,
      image: null,
      status: 'complete',
      createdAt: `2026-10-31T10:00:0${index}.000Z`,
    });
  }
  assert.equal(
    await store.addMessage({
      id: 'mx',
      threadId: 't1',
      ownerId: 'bob',
      role: 'user',
      content: 'Чужое',
      model: null,
      image: null,
      status: 'complete',
      createdAt: NOW,
    }),
    false,
  );
  const last = await store.listMessages('alice', 't1', 2);
  assert.deepEqual(
    last.map((item) => item.content),
    ['Сообщение 1', 'Сообщение 2'],
  );
  assert.equal(last[0].model?.name, 'MiMo-V2.6 Pro');
  assert.deepEqual(await store.listMessages('bob', 't1', 10), []);

  // Удаление — со всем содержимым; чужое не удаляется.
  assert.equal(await store.deleteSolution('bob', 's1'), false);
  assert.equal(await store.deleteSolution('alice', 's1'), true);
  assert.equal(await store.getThread('alice', 't1'), null);
  assert.equal(await store.getRun('alice', 'r1'), null);
  assert.deepEqual(await store.listCases('alice', 's1'), []);
}

function botSolution(id: string, ownerId: string, slug: string): Solution {
  return {
    ...solution(id, ownerId),
    type: 'customer_bot',
    template: 'customer_bot',
    name: `Бот ${id}`,
    bot: {
      slug,
      greeting: 'Здравствуйте!',
      quickReplies: ['Цены'],
      dailyCapCredits: 1000,
      corrections: [],
    },
  };
}

function botMessage(
  id: string,
  conversationId: string,
  role: BotMessage['role'],
  createdAt: string,
  creditsUsd = 0,
): BotMessage {
  return {
    id,
    conversationId,
    solutionId: 'b1',
    ownerId: 'alice',
    role,
    content: `${role} ${id}`,
    model: role === 'assistant' ? { id: 'auto', name: 'Auto' } : null,
    offerContact: role === 'assistant' && id.endsWith('x'),
    creditsUsd,
    status: 'complete',
    createdAt,
  };
}

async function botContract(store: BuilderStore): Promise<void> {
  await store.createSolution(
    botSolution('b1', 'alice', 'lisa-shop'),
    { solutionId: 'b1', number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
    [],
  );
  // Адрес: найден без владельца, занят; помощник без бота адрес не занимает.
  assert.equal((await store.getSolutionBySlug('lisa-shop'))?.id, 'b1');
  assert.equal((await store.getSolutionBySlug('lisa-shop'))?.bot?.quickReplies[0], 'Цены');
  assert.equal(await store.getSolutionBySlug('nobody'), null);
  assert.equal(await store.slugTaken('lisa-shop'), true);
  assert.equal(await store.slugTaken('other'), false);
  // Второй бот с тем же адресом не записывается.
  await assert.rejects(
    store.createSolution(
      botSolution('b2', 'bob', 'lisa-shop'),
      { solutionId: 'b2', number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
      [],
    ),
  );

  // Смена адреса и настроек — через обычное обновление с версией записи.
  const current = (await store.getSolution('alice', 'b1'))!;
  const renamed = await store.updateSolution(
    {
      ...current,
      bot: { ...current.bot!, slug: 'lisa', corrections: [{ question: 'q', answer: 'a' }] },
    },
    current.version,
  );
  assert.equal(renamed?.bot?.slug, 'lisa');
  assert.equal(await store.slugTaken('lisa-shop'), false);
  assert.deepEqual((await store.getSolution('alice', 'b1'))?.bot?.corrections, [
    { question: 'q', answer: 'a' },
  ]);

  // Опубликованные боты всех аккаунтов (сводка тарифов): черновик и пауза — не в списке.
  assert.deepEqual(await store.listPublishedBots(), []);
  const draft = (await store.getSolution('alice', 'b1'))!;
  const live = await store.updateSolution(
    { ...draft, status: 'active', activeVersion: 1 },
    draft.version,
  );
  assert.deepEqual(await store.listPublishedBots(), [
    { ownerId: 'alice', solutionId: 'b1', name: 'Бот b1', slug: 'lisa' },
  ]);
  const paused = await store.updateSolution({ ...live!, status: 'paused' }, live!.version);
  assert.deepEqual(await store.listPublishedBots(), []);
  await store.updateSolution({ ...paused!, status: 'active' }, paused!.version);

  // Диалоги и сообщения.
  await store.createConversation({
    id: 'c1',
    solutionId: 'b1',
    ownerId: 'alice',
    visitorId: 'v_visitor000001',
    messageCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await store.addBotMessage(botMessage('m1', 'c1', 'user', '2026-10-31T10:00:01.000Z'));
  await store.addBotMessage(
    botMessage('m2x', 'c1', 'assistant', '2026-10-31T10:00:02.000Z', 0.004),
  );
  await store.addBotMessage(botMessage('m3', 'c1', 'user', '2026-10-31T10:00:03.000Z'));
  await store.addBotMessage(botMessage('m4', 'c1', 'assistant', '2026-10-31T10:00:04.000Z', 0.002));
  assert.equal((await store.getConversation('b1', 'c1'))?.visitorId, 'v_visitor000001');
  assert.equal(await store.getConversation('other', 'c1'), null);
  const conversation = (await store.listConversations('alice', 'b1', 10))[0];
  assert.equal(conversation?.messageCount, 4);
  assert.equal(conversation?.updatedAt, '2026-10-31T10:00:04.000Z');
  assert.deepEqual(await store.listConversations('bob', 'b1', 10), []);
  // Форма заявки уже показывалась (m2x — ответ с offerContact), заявки ещё нет.
  assert.deepEqual(await store.contactState('b1', 'c1'), { formShown: true, leadLeft: false });
  assert.deepEqual(await store.contactState('b1', 'nope'), { formShown: false, leadLeft: false });
  const history = await store.botHistory('b1', 'c1', 2);
  assert.deepEqual(
    history.map((item) => item.id),
    ['m3', 'm4'],
  );
  const all = await store.listBotMessages('alice', 'b1', 'c1');
  assert.equal(all.length, 4);
  assert.equal(all[1]?.offerContact, true);
  assert.equal(all[1]?.model?.name, 'Auto');
  assert.deepEqual(await store.listBotMessages('bob', 'b1', 'c1'), []);
  const usage = await store.botUsageSince('b1', '2026-10-31T10:00:03.000Z');
  assert.equal(usage.replies, 1);
  assert.ok(Math.abs(usage.creditsUsd - 0.002) < 1e-9);
  const dayUsage = await store.botUsageSince('b1', '2026-10-31T00:00:00.000Z');
  assert.equal(dayUsage.replies, 2);
  assert.ok(Math.abs(dayUsage.creditsUsd - 0.006) < 1e-9);

  // Заявки: видит и меняет только владелец.
  await store.createLead({
    id: 'l1',
    solutionId: 'b1',
    ownerId: 'alice',
    conversationId: 'c1',
    name: 'Анна',
    contact: '+7 700 000 00 00',
    question: 'Есть ли доставка?',
    status: 'new',
    createdAt: NOW,
    updatedAt: NOW,
  });
  assert.equal(await store.countNewLeads('alice', 'b1'), 1);
  assert.deepEqual(await store.contactState('b1', 'c1'), { formShown: true, leadLeft: true });
  assert.equal((await store.listLeads('alice', 'b1', 10))[0]?.contact, '+7 700 000 00 00');
  assert.deepEqual(await store.listLeads('bob', 'b1', 10), []);
  assert.equal(await store.setLeadStatus('bob', 'b1', 'l1', 'done', NOW), null);
  assert.equal((await store.setLeadStatus('alice', 'b1', 'l1', 'done', NOW))?.status, 'done');
  assert.equal(await store.countNewLeads('alice', 'b1'), 0);

  // «Удалить разговор»: сообщения и заявки из него — вместе с ним; другие разговоры и заявки
  // без разговора остаются. Чужой владелец, чужой бот, неизвестный id — null, ничего не удалено.
  await store.createConversation({
    id: 'c2',
    solutionId: 'b1',
    ownerId: 'alice',
    visitorId: 'v_visitor000002',
    messageCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await store.addBotMessage(botMessage('m5', 'c2', 'user', '2026-10-31T10:00:05.000Z'));
  for (const [id, conversationId] of [
    ['l2', 'c2'],
    ['l3', null],
  ] as const) {
    await store.createLead({
      id,
      solutionId: 'b1',
      ownerId: 'alice',
      conversationId,
      name: 'Иван',
      contact: '@ivan',
      question: '',
      status: 'new',
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  assert.equal(await store.deleteConversation('bob', 'b1', 'c2'), null);
  assert.equal(await store.deleteConversation('alice', 'other', 'c2'), null);
  assert.equal(await store.deleteConversation('alice', 'b1', 'nope'), null);
  assert.ok(await store.getConversation('b1', 'c2'));
  assert.deepEqual(await store.deleteConversation('alice', 'b1', 'c2'), { leads: 1 });
  assert.equal(await store.getConversation('b1', 'c2'), null);
  assert.deepEqual(await store.listBotMessages('alice', 'b1', 'c2'), []);
  assert.deepEqual((await store.listLeads('alice', 'b1', 10)).map((item) => item.id).sort(), [
    'l1',
    'l3',
  ]);
  assert.deepEqual(
    (await store.listConversations('alice', 'b1', 10)).map((item) => item.id),
    ['c1'],
  );
  assert.equal((await store.listBotMessages('alice', 'b1', 'c1')).length, 4);
  assert.equal(await store.deleteConversation('alice', 'b1', 'c2'), null);

  // Удаление бота — с диалогами и заявками; адрес освобождается.
  assert.equal(await store.deleteSolution('alice', 'b1'), true);
  assert.equal(await store.getConversation('b1', 'c1'), null);
  assert.deepEqual(await store.listLeads('alice', 'b1', 10), []);
  assert.equal(await store.slugTaken('lisa'), false);
}

test('бот для клиентов в памяти: адрес, диалоги, расход, заявки', async () => {
  await botContract(new MemoryBuilderStore());
});

test('бот для клиентов в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await botContract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

test('хранилище Builder в памяти: владелец, версии, кейсы, прогоны, чат, удаление', async () => {
  await contract(new MemoryBuilderStore());
});

test('хранилище Builder в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await contract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

test('миграция 0007: существующие решения получают шаблон, тип проверяется базой', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    // Состояние базы до 0007 (как в production): решения обоих типов без шаблона.
    const before = MIGRATIONS.findIndex((migration) => migration.id === '0007_solution_templates');
    assert.ok(before > 0);
    await runMigrations(sql.db, MIGRATIONS.slice(0, before));
    for (const [id, type, slug] of [
      ['old-assistant', 'assistant', null],
      ['old-bot', 'customer_bot', 'old-bot'],
    ] as const) {
      await sql.runner.query(
        `INSERT INTO solutions (id, user_id, type, status, name, current_version, slug)
         VALUES ($1, 'alice', $2, 'draft', $1, 1, $3)`,
        [id, type, slug],
      );
    }

    const result = await runMigrations(sql.db, MIGRATIONS.slice(0, before + 1));
    assert.deepEqual(result.applied, ['0007_solution_templates']);

    const store = new PostgresBuilderStore(sql.runner);
    const assistant = await store.getSolution('alice', 'old-assistant');
    const bot = await store.getSolution('alice', 'old-bot');
    assert.equal(assistant?.type, 'assistant');
    assert.equal(assistant?.template, 'personal_assistant');
    assert.equal(bot?.type, 'customer_bot');
    assert.equal(bot?.template, 'customer_bot');

    // Новые виды разрешены, неизвестный тип и пустой шаблон — нет.
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, template, status, name, current_version)
       VALUES ('new-tool', 'alice', 'tool', 'future_tool', 'draft', 'Инструмент', 1)`,
    );
    await assert.rejects(
      sql.runner.query(
        `INSERT INTO solutions (id, user_id, type, template, status, name, current_version)
         VALUES ('bad-type', 'alice', 'chatbot', 'personal_assistant', 'draft', 'x', 1)`,
      ),
    );
    await assert.rejects(
      sql.runner.query(
        `INSERT INTO solutions (id, user_id, type, status, name, current_version)
         VALUES ('no-template', 'alice', 'assistant', 'draft', 'x', 1)`,
      ),
    );
    // Решение с шаблоном, которого нет в этой версии кода, читается как есть.
    assert.equal((await store.getSolution('alice', 'new-tool'))?.template, 'future_tool');
  } finally {
    await sql.close();
  }
});

/** INSERT кода до 0007 (main): без колонки template — так вставляет приложение после отката. */
const LEGACY_INSERT = `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version,
  source, version, created_at, updated_at, bot, slug)
  VALUES ($1, 'alice', $2, 'draft', $1, 1, NULL, 'null'::jsonb, 1, now(), now(), $3::text::jsonb, $4)`;

test('миграция 0011: код до 0007 вставляет помощника и бота без шаблона — шаблон из типа', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    const result = await runMigrations(sql.db, MIGRATIONS);
    assert.ok(result.applied.includes('0011_solution_template_legacy_insert'));
    const store = new PostgresBuilderStore(sql.runner);
    const templateOf = async (id: string) =>
      (
        await sql.runner.query<{ type: string; template: string }>(
          'SELECT type, template FROM solutions WHERE id = $1',
          [id],
        )
      )[0];

    // Код до 0007: помощник и бот без template.
    await sql.runner.query(LEGACY_INSERT, ['legacy-assistant', 'assistant', 'null', null]);
    await sql.runner.query(LEGACY_INSERT, [
      'legacy-bot',
      'customer_bot',
      JSON.stringify({ slug: 'legacy-bot' }),
      'legacy-bot',
    ]);
    assert.deepEqual(await templateOf('legacy-assistant'), {
      type: 'assistant',
      template: 'personal_assistant',
    });
    assert.deepEqual(await templateOf('legacy-bot'), {
      type: 'customer_bot',
      template: 'customer_bot',
    });
    // И нынешний код читает их как обычные решения.
    assert.equal(
      (await store.getSolution('alice', 'legacy-assistant'))?.template,
      'personal_assistant',
    );
    assert.equal((await store.getSolution('alice', 'legacy-bot'))?.template, 'customer_bot');

    // Явно указанный шаблон не трогается — даже непривычный для типа.
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, template, status, name, current_version)
       VALUES ('explicit', 'alice', 'assistant', 'future_assistant', 'draft', 'x', 1)`,
    );
    assert.equal((await templateOf('explicit'))?.template, 'future_assistant');

    // Инструмент, процесс без шаблона — отказ, а не «помощник»; неизвестный тип — отказ CHECK.
    for (const type of ['tool', 'workflow']) {
      await assert.rejects(
        sql.runner.query(LEGACY_INSERT, [`no-template-${type}`, type, 'null', null]),
        /null value|not-null|template/i,
        type,
      );
    }
    // Неизвестный тип без шаблона: триггер его не трогает — отказ (NOT NULL срабатывает раньше CHECK).
    await assert.rejects(
      sql.runner.query(LEGACY_INSERT, ['bad-type', 'chatbot', 'null', null]),
      /null value|not-null|check/i,
    );
    // Неизвестный тип даже с шаблоном — отказ CHECK.
    await assert.rejects(
      sql.runner.query(
        `INSERT INTO solutions (id, user_id, type, template, status, name, current_version)
         VALUES ('bad-type-2', 'alice', 'chatbot', 'personal_assistant', 'draft', 'x', 1)`,
      ),
      /solutions_type_check|check/i,
    );
    await assert.rejects(
      sql.runner.query(LEGACY_INSERT, ['null-type', null, 'null', null]),
      /null value|not-null|type/i,
    );
    // Обнулить шаблон у существующего решения нельзя (NOT NULL на месте, триггер — только INSERT).
    await assert.rejects(
      sql.runner.query(`UPDATE solutions SET template = NULL WHERE id = 'legacy-assistant'`),
    );
    const rows = await sql.runner.query<{ id: string }>('SELECT id FROM solutions ORDER BY id');
    assert.deepEqual(
      rows.map((row) => row.id),
      ['explicit', 'legacy-assistant', 'legacy-bot'],
    );

    // Новый учебный помощник через нынешний код — со своим явным шаблоном.
    await store.createSolution(
      {
        id: 'study',
        ownerId: 'alice',
        type: 'tool',
        template: 'study_assistant',
        bot: null,
        status: 'active',
        name: 'Учебный помощник',
        currentVersion: 1,
        activeVersion: 1,
        source: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1,
      },
      {
        solutionId: 'study',
        number: 1,
        config: { tool: 'study_assistant', language: 'ru', subject: '' },
        createdAt: new Date().toISOString(),
      },
      [],
    );
    assert.deepEqual(await templateOf('study'), { type: 'tool', template: 'study_assistant' });
  } finally {
    await sql.close();
  }
});

/** Еженедельная сводка (builder/weekly-leads.ts): заявки всех владельцев за период. */
async function weeklyContract(store: BuilderStore): Promise<void> {
  for (const [id, ownerId, slug] of [
    ['w1', 'alice', 'w-one'],
    ['w2', 'alice', 'w-two'],
    ['w3', 'bob', 'w-three'],
  ] as const) {
    await store.createSolution(
      botSolution(id, ownerId, slug),
      { solutionId: id, number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
      [],
    );
  }
  const lead = (id: string, solutionId: string, ownerId: string, createdAt: string) =>
    store.createLead({
      id,
      solutionId,
      ownerId,
      conversationId: null,
      name: `Клиент ${id}`,
      contact: `+7 700 ${id}`,
      question: '',
      status: 'new',
      createdAt,
      updatedAt: createdAt,
    });
  await lead('a1', 'w1', 'alice', '2026-11-30T00:00:00.000Z'); // ровно начало — входит
  await lead('a2', 'w1', 'alice', '2026-12-03T12:00:00.000Z');
  await lead('a3', 'w2', 'alice', '2026-12-05T12:00:00.000Z');
  await lead('b1', 'w3', 'bob', '2026-12-06T23:59:59.000Z');
  await lead('old', 'w1', 'alice', '2026-11-29T23:59:59.000Z'); // до недели
  await lead('next', 'w1', 'alice', '2026-12-07T00:00:00.000Z'); // конец — не входит

  const from = '2026-11-30T00:00:00.000Z';
  const to = '2026-12-07T00:00:00.000Z';
  const counts = (await store.leadCountsBetween(from, to)).sort((a, b) =>
    a.solutionId.localeCompare(b.solutionId),
  );
  assert.deepEqual(counts, [
    { ownerId: 'alice', solutionId: 'w1', solutionName: 'Бот w1', count: 2 },
    { ownerId: 'alice', solutionId: 'w2', solutionName: 'Бот w2', count: 1 },
    { ownerId: 'bob', solutionId: 'w3', solutionName: 'Бот w3', count: 1 },
  ]);
  assert.deepEqual(
    (await store.listLeadsBetween('w1', from, to, 10)).map((item) => item.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    (await store.listLeadsBetween('w1', from, to, 1)).map((item) => item.id),
    ['a1'],
  );
  assert.deepEqual(
    await store.leadCountsBetween('2026-01-01T00:00:00.000Z', '2026-01-08T00:00:00.000Z'),
    [],
  );
}

/**
 * «Вопросы без ответа» еженедельной сводки: ответы бота с `noAnswer` за период по решениям и вопрос
 * клиента перед каждым — последнее сообщение клиента в том же разговоре.
 */
async function unansweredContract(store: BuilderStore): Promise<void> {
  for (const [id, ownerId, slug] of [
    ['u1', 'alice', 'u-one'],
    ['u2', 'bob', 'u-two'],
  ] as const) {
    await store.createSolution(
      { ...botSolution(id, ownerId, slug) },
      { solutionId: id, number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
      [],
    );
  }
  const conversation = async (id: string, solutionId: string, ownerId: string) =>
    store.createConversation({
      id,
      solutionId,
      ownerId,
      visitorId: `v-${id}`,
      messageCount: 0,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    });
  await conversation('c1', 'u1', 'alice');
  await conversation('c2', 'u1', 'alice');
  await conversation('c3', 'u2', 'bob');
  const say = (
    id: string,
    conversationId: string,
    solutionId: string,
    ownerId: string,
    role: BotMessage['role'],
    content: string,
    createdAt: string,
    noAnswer = false,
  ) =>
    store.addBotMessage({
      id,
      conversationId,
      solutionId,
      ownerId,
      role,
      content,
      model: role === 'assistant' ? { id: 'auto', name: 'Auto' } : null,
      offerContact: noAnswer,
      ...(noAnswer ? { noAnswer: true } : {}),
      creditsUsd: 0,
      status: 'complete',
      createdAt,
    });
  // c1: два вопроса, без ответа — второй.
  await say('m1', 'c1', 'u1', 'alice', 'user', 'Сколько стоит?', '2026-12-01T10:00:00.000Z');
  await say('m2', 'c1', 'u1', 'alice', 'assistant', '1000 ₸', '2026-12-01T10:00:01.000Z');
  await say('m3', 'c1', 'u1', 'alice', 'user', 'Есть парковка?', '2026-12-01T10:01:00.000Z');
  await say(
    'm4',
    'c1',
    'u1',
    'alice',
    'assistant',
    'Уточнит сотрудник.',
    '2026-12-01T10:01:01.000Z',
    true,
  );
  // c2: без ответа, но до недели — не входит; потом ещё один в неделе.
  await say('m5', 'c2', 'u1', 'alice', 'user', 'Старый вопрос', '2026-11-29T23:00:00.000Z');
  await say('m6', 'c2', 'u1', 'alice', 'assistant', 'Не знаю.', '2026-11-29T23:59:59.000Z', true);
  await say(
    'm7',
    'c2',
    'u1',
    'alice',
    'user',
    'Работаете в праздники?',
    '2026-12-04T09:00:00.000Z',
  );
  await say(
    'm8',
    'c2',
    'u1',
    'alice',
    'assistant',
    'Уточнит сотрудник.',
    '2026-12-04T09:00:01.000Z',
    true,
  );
  // c3: у Боба; и ответ ровно в конце недели — уже следующая.
  await say('m9', 'c3', 'u2', 'bob', 'user', 'Где вы?', '2026-12-02T12:00:00.000Z');
  await say(
    'm10',
    'c3',
    'u2',
    'bob',
    'assistant',
    'Уточнит сотрудник.',
    '2026-12-02T12:00:01.000Z',
    true,
  );
  await say('m11', 'c3', 'u2', 'bob', 'user', 'А завтра?', '2026-12-06T23:59:59.000Z');
  await say(
    'm12',
    'c3',
    'u2',
    'bob',
    'assistant',
    'Уточнит сотрудник.',
    '2026-12-07T00:00:00.000Z',
    true,
  );

  // Признак читается обратно; у обычного ответа его нет.
  const history = await store.botHistory('u1', 'c1', 10);
  assert.equal(history.find((item) => item.id === 'm4')?.noAnswer, true);
  assert.equal(history.find((item) => item.id === 'm2')?.noAnswer, undefined);

  const from = '2026-11-30T00:00:00.000Z';
  const to = '2026-12-07T00:00:00.000Z';
  const counts = (await store.unansweredCountsBetween(from, to)).sort((a, b) =>
    a.solutionId.localeCompare(b.solutionId),
  );
  assert.deepEqual(counts, [
    { ownerId: 'alice', solutionId: 'u1', solutionName: 'Бот u1', count: 2 },
    { ownerId: 'bob', solutionId: 'u2', solutionName: 'Бот u2', count: 1 },
  ]);
  assert.deepEqual(await store.listUnansweredBetween('u1', from, to, 10), [
    { question: 'Работаете в праздники?', createdAt: '2026-12-04T09:00:01.000Z' },
    { question: 'Есть парковка?', createdAt: '2026-12-01T10:01:01.000Z' },
  ]);
  assert.deepEqual(await store.listUnansweredBetween('u1', from, to, 1), [
    { question: 'Работаете в праздники?', createdAt: '2026-12-04T09:00:01.000Z' },
  ]);
  assert.deepEqual(await store.listUnansweredBetween('u2', from, to, 10), [
    { question: 'Где вы?', createdAt: '2026-12-02T12:00:01.000Z' },
  ]);

  // Ответы агента для отчёта о пользе: ответы модели и отправленные черновики. Не считаются
  // ответ владельца, уведомление, ошибка и заготовка без модели.
  const other = (id: string, over: Partial<BotMessage>) =>
    store.addBotMessage({
      id,
      conversationId: 'c1',
      solutionId: 'u1',
      ownerId: 'alice',
      role: 'assistant',
      content: 'Текст',
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
      createdAt: '2026-12-02T10:00:00.000Z',
      ...over,
    });
  await other('a1', { reviewed: 'edited' });
  await other('a2', { author: 'owner', delivery: 'in_chat' });
  await other('a3', { author: 'notice', notice: 'takeover' });
  await other('a4', { model: { id: 'auto', name: 'Auto' }, status: 'error' });
  await other('a5', { content: 'Сейчас я не могу ответить сам.' });
  assert.deepEqual(
    (await store.answerCountsBetween(from, to)).sort((a, b) =>
      a.solutionId.localeCompare(b.solutionId),
    ),
    [
      // m2, m4, m8 и отправленный черновик a1; m6 — до недели.
      { ownerId: 'alice', solutionId: 'u1', solutionName: 'Бот u1', count: 4 },
      // m10; m12 — ровно в конце недели, уже следующая.
      { ownerId: 'bob', solutionId: 'u2', solutionName: 'Бот u2', count: 1 },
    ],
  );
  assert.deepEqual(await store.answerCountsBetween(to, '2026-12-08T00:00:00.000Z'), [
    { ownerId: 'bob', solutionId: 'u2', solutionName: 'Бот u2', count: 1 },
  ]);
}

/** 👍/👎 владельца в «Диалогах»: только ответ агента своего разговора; снять — `null`. */
async function ratingContract(store: BuilderStore): Promise<void> {
  await store.createSolution(
    botSolution('r1', 'alice', 'r-one'),
    { solutionId: 'r1', number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
    [],
  );
  await store.createConversation({
    id: 'rc1',
    solutionId: 'r1',
    ownerId: 'alice',
    visitorId: 'v-rc1',
    messageCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const base = { conversationId: 'rc1', solutionId: 'r1', ownerId: 'alice', creditsUsd: 0 };
  await store.addBotMessage({
    ...base,
    id: 'rq',
    role: 'user',
    content: 'Вопрос',
    model: null,
    offerContact: false,
    status: 'complete',
    createdAt: NOW,
  });
  await store.addBotMessage({
    ...base,
    id: 'ra',
    role: 'assistant',
    content: 'Ответ',
    model: { id: 'auto', name: 'Auto' },
    offerContact: true,
    noAnswer: true,
    status: 'complete',
    createdAt: NOW,
  });
  const rated = await store.rateBotMessage('alice', 'r1', 'rc1', 'ra', 'bad');
  assert.equal(rated?.rating, 'bad');
  // Остальное в data не теряется.
  assert.deepEqual([rated?.offerContact, rated?.noAnswer, rated?.model?.id], [true, true, 'auto']);
  const read = async () => (await store.botHistory('r1', 'rc1', 10)).find((m) => m.id === 'ra');
  assert.equal((await read())?.rating, 'bad');
  assert.equal((await store.rateBotMessage('alice', 'r1', 'rc1', 'ra', 'good'))?.rating, 'good');
  const cleared = await store.rateBotMessage('alice', 'r1', 'rc1', 'ra', null);
  assert.equal(cleared?.rating, undefined);
  assert.equal(cleared?.noAnswer, true);
  assert.equal((await read())?.rating, undefined);
  // Чужой владелец, чужое решение, чужой разговор, сообщение клиента — `null`.
  assert.equal(await store.rateBotMessage('bob', 'r1', 'rc1', 'ra', 'good'), null);
  assert.equal(await store.rateBotMessage('alice', 'other', 'rc1', 'ra', 'good'), null);
  assert.equal(await store.rateBotMessage('alice', 'r1', 'other', 'ra', 'good'), null);
  assert.equal(await store.rateBotMessage('alice', 'r1', 'rc1', 'rq', 'good'), null);
  assert.equal((await read())?.rating, undefined);
}

test('оценка ответа в памяти: 👍/👎 и снять', async () => {
  await ratingContract(new MemoryBuilderStore());
});

test('оценка ответа в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await ratingContract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

test('вопросы без ответа в памяти: число по решениям и вопрос клиента', async () => {
  await unansweredContract(new MemoryBuilderStore());
});

test('вопросы без ответа в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await unansweredContract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

test('сводка за неделю в памяти: число заявок по решениям и заявки за период', async () => {
  await weeklyContract(new MemoryBuilderStore());
});

test('сводка за неделю в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await weeklyContract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

// «Ответить самому» (docs/OWNER_TAKEOVER.md, разделы 2–3): переходы состояния разговора,
// сообщение с id один раз, доставка, 👍/👎 только ответу агента.
async function takeoverContract(store: BuilderStore): Promise<void> {
  await store.createSolution(
    botSolution('t1', 'alice', 't-one'),
    { solutionId: 't1', number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
    [],
  );
  await store.createConversation({
    id: 'tc1',
    solutionId: 't1',
    ownerId: 'alice',
    visitorId: 'v-tc1',
    messageCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
  const stale = (minutes: number) => at(minutes - 30);
  assert.equal((await store.getConversation('t1', 'tc1'))?.takeover ?? null, null);

  // Взять: новое подключение.
  const first = await store.takeOverConversation('alice', 't1', 'tc1', at(0), stale(0));
  assert.equal(first?.started, true);
  assert.deepEqual(first?.conversation.takeover, { by: 'alice', since: at(0), activeAt: at(0) });
  // Ещё раз в срок — только активность, начало то же.
  const again = await store.takeOverConversation('alice', 't1', 'tc1', at(10), stale(10));
  assert.equal(again?.started, false);
  assert.deepEqual(again?.conversation.takeover, { by: 'alice', since: at(0), activeAt: at(10) });
  assert.deepEqual((await store.getConversation('t1', 'tc1'))?.takeover, {
    by: 'alice',
    since: at(0),
    activeAt: at(10),
  });
  assert.equal(
    (await store.listConversations('alice', 't1', 10)).find((item) => item.id === 'tc1')?.takeover
      ?.since,
    at(0),
  );
  // Чужой владелец и чужое решение — `null`, состояние не меняется.
  assert.equal(await store.takeOverConversation('bob', 't1', 'tc1', at(11), stale(11)), null);
  assert.equal(await store.takeOverConversation('alice', 'other', 'tc1', at(11), stale(11)), null);

  // Возврат по сроку с устаревшей активностью не затирает свежую.
  assert.equal(await store.releaseConversation('t1', 'tc1', at(0)), false);
  assert.equal((await store.getConversation('t1', 'tc1'))?.takeover?.activeAt, at(10));
  // Срок истёк — снова взять: новое подключение с новым началом.
  const later = await store.takeOverConversation('alice', 't1', 'tc1', at(41), stale(41));
  assert.equal(later?.started, true);
  assert.deepEqual(later?.conversation.takeover, { by: 'alice', since: at(41), activeAt: at(41) });
  // Возврат с той же активностью и без условия.
  assert.equal(await store.releaseConversation('t1', 'tc1', at(41)), true);
  assert.equal((await store.getConversation('t1', 'tc1'))?.takeover, null);
  assert.equal(await store.releaseConversation('t1', 'tc1', null), false);
  await store.takeOverConversation('alice', 't1', 'tc1', at(50), stale(50));
  assert.equal(await store.releaseConversation('other', 'tc1', null), false);
  assert.equal(await store.releaseConversation('t1', 'tc1', null), true);

  // Ответ владельца: id один раз, автор и доставка сохраняются, счётчик — один раз.
  const owner: BotMessage = {
    id: 'own_1',
    conversationId: 'tc1',
    solutionId: 't1',
    ownerId: 'alice',
    role: 'assistant',
    content: 'Здравствуйте, это Алиса.',
    model: null,
    offerContact: false,
    creditsUsd: 0,
    status: 'complete',
    author: 'owner',
    createdAt: at(60),
  };
  assert.equal(await store.addBotMessageOnce(owner), true);
  assert.equal(await store.addBotMessageOnce({ ...owner, content: 'другое' }), false);
  await store.setBotMessageDelivery('t1', 'own_1', 'sent');
  await store.addBotMessage({
    ...owner,
    id: 'notice_1',
    content: 'Дальше вам отвечает человек.',
    author: 'notice',
    notice: 'takeover',
    createdAt: at(61),
  });
  const history = await store.botHistory('t1', 'tc1', 10);
  assert.deepEqual(
    history.map((item) => [item.id, item.content, item.author, item.notice, item.delivery]),
    [
      ['own_1', 'Здравствуйте, это Алиса.', 'owner', undefined, 'sent'],
      ['notice_1', 'Дальше вам отвечает человек.', 'notice', 'takeover', undefined],
    ],
  );
  assert.equal((await store.getConversation('t1', 'tc1'))?.messageCount, 2);
  // 👍/👎 — только ответу агента: ответ сотрудника и уведомление не оцениваются.
  assert.equal(await store.rateBotMessage('alice', 't1', 'tc1', 'own_1', 'bad'), null);
  assert.equal(await store.rateBotMessage('alice', 't1', 'tc1', 'notice_1', 'good'), null);
}

// Этап продажи и «не пишите» (builder/sales-stage.ts, 0027) — на разговоре из takeoverContract.
async function salesContract(store: BuilderStore): Promise<void> {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 10, minute)).toISOString();
  const get = async () => (await store.getConversation('t1', 'tc1'))!;
  assert.equal((await get()).salesStage ?? null, null);
  assert.equal((await get()).followupsOptOutAt ?? null, null);

  // Этап меняется, только если нынешний входит в `from`; тот же этап и чужой агент — без изменений.
  assert.equal(await store.setSalesStage('t1', 'tc1', 'qualify', ['closed'], at(0)), false);
  assert.equal(await store.setSalesStage('other', 'tc1', 'qualify', [null], at(0)), false);
  assert.equal(await store.setSalesStage('t1', 'tc1', 'qualify', [null], at(0)), true);
  assert.equal(await store.setSalesStage('t1', 'tc1', 'qualify', [null, 'qualify'], at(1)), false);
  assert.equal((await get()).salesStageAt, at(0));
  assert.equal(await store.setSalesStage('t1', 'tc1', 'price', [null, 'qualify'], at(2)), true);
  assert.equal(await store.setSalesStage('t1', 'tc1', 'closed', [null, 'qualify'], at(3)), false);
  assert.equal((await get()).salesStage, 'price');
  assert.equal((await get()).salesStageAt, at(2));

  // «Не пишите»: остаётся первая отметка; список разговоров видит то же.
  await store.optOutFollowups('other', 'tc1', at(4));
  assert.equal((await get()).followupsOptOutAt ?? null, null);
  await store.optOutFollowups('t1', 'tc1', at(5));
  await store.optOutFollowups('t1', 'tc1', at(6));
  assert.equal((await get()).followupsOptOutAt, at(5));
  const listed = (await store.listConversations('alice', 't1', 10)).find((c) => c.id === 'tc1');
  assert.equal(listed?.salesStage, 'price');
}

test('«Ответить самому» и этап продажи в памяти: взять, продлить, вернуть, ответ один раз', async () => {
  const store = new MemoryBuilderStore();
  await takeoverContract(store);
  await salesContract(store);
});

test('«Ответить самому» и этап продажи в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    const store = new PostgresBuilderStore(sql.runner);
    await takeoverContract(store);
    await salesContract(store);
  } finally {
    await sql.close();
  }
});

async function draftContract(store: BuilderStore): Promise<void> {
  await store.createSolution(
    botSolution('d1', 'alice', 'd-one'),
    { solutionId: 'd1', number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
    [],
  );
  const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
  for (const id of ['dc1', 'dc2']) {
    await store.createConversation({
      id,
      solutionId: 'd1',
      ownerId: 'alice',
      // dc2 — личный Telegram владельца: порог режима «Сам» считает только такие разговоры.
      visitorId: id === 'dc2' ? 'tgb:42' : `v-${id}`,
      messageCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  const draftId = (letter: string) => `dr${letter.repeat(24)}`;
  const draft = (letter: string, conversationId: string, minutes: number): BotReplyDraft => ({
    id: draftId(letter),
    ownerId: 'alice',
    solutionId: 'd1',
    conversationId,
    questionMessageId: `q-${letter}`,
    content: `Черновик ${letter}`,
    offerContact: false,
    status: 'pending',
    decideUntil: at(minutes + 15),
    decidedAt: null,
    sentMessageId: null,
    ownerChat: null,
    editPromptMessageId: null,
    createdAt: at(minutes),
    updatedAt: at(minutes),
  });
  const reply = (id: string, minutes: number, content = 'Ответ'): BotMessage => ({
    id,
    conversationId: 'dc1',
    solutionId: 'd1',
    ownerId: 'alice',
    role: 'assistant',
    content,
    model: null,
    offerContact: false,
    reviewed: 'sent',
    creditsUsd: 0,
    status: 'complete',
    createdAt: at(minutes),
  });

  assert.deepEqual(await store.createDraft(draft('a', 'dc1', 0)), { superseded: [] });
  assert.equal((await store.pendingDraft('d1', 'dc1'))?.id, draftId('a'));
  // Новый вопрос — прежний черновик заменён, ждёт только новый.
  const second = await store.createDraft(draft('b', 'dc1', 1));
  assert.deepEqual(
    second.superseded.map((item) => [item.id, item.status, item.decidedAt]),
    [[draftId('a'), 'superseded', at(1)]],
  );
  assert.equal((await store.pendingDraft('d1', 'dc1'))?.id, draftId('b'));
  assert.equal(await store.lastDraftAt('d1', 'dc1'), at(1));
  assert.equal(await store.lastDraftAt('d1', 'dc2'), null);

  // Кнопки владельца и «Исправить» в Telegram.
  await store.setDraftOwnerMessage(draftId('b'), 500, 77);
  assert.deepEqual((await store.getDraft('alice', draftId('b')))?.ownerChat, {
    chatId: 500,
    messageId: 77,
  });
  assert.equal(await store.setDraftEditPrompt('bob', draftId('b'), 78), false);
  assert.equal(await store.setDraftEditPrompt('alice', draftId('a'), 78), false, 'уже заменён');
  assert.equal(await store.setDraftEditPrompt('alice', draftId('b'), 78), true);
  assert.equal((await store.draftByEditPrompt('alice', 500, 78))?.id, draftId('b'));
  assert.equal(await store.draftByEditPrompt('bob', 500, 78), null);
  assert.equal(await store.draftByEditPrompt('alice', 501, 78), null);
  assert.equal(await store.getDraft('bob', draftId('b')), null);

  // Решение: чужой — не найден; заменённый — уже решён; после срока — срок вышел.
  assert.deepEqual(await store.decideDraft('bob', draftId('b'), 'sent', reply('m-x', 2)), {
    ok: false,
    reason: 'not_found',
    draft: null,
  });
  const stale = await store.decideDraft('alice', draftId('a'), 'sent', reply('m-x', 2));
  assert.equal(!stale.ok && stale.reason, 'decided');
  const late = await store.decideDraft('alice', draftId('b'), 'sent', reply('m-x', 16));
  assert.equal(!late.ok && late.reason, 'expired');
  assert.equal((await store.botHistory('d1', 'dc1', 10)).length, 0, 'ничего не записано');

  // В срок: черновик решён, ответ в разговоре одной командой; второе нажатие — уже решён.
  const sent = await store.decideDraft('alice', draftId('b'), 'edited', reply('m-1', 3, 'Свой'));
  assert.ok(sent.ok);
  assert.equal(sent.draft.status, 'edited');
  assert.equal(sent.draft.sentMessageId, 'm-1');
  assert.equal(sent.draft.decidedAt, at(3));
  const history = await store.botHistory('d1', 'dc1', 10);
  assert.deepEqual(
    history.map((item) => [item.id, item.content, item.reviewed]),
    [['m-1', 'Свой', 'sent']],
  );
  assert.equal((await store.getConversation('d1', 'dc1'))?.messageCount, 1);
  const again = await store.decideDraft('alice', draftId('b'), 'sent', reply('m-2', 4));
  assert.equal(!again.ok && again.reason, 'decided');
  assert.equal((await store.botHistory('d1', 'dc1', 10)).length, 1);
  assert.equal(await store.draftByEditPrompt('alice', 500, 78), null, 'решён — не ждёт');

  // Обход сроков: только истёкшие; отмена по разговору и по решению.
  await store.createDraft(draft('c', 'dc1', 5));
  await store.createDraft(draft('d', 'dc2', 20));
  assert.deepEqual(await store.closeDrafts({ due: true }, 'expired', at(19)), [], 'ещё не срок');
  assert.deepEqual(await store.closeDrafts({ due: true }, 'expired', at(20)), [
    { ...draft('c', 'dc1', 5), status: 'expired', decidedAt: at(20), updatedAt: at(20) },
  ]);
  assert.deepEqual(await store.closeDrafts({ due: true }, 'expired', at(20)), []);
  assert.deepEqual(
    (await store.listPendingDrafts('alice', 'd1')).map((item) => item.id),
    [draftId('d')],
  );
  assert.deepEqual(await store.listPendingDrafts('bob', 'd1'), []);
  assert.deepEqual(await store.closeDrafts({ conversationId: 'dc1' }, 'cancelled', at(21)), []);
  await store.createDraft(draft('e', 'dc1', 21));
  const cancelled = await store.closeDrafts({ solutionId: 'd1' }, 'cancelled', at(22));
  assert.deepEqual(cancelled.map((item) => item.id).sort(), [draftId('d'), draftId('e')]);
  assert.equal(await store.pendingDraft('d1', 'dc2'), null);
  // За период: 5 черновиков, без правок — ни одного (b исправлен).
  assert.deepEqual(await store.draftStats('d1', at(0)), { total: 5, sentAsIs: 0 });
  assert.deepEqual(await store.draftStats('d1', at(6)), { total: 2, sentAsIs: 0 });
  // Только личный Telegram (`tgb:`): в dc2 был один черновик (d).
  assert.deepEqual(await store.draftStats('d1', at(0), 'tgb:'), { total: 1, sentAsIs: 0 });
  assert.deepEqual(await store.draftStats('d1', at(0), 'v-'), { total: 4, sentAsIs: 0 });

  // Удаление разговора и решения удаляет черновики.
  await store.createDraft(draft('f', 'dc2', 23));
  await store.deleteConversation('alice', 'd1', 'dc1');
  assert.equal(await store.getDraft('alice', draftId('b')), null);
  assert.equal((await store.getDraft('alice', draftId('f')))?.status, 'pending');
  await store.deleteSolution('alice', 'd1');
  assert.equal(await store.getDraft('alice', draftId('f')), null);
}

test('«Черновик» в памяти: один ждущий, решение, сроки, отмена, удаление', async () => {
  await draftContract(new MemoryBuilderStore());
});

test('«Черновик» в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await draftContract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

/**
 * Воронка /admin (services/funnel-stats.ts): первые вехи по аккаунтам — первое решение, заготовка
 * или анализ, первая проверка, включение, первый разговор и заявка; канарейка и чужие аккаунты не
 * считаются.
 */
async function funnelContract(store: BuilderStore): Promise<void> {
  const at = (minute: number) => new Date(Date.parse(NOW) + minute * 60_000).toISOString();
  const add = (item: Solution) =>
    store.createSolution(
      item,
      { solutionId: item.id, number: 1, config: defaultConfig('Бот', 'ru'), createdAt: NOW },
      [],
    );
  // alice: агент из заготовки (минута 2), включён; второй агент позже — по анализу.
  const starter = botSolution('f1', 'alice', 'f-one');
  await add({
    ...starter,
    source: null,
    bot: { ...starter.bot!, starter: 'beauty' },
    status: 'active',
    activeVersion: 1,
    createdAt: at(2),
  });
  await add({ ...botSolution('f2', 'alice', 'f-two'), createdAt: at(30) });
  // bob: с нуля, не включался; carol: только канарейка; dave — не в списке.
  await add({ ...botSolution('f3', 'bob', 'f-three'), source: null, createdAt: at(5) });
  await add({ ...botSolution('canary', 'carol', 'canary'), activeVersion: 1, createdAt: at(1) });
  await add({ ...botSolution('f4', 'dave', 'f-four'), createdAt: at(1) });

  const run = (id: string, solutionId: string, ownerId: string, createdAt: string) =>
    store.createRun({
      id,
      solutionId,
      ownerId,
      versionNumber: 1,
      casesHash: 'h',
      status: 'done',
      results: [],
      createdAt,
      finishedAt: createdAt,
      version: 1,
    });
  await run('r1', 'f2', 'alice', at(31));
  await run('r2', 'f1', 'alice', at(6));
  await run('rc', 'canary', 'carol', at(2));
  const conversation = (id: string, solutionId: string, ownerId: string, createdAt: string) =>
    store.createConversation({
      id,
      solutionId,
      ownerId,
      visitorId: `v_${id}`,
      messageCount: 1,
      createdAt,
      updatedAt: createdAt,
    });
  await conversation('fc1', 'f1', 'alice', at(12));
  await conversation('fc2', 'f1', 'alice', at(9));
  await conversation('fcc', 'canary', 'carol', at(3));
  await store.createLead({
    id: 'fl1',
    solutionId: 'f1',
    ownerId: 'alice',
    conversationId: 'fc2',
    name: 'Клиент',
    contact: '+7 700 000',
    question: '',
    status: 'new',
    createdAt: at(10),
    updatedAt: at(10),
  });

  const facts = (await store.funnelFacts(['alice', 'bob', 'carol', 'nobody'], ['canary'])).sort(
    (a, b) => a.ownerId.localeCompare(b.ownerId),
  );
  assert.deepEqual(facts, [
    {
      ownerId: 'alice',
      firstSolutionAt: at(2),
      fromStarter: true,
      fromAnalysis: true,
      firstCheckAt: at(6),
      launched: true,
      firstConversationAt: at(9),
      firstLeadAt: at(10),
    },
    {
      ownerId: 'bob',
      firstSolutionAt: at(5),
      fromStarter: false,
      fromAnalysis: false,
      firstCheckAt: null,
      launched: false,
      firstConversationAt: null,
      firstLeadAt: null,
    },
  ]);
  assert.deepEqual(await store.funnelFacts([], []), []);
}

test('воронка /admin в памяти: первые вехи аккаунтов, без канарейки', async () => {
  await funnelContract(new MemoryBuilderStore());
});

test('воронка /admin в Postgres: та же логика', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  try {
    await runMigrations(sql.db, MIGRATIONS);
    await funnelContract(new PostgresBuilderStore(sql.runner));
  } finally {
    await sql.close();
  }
});

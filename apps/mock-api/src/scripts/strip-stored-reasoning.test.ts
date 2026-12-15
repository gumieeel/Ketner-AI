import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../builder/service.js';
import { PostgresBuilderStore } from '../builder/store.js';
import type { BotMessage, BotReplyDraft, Solution } from '../builder/types.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import {
  cleanedContent,
  formatPlan,
  parseConfirm,
  planTotal,
  runCleanup,
} from './strip-stored-reasoning.js';

const NOW = '2026-12-15T10:00:00.000Z';

test('новый текст: без рассуждений; одни рассуждения — «не получилось ответить» на языке бота', () => {
  assert.deepEqual(cleanedContent('<think>\nдумаю\n</think>\n\nБукет — 5 000 ₸.', 'ru'), {
    content: 'Букет — 5 000 ₸.',
    emptied: false,
  });
  assert.deepEqual(cleanedContent('<think>\nI should answer…', 'en'), {
    content: 'Could not answer. Try again or leave your contact and you will get a reply.',
    emptied: true,
  });
  assert.equal(cleanedContent('рассуждение</think>', null).emptied, true);
  assert.match(cleanedContent('', null).content, /^Не получилось ответить/);
  assert.equal(parseConfirm([]), null);
  assert.equal(parseConfirm(['--confirm', '3']), 3);
  assert.equal(typeof parseConfirm(['--confirm']), 'string');
  assert.equal(typeof parseConfirm(['--confirm', '-1']), 'string');
});

function bot(id: string, language: 'ru' | 'en'): [Solution, 'ru' | 'en'] {
  return [
    {
      id,
      ownerId: 'alice',
      type: 'customer_bot',
      template: 'customer_bot',
      bot: {
        slug: `bot-${id}`,
        greeting: 'Hi',
        quickReplies: [],
        dailyCapCredits: 1000,
        corrections: [],
      },
      status: 'active',
      name: `Бот ${id}`,
      currentVersion: 1,
      activeVersion: 1,
      source: null,
      createdAt: NOW,
      updatedAt: NOW,
      version: 1,
    },
    language,
  ];
}

const message = (
  id: string,
  solutionId: string,
  role: BotMessage['role'],
  content: string,
): BotMessage => ({
  id,
  conversationId: `c-${solutionId}`,
  solutionId,
  ownerId: 'alice',
  role,
  content,
  model: null,
  offerContact: false,
  creditsUsd: 0,
  status: 'complete',
  createdAt: NOW,
});

test('очистка в Postgres: проверка ничего не меняет; --confirm с другим числом — тоже; с верным — одна транзакция', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new PostgresBuilderStore(sql.runner);
  for (const [solution, language] of [bot('ru1', 'ru'), bot('en1', 'en')]) {
    await store.createSolution(
      solution,
      {
        solutionId: solution.id,
        number: 1,
        config: defaultConfig('Бот', language),
        createdAt: NOW,
      },
      [],
    );
    await store.createConversation({
      id: `c-${solution.id}`,
      solutionId: solution.id,
      ownerId: 'alice',
      visitorId: `v-${solution.id}`,
      messageCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  // Сообщение клиента с тегом не трогается: чистятся только ответы бота.
  await store.addBotMessage(message('m-user', 'ru1', 'user', 'а что такое <think>?'));
  await store.addBotMessage(message('m-clean', 'ru1', 'assistant', 'Обычный ответ.'));
  await store.addBotMessage(
    message('m-mixed', 'ru1', 'assistant', '<think>\nправила бота…\n</think>\n\nБукет — 5 000 ₸.'),
  );
  await store.addBotMessage(message('m-only', 'en1', 'assistant', '<think>\nThe user asks…'));
  // Тег, которого очистка не меняет (одинокий закрывающий в другом регистре), — строка не считается.
  await store.addBotMessage(message('m-upper', 'ru1', 'assistant', 'Пример тега: </THINK>.'));
  const draft: BotReplyDraft = {
    id: `dr${'a'.repeat(24)}`,
    ownerId: 'alice',
    solutionId: 'ru1',
    conversationId: 'c-ru1',
    questionMessageId: 'm-user',
    content: '<THINK>x</THINK>Черновик ответа',
    offerContact: false,
    status: 'pending',
    decideUntil: '2026-12-15T10:15:00.000Z',
    decidedAt: null,
    sentMessageId: null,
    ownerChat: null,
    editPromptMessageId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  await store.createDraft(draft);

  const read = async () =>
    sql.runner.query<{ id: string; content: string; status: string }>(
      `SELECT id, content, status FROM bot_messages ORDER BY id`,
    );
  const before = await read();
  const runner = { ...sql.runner, begin: sql.db.transaction };

  const dry = await runCleanup(runner, null);
  assert.equal(dry.applied, false);
  assert.equal(planTotal(dry.plan), 3);
  assert.deepEqual(dry.plan.solutions, ['en1', 'ru1']);
  const report = formatPlan(dry.plan);
  assert.match(
    report,
    /bot_messages, assistant\) с рассуждениями: 2; из них только рассуждения .*: 1/,
  );
  assert.match(report, /Черновики .* с рассуждениями: 1/);
  assert.doesNotMatch(report, /правила бота|Букет|The user/, 'текст строк не печатается');
  assert.deepEqual(await read(), before);

  const wrong = await runCleanup(runner, 2);
  assert.equal(wrong.applied, false);
  assert.match(wrong.applied ? '' : (wrong.reason ?? ''), /строк сейчас 3/);
  assert.deepEqual(await read(), before);

  const done = await runCleanup(runner, 3);
  assert.equal(done.applied, true);
  const after = new Map((await read()).map((row) => [row.id, row]));
  assert.equal(after.get('m-user')!.content, 'а что такое <think>?');
  assert.equal(after.get('m-clean')!.content, 'Обычный ответ.');
  assert.equal(after.get('m-upper')!.content, 'Пример тега: </THINK>.');
  assert.deepEqual(after.get('m-mixed'), {
    id: 'm-mixed',
    content: 'Букет — 5 000 ₸.',
    status: 'complete',
  });
  assert.deepEqual(after.get('m-only'), {
    id: 'm-only',
    content: 'Could not answer. Try again or leave your contact and you will get a reply.',
    status: 'error',
  });
  const [stored] = await sql.runner.query<{ content: string }>(
    `SELECT content FROM bot_reply_drafts`,
  );
  assert.equal(stored!.content, 'Черновик ответа');
  // Повтор безопасен: чистить больше нечего.
  assert.equal(planTotal((await runCleanup(runner, null)).plan), 0);
});

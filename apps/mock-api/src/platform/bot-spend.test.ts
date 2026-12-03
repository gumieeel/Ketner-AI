import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import {
  MemoryExecutionJournal,
  PostgresExecutionJournal,
  type ExecutionJournal,
} from './journal.js';

const OWNER = 'owner-spend';
const SOLUTION = 'sol-spend';
const OTHER = 'sol-spend-other';
const TRIGGERS = ['public_page', 'channel_event', 'manual'] as const;
const STATUSES = ['succeeded', 'failed'] as const;
const FUNDING = ['tier', 'balance', null] as const;
const COST_USD = 0.003;
const CREDITS_USD = 0.001;

interface Combo {
  id: string;
  solutionId: string;
  triggerKind: (typeof TRIGGERS)[number];
  status: (typeof STATUSES)[number];
  steps: number;
  funding: (typeof FUNDING)[number];
}

const combos: Combo[] = [SOLUTION, OTHER].flatMap((solutionId) =>
  TRIGGERS.flatMap((triggerKind) =>
    STATUSES.flatMap((status) =>
      [0, 1].flatMap((steps) =>
        FUNDING.map((funding) => ({
          id: `s_${solutionId}_${triggerKind}_${status}_${steps}_${funding ?? 'none'}`,
          solutionId,
          triggerKind,
          status,
          steps,
          funding,
        })),
      ),
    ),
  ),
);

/**
 * Правило, записанное независимо от кода: исполнения посетителей и каналов этого решения; на тарифе —
 * стоимость, иначе (и без отметки) — списанные кредиты; ответы — успешные с вызовом модели.
 */
const mine = combos.filter((c) => c.solutionId === SOLUTION && c.triggerKind !== 'manual');
const EXPECTED = {
  replies: mine.filter((c) => c.status === 'succeeded' && c.steps >= 1).length,
  spendUsd:
    Math.round(
      mine.reduce((sum, c) => sum + (c.funding === 'tier' ? COST_USD : CREDITS_USD), 0) * 1e6,
    ) / 1e6,
};

async function fill(journal: ExecutionJournal) {
  for (const c of combos) {
    await journal.start({
      id: c.id,
      userId: OWNER,
      solutionId: c.solutionId,
      solutionVersion: 1,
      deploymentId: null,
      triggerKind: c.triggerKind,
      triggerRef: `conversation:${c.id}`,
      inputMeta: {},
      traceId: c.id,
    });
    await journal.finish(c.id, OWNER, {
      status: c.status,
      stopReason: c.status === 'succeeded' ? 'answer' : 'error',
      costUsd: COST_USD,
      creditsUsd: CREDITS_USD,
      outputMeta: { steps: c.steps, ...(c.funding ? { funding: c.funding } : {}) },
      error: null,
    });
  }
}

const hourAgo = () => new Date(Date.now() - 60 * 60_000).toISOString();
const inHour = () => new Date(Date.now() + 60 * 60_000).toISOString();

test('расход за день: правило задано независимо (6 ответов, тариф — по стоимости)', () => {
  assert.equal(combos.length, 72);
  assert.deepEqual(EXPECTED, { replies: 6, spendUsd: 0.04 });
});

test('расход за день в журнале в памяти: проба владельца и чужое решение не входят', async () => {
  const journal = new MemoryExecutionJournal();
  await fill(journal);
  assert.deepEqual(await journal.botSpendSince(SOLUTION, hourAgo()), EXPECTED);
  assert.deepEqual(await journal.botSpendSince(SOLUTION, inHour()), { replies: 0, spendUsd: 0 });
  assert.deepEqual(await journal.botSpendSince('nobody', hourAgo()), { replies: 0, spendUsd: 0 });
});

test('расход за день в Postgres: тот же SQL-вариант правила даёт тот же итог', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const id of [SOLUTION, OTHER]) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Расход', 1, 1, 'customer_bot')`,
      [id, OWNER],
    );
  }
  const journal = new PostgresExecutionJournal(sql.runner);
  await fill(journal);
  assert.deepEqual(await journal.botSpendSince(SOLUTION, hourAgo()), EXPECTED);
  assert.deepEqual(await journal.botSpendSince(SOLUTION, inHour()), { replies: 0, spendUsd: 0 });
  assert.deepEqual(await journal.botSpendSince('nobody', hourAgo()), { replies: 0, spendUsd: 0 });
  // Исполнение, которое идёт сейчас, без расхода и не ответ.
  await journal.start({
    id: 's_running',
    userId: OWNER,
    solutionId: SOLUTION,
    solutionVersion: 1,
    deploymentId: null,
    triggerKind: 'public_page',
    triggerRef: 'conversation:running',
    inputMeta: {},
    traceId: 's_running',
  });
  assert.deepEqual(await journal.botSpendSince(SOLUTION, hourAgo()), EXPECTED);
});

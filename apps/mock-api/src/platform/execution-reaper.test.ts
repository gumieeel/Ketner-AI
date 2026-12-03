/**
 * Reaper зависших исполнений запускается для журнала в Postgres при любом флаге пути платформы
 * (`BOT_PLATFORM_RUNTIME`): исполнения пишут и прежний путь страницы бота, и канал Telegram.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { config } from '../config.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import { createBuilderRuntime } from '../routes/solutions.js';
import { ensureExecutionReaper, executionReaperFor } from './execution-reaper.js';
import { MemoryExecutionJournal, PostgresExecutionJournal } from './journal.js';

/** Журнал в Postgres без базы: запросы только записываются (reaper стоит до первого прохода). */
function postgresJournal() {
  const queries: string[] = [];
  const runner: SqlRunner = {
    query: async <T>(text: string) => {
      queries.push(text);
      return [] as T[];
    },
  };
  return { journal: new PostgresExecutionJournal(runner), queries };
}

test('reaper: только для журнала в Postgres и один на журнал', async (t) => {
  assert.equal(ensureExecutionReaper(new MemoryExecutionJournal(), { maxRunMs: 120_000 }), null);

  const { journal, queries } = postgresJournal();
  const reaper = ensureExecutionReaper(journal, { maxRunMs: 120_000 });
  assert.ok(reaper);
  t.after(() => reaper.stop());
  assert.equal(
    ensureExecutionReaper(journal, { maxRunMs: 120_000 }),
    reaper,
    'второй не запускается',
  );
  assert.equal(executionReaperFor(journal), reaper);
  assert.deepEqual(await reaper.runOnce(), []);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!, /status = 'running'/);

  // Остановленный забывается: следующий вызов запускает новый.
  reaper.stop();
  assert.equal(executionReaperFor(journal), undefined);
  const again = ensureExecutionReaper(journal, { maxRunMs: 120_000 });
  assert.ok(again && again !== reaper);
  again.stop();
});

test('reaper: запускается с выключенным путём платформы (BOT_PLATFORM_RUNTIME=off)', (t) => {
  const memory = getDiscoveryStores();
  assert.ok(memory, 'хранилища в памяти (тесты без DATABASE_URL)');

  const { journal } = postgresJournal();
  const runtime = createBuilderRuntime({
    ai: config.ai,
    enabled: true,
    botPlatform: { mode: 'off' },
    stores: () => ({ ...memory, journal }),
  });
  assert.equal(executionReaperFor(journal), undefined, 'до первого обращения к ботам — нет');
  assert.ok(runtime.bots());
  const reaper = executionReaperFor(journal);
  assert.ok(reaper, 'reaper запущен при выключенном флаге');
  t.after(() => reaper.stop());
  // Повторное обращение не запускает второй.
  runtime.bots();
  assert.equal(executionReaperFor(journal), reaper);

  // Журнал в памяти — без reaper'а.
  const inMemory = new MemoryExecutionJournal();
  const memoryRuntime = createBuilderRuntime({
    ai: config.ai,
    enabled: true,
    botPlatform: { mode: 'off' },
    stores: () => ({ ...memory, journal: inMemory }),
  });
  assert.ok(memoryRuntime.bots());
  assert.equal(executionReaperFor(inMemory), undefined);
});

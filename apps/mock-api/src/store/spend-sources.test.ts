import assert from 'node:assert/strict';
import test from 'node:test';
import type { UsageRecord } from '../ai/gateway-types.js';
import { SPEND_SOURCES, spendBySource, spendSourceOf } from './spend-sources.js';

const record = (fields: Partial<UsageRecord>): UsageRecord =>
  ({
    userId: 'u-1',
    conversationId: 'c-1',
    source: 'provider',
    estimatedCost: 0.01,
    actualCost: null,
    ...fields,
  }) as UsageRecord;

test('источник расхода — по записи учёта', () => {
  const of = (fields: Partial<UsageRecord>) => spendSourceOf(record(fields), 'canary-1');
  assert.equal(of({ userId: 'guest_demo_ab', conversationId: 'demo_beauty' }), 'demo');
  assert.equal(of({ userId: 'guest_ab' }), 'guest');
  // Анализ гостя — это анализ, а не гостевой чат.
  assert.equal(of({ userId: 'guest_ab', conversationId: 'discovery:1' }), 'analysis');
  assert.equal(of({ kind: 'assistant', runId: 's-1', conversationId: 'bot:1' }), 'agents');
  assert.equal(of({ kind: 'assistant', runId: 'canary-1', conversationId: 'bot:2' }), 'canary');
  assert.equal(of({ kind: 'discovery', conversationId: 'mail:7' }), 'mail');
  assert.equal(of({ conversationId: 'scenario-build:7' }), 'scenarios');
  assert.equal(of({ conversationId: 'command:7' }), 'scenarios');
  assert.equal(of({ kind: 'assistant_test', runId: 'r', conversationId: 'x' }), 'setup');
  assert.equal(of({}), 'chat');
  assert.equal(of({ kind: 'image' }), 'other');
});

test('суммы по источникам: все строки на месте, кэш и шаблоны не считаются', () => {
  const rows = spendBySource(
    [
      record({ actualCost: 0.02 }),
      record({}),
      record({ source: 'cache' }),
      record({ conversationId: 'mail:1', actualCost: 0 }),
    ],
    null,
  );
  assert.deepEqual(
    rows.map(({ source }) => source),
    SPEND_SOURCES,
  );
  assert.deepEqual(
    rows.filter(({ requests }) => requests > 0),
    [
      { source: 'mail', usd: 0, requests: 1 },
      { source: 'chat', usd: 0.03, requests: 2 },
    ],
  );
});

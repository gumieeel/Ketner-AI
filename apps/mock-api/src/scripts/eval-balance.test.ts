import assert from 'node:assert/strict';
import test from 'node:test';
import { EVAL_KEY_MIN_USD, evalBalanceWarning, warnLowEvalBalance } from './eval-balance.js';

const fakeKey = (limitRemaining: number | null): typeof fetch =>
  (async () =>
    new Response(JSON.stringify({ data: { limit_remaining: limitRemaining } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

test('остаток ключа проверок: меньше $1 — предупреждение, иначе тихо', async () => {
  assert.equal(EVAL_KEY_MIN_USD, 1);
  assert.equal(evalBalanceWarning(null), null);
  assert.equal(evalBalanceWarning(1), null);
  assert.match(evalBalanceWarning(0.4) ?? '', /осталось \$0\.40 \(меньше \$1\)/);

  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  assert.equal(
    await warnLowEvalBalance('https://or.test/api/v1', 'k', { fetchImpl: fakeKey(0.25), warn }),
    0.25,
  );
  assert.equal(warnings.length, 1);
  await warnLowEvalBalance('https://or.test/api/v1', 'k', { fetchImpl: fakeKey(7), warn });
  await warnLowEvalBalance('https://or.test/api/v1', undefined, { fetchImpl: fakeKey(0), warn });
  const failing = (async () => {
    throw new Error('сеть');
  }) as unknown as typeof fetch;
  assert.equal(
    await warnLowEvalBalance('https://or.test/api/v1', 'k', { fetchImpl: failing, warn }),
    null,
  );
  assert.equal(warnings.length, 1, 'без ключа, с запасом и при сбое сети — без предупреждения');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { botPlatformEnabled, parseBotPlatformRuntime } from '../config.js';

/**
 * `BOT_PLATFORM_RUNTIME` (docs/BOT_PLATFORM_ROLLOUT_RUNBOOK.md, раздел 5): путь платформы по
 * умолчанию для всех; `off` — аварийный возврат на прежний путь.
 */

test('не задана или all — путь платформы у всех ботов', () => {
  for (const raw of ['', '  ', 'all', 'ALL', ' All ']) {
    const flag = parseBotPlatformRuntime(raw);
    assert.deepEqual(flag, { mode: 'all' }, JSON.stringify(raw));
    assert.equal(botPlatformEnabled(flag, 'any-solution'), true);
  }
});

test('off — аварийный возврат: прежний путь у всех', () => {
  for (const raw of ['off', 'OFF', ' off ']) {
    const flag = parseBotPlatformRuntime(raw);
    assert.deepEqual(flag, { mode: 'off' });
    assert.equal(botPlatformEnabled(flag, 'any-solution'), false);
  }
});

test('список id — путь платформы только у них; одни запятые — прежний путь у всех', () => {
  const flag = parseBotPlatformRuntime(' sol-a, sol-b ,');
  assert.deepEqual(flag, { mode: 'list', solutionIds: ['sol-a', 'sol-b'] });
  assert.equal(botPlatformEnabled(flag, 'sol-b'), true);
  assert.equal(botPlatformEnabled(flag, 'sol-c'), false);
  assert.deepEqual(parseBotPlatformRuntime(',, ,'), { mode: 'off' });
});

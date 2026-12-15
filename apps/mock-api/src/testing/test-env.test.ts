import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../config.js';

// Запускается с test-env.ts (`npm test`): ключи из окружения до тестов не доходят.
test('тесты без ключей настоящих моделей и сервисов картинок', () => {
  assert.equal(config.openRouterApiKey, '');
  assert.equal(config.anthropicApiKey, '');
  assert.equal(config.openaiApiKey, '');
  assert.equal(config.googleApiKey, '');
  assert.equal(config.images.cloudflareApiToken, '');
  assert.equal(config.images.runwareApiKey, '');
});

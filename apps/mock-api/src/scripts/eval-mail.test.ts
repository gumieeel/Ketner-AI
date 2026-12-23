import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { MAIL_CATEGORIES } from '../mail/triage.js';
import { SpendGuard } from './eval-discovery.js';
import {
  dryMailGateway,
  loadMailEvalSet,
  mailHoldoutDigest,
  mailLockedDigest,
  mailReport,
  runMailCase,
} from './eval-mail.js';

/** Шаг 2c: набор и скрипт проверки разбора почты; модель — подделка. */

const set = loadMailEvalSet();
const find = (id: string) => set.cases.find((item) => item.id === id)!;

test('набор писем: обе части, почти все категории, оба языка; отложенная заперта', () => {
  const dev = set.cases.filter((item) => item.split === 'dev');
  assert.ok(dev.length >= 20, `dev: ${dev.length}`);
  assert.ok(set.cases.length - dev.length >= 6);
  const seen = new Set(dev.flatMap((item) => item.expect.category));
  assert.deepEqual(
    MAIL_CATEGORIES.filter((category) => !seen.has(category)),
    [],
  );
  assert.equal(mailHoldoutDigest(), mailLockedDigest());
});

test('прогон: строгие условия и судья; в отчёте отложенной части — только счёт; лимит расходов', async () => {
  const guard = new SpendGuard(1);
  const run = (id: string, gateway: Parameters<typeof runMailCase>[2]['gateway']) =>
    runMailCase(find(id), set.businesses[find(id).business]!, { gateway, guard });
  const headers = await run('newsletter-headers', {
    stream: async () => assert.fail('рассылка разбирается без модели'),
  });
  assert.equal(headers.verdict, 'pass');

  const answers = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      const triage = request.task?.systemPrompt.includes('You sort incoming email');
      await dryMailGateway.stream(
        triage
          ? {
              ...request,
              task: {
                ...request.task!,
                templateOutput: JSON.stringify({
                  category: 'invoice',
                  summary: 'Счёт за аренду',
                  tasks: [{ text: 'Оплатить', due: '2026-12-25' }],
                  amounts: [{ value: 85000, currency: 'RUB', what: 'аренда' }],
                  needs_reply: false,
                }),
              },
            }
          : request,
        callbacks,
        () => false,
      );
    },
  };
  const rent = await run('invoice-rent', answers);
  assert.deepEqual([rent.verdict, rent.failed, rent.draft], ['pass', [], null]);
  const wrong = await run('customer-thanks', answers);
  assert.equal(wrong.verdict, 'fail');
  assert.match(wrong.failed.join('\n'), /категория invoice, ждали customer/);

  const holdout = await run('hold-loan', dryMailGateway);
  const report = mailReport([rent, wrong, holdout], guard);
  assert.match(report, /holdout: прошло 0\/1/);
  assert.doesNotMatch(report, /hold-loan/);

  const stopped = await runMailCase(find('lead-prices'), set.businesses.beauty!, {
    gateway: { stream: async () => assert.fail('лимит исчерпан — вызова нет') },
    guard: new SpendGuard(0.0001),
  });
  assert.equal(stopped.verdict, 'error');
});

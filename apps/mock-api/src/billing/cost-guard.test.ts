/**
 * Сторож расходов на модели (docs/COST_GUARD.md): суммы UsageStore, пределы аккаунта и сервиса,
 * сообщения владельцу, уведомление раз в сутки, отказ шлюза до вызова модели. Без сети и моделей.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CircuitBreaker } from '../ai/circuit-breaker.js';
import { AIGateway } from '../ai/gateway.js';
import type {
  AIProvider,
  GatewayRequest,
  ProviderRequestOptions,
  ProviderResponse,
} from '../ai/gateway-types.js';
import { ModelRegistry } from '../ai/model-registry.js';
import { ProviderManager } from '../ai/providers/provider-factory.js';
import { memoryCredits } from '../services/credits-fixture.js';
import { UsageStore, usageCostUsd } from '../store/usage-store.js';
import {
  COST_CEILING_CODE,
  CostGuard,
  CostOwnerAlerts,
  costBlockMessage,
  costOwnerNotice,
  costTelegramText,
  type CostBlock,
  type CostLimits,
} from './cost-guard.js';

const NOW = Date.UTC(2026, 11, 14, 20, 48, 0);

function usageStore() {
  return new UsageStore(join(mkdtempSync(join(tmpdir(), 'ketner-cost-guard-')), 'u.json'));
}

function spend(
  store: UsageStore,
  userId: string,
  cost: { estimated?: number; actual?: number | null; source?: 'provider' | 'cache' },
) {
  return store.recordUsage({
    userId,
    conversationId: 'c1',
    modelId: 'ketner-pro',
    provider: 'openrouter',
    inputTokens: 10,
    outputTokens: 10,
    estimatedCost: cost.estimated ?? 0,
    actualCost: cost.actual ?? null,
    latencyMs: 1,
    status: 'success',
    ...(cost.source ? { source: cost.source } : {}),
  });
}

test('расход: фактическая цена, иначе оценка; кэш и шаблон — 0; сутки UTC', () => {
  const store = usageStore();
  spend(store, 'u1', { estimated: 0.5, actual: 0.2 });
  spend(store, 'u1', { estimated: 0.3 });
  spend(store, 'u1', { estimated: 9, source: 'cache' });
  spend(store, 'u2', { estimated: 1 });
  const now = Date.now();
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
  assert.equal(Number(store.spendSince('u1', dayStart).toFixed(6)), 0.5);
  assert.equal(store.spendSince('u1', now + 60_000), 0, 'записи до начала суток не входят');
  assert.equal(Number(store.serviceSpendSince(dayStart).toFixed(6)), 1.5);
  // Сумма сервиса считается один раз, дальше — добавляется на каждой записи.
  spend(store, 'u3', { actual: 0.25 });
  assert.equal(Number(store.serviceSpendSince(dayStart).toFixed(6)), 1.75);
  assert.equal(usageCostUsd({ ...spend(store, 'u4', { estimated: Number.NaN }) }), 0);
});

function guard(limits: CostLimits, now = NOW) {
  const events: string[] = [];
  const instance = new CostGuard(
    () => limits,
    () => now,
  );
  instance.configure({
    blocked: (block) => events.push(`blocked:${block.scope}:${block.userId}`),
    serviceWarning: (spent, limit) => events.push(`warn:${spent}/${limit}`),
  });
  return { instance, events };
}

const source = (account: Record<string, number>, service: number) => ({
  spendSince: (userId: string) => account[userId] ?? 0,
  serviceSpendSince: () => service,
});

test('предел аккаунта: до предела можно, на пределе — отказ; событие одно за сутки', () => {
  const { instance, events } = guard({ accountDailyUsd: 5, serviceDailyUsd: 0 });
  assert.equal(instance.check(source({ u1: 4.99 }, 0), 'u1'), null);
  const block = instance.check(source({ u1: 5 }, 0), 'u1');
  assert.deepEqual(block, {
    scope: 'account',
    userId: 'u1',
    spentUsd: 5,
    limitUsd: 5,
    resetsAt: '2026-12-15T00:00:00.000Z',
  });
  instance.check(source({ u1: 6 }, 0), 'u1');
  assert.deepEqual(events, ['blocked:account:u1'], 'повторы за сутки не сообщаются');
  // Гость проверяется только по пределу сервиса.
  assert.equal(instance.check(source({ g: 100 }, 0), 'g', { anonymous: true }), null);
});

test('предел сервиса: 80% — предупреждение раз в сутки; предел — отказ всем, в том числе гостю', () => {
  const { instance, events } = guard({ accountDailyUsd: 5, serviceDailyUsd: 30 });
  assert.equal(instance.check(source({}, 23.9), 'u1'), null);
  assert.equal(instance.check(source({}, 24), 'u1'), null);
  assert.equal(instance.check(source({}, 25), 'u2'), null);
  assert.deepEqual(events, ['warn:24/30']);
  const block = instance.check(source({}, 30), 'guest', { anonymous: true });
  assert.equal(block?.scope, 'service');
  assert.equal(block?.limitUsd, 30);
  instance.check(source({}, 31), 'u1');
  assert.deepEqual(events, ['warn:24/30', 'blocked:service:guest']);
});

test('0 выключает предел; новые сутки — снова можно и снова сообщается', () => {
  const off = guard({ accountDailyUsd: 0, serviceDailyUsd: 0 });
  assert.equal(off.instance.check(source({ u1: 1000 }, 1000), 'u1'), null);

  let now = NOW;
  const limits = { accountDailyUsd: 5, serviceDailyUsd: 0 };
  const events: string[] = [];
  const instance = new CostGuard(
    () => limits,
    () => now,
  );
  instance.configure({ blocked: (block) => events.push(block.resetsAt) });
  instance.check(source({ u1: 5 }, 0), 'u1');
  now += 4 * 60 * 60_000; // следующие сутки UTC
  instance.check(source({ u1: 5 }, 0), 'u1');
  assert.deepEqual(events, ['2026-12-15T00:00:00.000Z', '2026-12-16T00:00:00.000Z']);
});

const accountBlock: CostBlock = {
  scope: 'account',
  userId: 'u1',
  spentUsd: 5.0123,
  limitUsd: 5,
  resetsAt: '2026-12-15T00:00:00.000Z',
};

test('сообщение владельцу: суммы, когда откроется, что с агентами; сервис — без сумм аккаунта', () => {
  const ru = costBlockMessage(accountBlock, 'ru', NOW);
  assert.match(ru, /исчерпан \(\$5\.01 из \$5\.00\)/);
  assert.match(ru, /в 00:00 UTC \(через 3 ч 12 мин\)/);
  assert.match(ru, /агенты для клиентов принимают заявки/);
  const en = costBlockMessage(accountBlock, 'en', NOW);
  assert.match(en, /\(\$5\.01 of \$5\.00\)/);
  assert.match(en, /in 3 h 12 min/);
  const service = costBlockMessage({ ...accountBlock, scope: 'service', limitUsd: 30 }, 'ru', NOW);
  assert.match(service, /общий дневной предел расходов сервиса/);
  assert.doesNotMatch(service, /\$/);
});

test('уведомление владельцу: раз в сутки на канал; не ушло — отметка снята, следующий раз снова', async () => {
  const claims = new Set<string>();
  const sent: string[] = [];
  let failTelegram = true;
  const alerts = new CostOwnerAlerts({
    channels: [
      {
        name: 'email',
        available: () => true,
        send: async (userId, notice) => void sent.push(`email:${userId}:${notice.subject}`),
      },
      {
        name: 'telegram',
        available: () => true,
        send: async (userId) => {
          if (failTelegram) throw new Error('Telegram не принял');
          sent.push(`telegram:${userId}`);
        },
      },
    ],
    claim: async (key) => (claims.has(key) ? false : (claims.add(key), true)),
    release: async (key) => void claims.delete(key),
    links: () => ({ solutions: 'https://ketner.org/solutions', support: 'https://ketner.org/c' }),
  });
  await alerts.notify(accountBlock);
  await alerts.notify(accountBlock);
  assert.deepEqual(sent, ['email:u1:Ketner: дневной предел расходов на ИИ исчерпан']);
  failTelegram = false;
  await alerts.notify(accountBlock);
  assert.deepEqual(sent.slice(1), ['telegram:u1']);
  await alerts.notify({ ...accountBlock, scope: 'service' });
  assert.equal(sent.length, 2, 'предел сервиса владельцу не пишется');
});

test('текст для Telegram экранирован (HTML бота Ketner)', () => {
  const notice = costOwnerNotice(accountBlock, {
    solutions: 'https://ketner.org/solutions?a=1&b=<x>',
    support: 'https://ketner.org/contacts',
  });
  const html = costTelegramText(notice);
  assert.match(html, /^<b>Ketner: дневной предел/);
  assert.match(html, /a=1&amp;b=&lt;x&gt;/);
  assert.doesNotMatch(html.replace(/^<b>|<\/b>/g, ''), /<x>/);
});

function gatewayWith(costGuard: CostGuard | null, store: UsageStore) {
  const calls: ProviderRequestOptions[] = [];
  const provider = {
    type: 'openrouter' as const,
    name: 'Fake',
    isAvailable: () => true,
    async generateText(): Promise<ProviderResponse> {
      throw new Error('not used');
    },
    async streamText(options: ProviderRequestOptions, cb: { onDelta?: (d: string) => void }) {
      calls.push(options);
      cb.onDelta?.('Ответ.');
      return {
        content: 'Ответ.',
        usage: { inputTokens: 40, outputTokens: 12 },
        cost: 0.0001,
        model: options.model,
        finishReason: 'stop' as const,
      };
    },
  } as unknown as AIProvider;
  const providers = new ProviderManager();
  providers.setProvider('openrouter', provider);
  const gateway = new AIGateway({
    registry: new ModelRegistry(),
    providers,
    usageStore: store,
    aiConfig: { thinkingMs: [0, 0], chunkMs: [0, 0], failureRate: 0, random: () => 0.5 },
    circuitBreaker: new CircuitBreaker({ failureThreshold: 3, cooldownMs: 30_000 }),
    useMockEngine: false,
    credits: memoryCredits(),
    costGuard,
  });
  return { gateway, calls };
}

function ask(gateway: AIGateway, userId: string) {
  const request: GatewayRequest = {
    userId,
    userPlan: 'free',
    isVip: false,
    isAnonymous: false,
    conversationId: 'chat-1',
    modelId: 'auto',
    messages: [{ role: 'user', content: 'Привет' }],
    language: 'ru',
    stream: true,
  };
  return new Promise<{ ok: boolean; code?: string; message?: string }>((done) => {
    void gateway.stream(
      request,
      {
        onDelta: () => undefined,
        onDone: () => done({ ok: true }),
        onError: (error) => done({ ok: false, code: error.code, message: error.message }),
      },
      () => false,
    );
  });
}

test('шлюз: предел аккаунта достигнут — модель не вызывается, ошибка cost_ceiling с понятным текстом', async () => {
  const store = usageStore();
  const limits = { accountDailyUsd: 1, serviceDailyUsd: 0 };
  const { gateway, calls } = gatewayWith(new CostGuard(() => limits), store);
  assert.equal((await ask(gateway, 'u1')).ok, true);
  assert.equal(calls.length, 1);
  spend(store, 'u1', { actual: 1 });
  const refused = await ask(gateway, 'u1');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, COST_CEILING_CODE);
  assert.match(refused.message!, /Дневной предел расходов на ИИ для вашего аккаунта исчерпан/);
  assert.equal(calls.length, 1, 'модель не вызвана');
  assert.equal((await ask(gateway, 'u2')).ok, true, 'другой аккаунт отвечает');
  // Без сторожа (скрипты оценки) — без пределов.
  const free = gatewayWith(null, store);
  assert.equal((await ask(free.gateway, 'u1')).ok, true);
});

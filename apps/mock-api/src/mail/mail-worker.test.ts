import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { noTrainingRequired } from '../ai/no-training.js';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import type { CostBlock } from '../billing/cost-guard.js';
import { TierUsage, type TierDecision } from '../billing/tier-usage.js';
import type { BuilderStore } from '../builder/store.js';
import type { Solution, SolutionVersion } from '../builder/types.js';
import { DocStore } from '../store/doc-store.js';
import type { TierId } from '../services/tiers.js';
import { MemoryMailStore } from './mail-store.js';
import { MailWorker, businessOf } from './mail-worker.js';
import type { MailStyle } from './style.js';
import { TRIAGE_MODEL_ID } from './triage.js';

/** Разбор очереди писем (docs/PRODUCT_V2.md, 2.5); модель — подделка. */

const TRIAGE = JSON.stringify({
  category: 'lead',
  summary: 'Дарья спрашивает цену стрижки.',
  tasks: [],
  amounts: [],
  needs_reply: true,
});
const DRAFT = JSON.stringify({ draft: 'Дарья, здравствуйте! Уточним цену и напишем вам.' });
const MINUTE = 60_000;

const agent = (id: string, patch: Partial<Solution> = {}) =>
  ({
    id,
    ownerId: 'u-a',
    type: 'customer_bot',
    status: 'active',
    name: id,
    activeVersion: 2,
    ...patch,
  }) as Solution;

const solutionsOf = (list: Solution[]) =>
  ({
    getSolution: async (ownerId: string, id: string) =>
      list.find((item) => item.ownerId === ownerId && item.id === id) ?? null,
    listSolutions: async (ownerId: string) => list.filter((item) => item.ownerId === ownerId),
    getVersion: async (_owner: string, id: string, number: number) =>
      ({
        config: {
          name: `Салон ${id}`,
          purpose: 'Салон красоты',
          knowledge: `Стрижка — версия ${number}`,
          language: 'ru',
        },
      }) as unknown as SolutionVersion,
  }) as unknown as Pick<BuilderStore, 'getSolution' | 'listSolutions' | 'getVersion'>;

async function setup(tier: TierId | null = 'start') {
  const state = {
    now: Date.now(),
    enabled: true,
    block: null as CostBlock | null,
    style: null as MailStyle | null,
    /** Ответ модели: текст или код ошибки шлюза. */
    answer: (request: GatewayRequest): string | { error: string } =>
      request.modelId === TRIAGE_MODEL_ID ? TRIAGE : DRAFT,
  };
  const requests: GatewayRequest[] = [];
  const training: boolean[] = [];
  const store = new MemoryMailStore('mail-worker-test-secret-at-least-32-ch', () => state.now);
  const tiers = new AccountTiers(new DocStore<AccountTier>('account_tiers'));
  if (tier) await tiers.set('u-a', tier, 'admin', '', null);
  const tierUsage = new TierUsage({
    tiers,
    journal: () => null,
    mail: () => store,
    now: () => new Date(state.now),
  });
  const tierAlerts: TierDecision[] = [];
  const costAlerts: CostBlock[] = [];
  const triaged: string[] = [];
  const make = () =>
    new MailWorker({
      store: () => store,
      solutions: () => solutionsOf([agent('lavanda')]),
      gateway: {
        async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
          requests.push(request);
          training.push(!noTrainingRequired());
          const answer = state.answer(request);
          if (typeof answer !== 'string') {
            callbacks.onError({ code: answer.error, message: answer.error });
            return;
          }
          callbacks.onDelta(answer);
          callbacks.onDone({
            inputTokens: 1,
            outputTokens: 1,
            source: 'provider',
            finishReason: 'stop',
            canContinue: false,
            costUsd: 0.001,
            creditsUsd: 0,
          });
        },
      },
      owner: (userId) => ({ userId, plan: 'free', isVip: false, anonymous: false }),
      tierUsage,
      costCheck: () => state.block,
      styleOf: (userId) => (userId === 'u-a' ? state.style : null),
      enabled: () => state.enabled,
      tierAlert: async (_userId, decision) => void tierAlerts.push(decision),
      costAlert: async (block) => void costAlerts.push(block),
      onTriaged: async (message, { category }) =>
        void triaged.push(`${message.fromAddress}: ${category}`),
      now: () => state.now,
    });
  const account = await store.connect({
    userId: 'u-a',
    provider: 'yandex',
    address: 'owner@example.com',
    password: 'app-pass',
  });
  const add = (id: string, text = 'Сколько стоит стрижка?', replyTo: string | null = null) =>
    store.add(account.id, {
      letter: {
        fromAddress: replyTo ? 'no-reply@forms.example' : 'daria@example.com',
        fromName: 'Дарья',
        subject: 'Вопрос',
        text,
        headers: {},
        receivedAt: new Date(state.now).toISOString(),
      },
      messageId: id,
      replyTo,
      triage: null,
    });
  const waiting = async () => (await store.queued(100, 100)).length;
  const worker = make();
  return {
    state,
    store,
    tierUsage,
    requests,
    training,
    tierAlerts,
    costAlerts,
    triaged,
    worker,
    make,
    add,
    waiting,
  };
}

test('письмо разобрано: одно обращение, черновик по данным агента, без обучения на запросах', async () => {
  const s = await setup();
  await s.add('<1@x>');
  assert.equal(await s.tierUsage.used('u-a'), 0);
  await s.worker.sweep();
  assert.equal(s.requests.length, 2, 'разбор и черновик');
  assert.deepEqual(s.training, [false, false]);
  assert.match(String(s.requests[1]!.messages[0]!.content), /Стрижка — версия 2/);
  assert.equal(await s.waiting(), 0);
  assert.equal(await s.tierUsage.used('u-a'), 1, 'кеш увеличен сразу');
  s.state.now += 2 * MINUTE;
  assert.equal(await s.tierUsage.used('u-a'), 1, 'и столько же — по письмам');
  await s.worker.sweep();
  assert.equal(s.requests.length, 2, 'второй раз не разбирается');
  assert.deepEqual(s.triaged, ['daria@example.com: lead'], 'сценарии узнали один раз');
});

test('как пишет владелец — только в черновик, не в разбор', async () => {
  const s = await setup();
  s.state.style = { note: '', samples: ['Приветствую! Всё сделаем.'] };
  await s.add('<1@x>');
  await s.worker.sweep();
  const texts = s.requests.map((request) => String(request.messages[0]!.content));
  assert.deepEqual(
    texts.map((text) => text.includes('Приветствую!')),
    [false, true],
  );
});

test('ответ — на Reply-To: у заявки с no-reply есть черновик', async () => {
  const s = await setup();
  await s.add('<1@x>', 'Заявка с сайта', 'daria@example.com');
  await s.worker.sweep();
  assert.equal(s.requests.length, 2);
});

test('выключено — модель не вызывается; параллельный обход не мешает', async () => {
  const s = await setup();
  await s.add('<1@x>');
  s.state.enabled = false;
  await s.worker.sweep();
  assert.equal(s.requests.length, 0);
  s.state.enabled = true;
  await Promise.all([s.worker.sweep(), s.worker.sweep()]);
  assert.equal(s.requests.length, 2);
  // Два процесса разобрали одно письмо: обращение всё равно одно.
  await s.add('<2@x>');
  await Promise.all([s.make().sweep(), s.make().sweep()]);
  s.state.now += 2 * MINUTE;
  assert.equal(await s.tierUsage.used('u-a'), 2);
});

test('без тарифа и сверх объёма — письмо без разбора, модель не вызывается', async () => {
  const none = await setup(null);
  await none.add('<1@x>');
  await none.worker.sweep();
  assert.equal(none.requests.length, 0);
  assert.equal(await none.waiting(), 0);
  assert.deepEqual(none.tierAlerts, []);

  const full = await setup();
  await full.tierUsage.used('u-a');
  for (let i = 0; i < 1_099; i += 1) full.tierUsage.noteCounted('u-a');
  await full.add('<1@x>');
  await full.add('<2@x>');
  await full.worker.sweep();
  assert.equal(full.requests.length, 2, 'последнее обращение — первому письму');
  assert.equal(await full.waiting(), 0);
  assert.deepEqual(
    full.tierAlerts.map((item) => item.state),
    ['leads_only', 'leads_only'],
  );
});

test('предел расходов: письмо ждёт следующего дня, владелец предупреждён', async () => {
  const s = await setup();
  await s.add('<1@x>');
  s.state.block = {
    scope: 'account',
    userId: 'u-a',
    spentUsd: 5,
    limitUsd: 5,
    resetsAt: new Date(s.state.now).toISOString(),
  };
  await s.worker.sweep();
  assert.equal(s.requests.length, 0);
  assert.equal(await s.waiting(), 1);
  assert.equal(s.costAlerts.length, 1);
  // Предел сработал уже в шлюзе: это не попытка, письмо ждёт сколько нужно.
  s.state.block = null;
  s.state.answer = () => ({ error: 'cost_ceiling' });
  for (let i = 0; i < 6; i += 1) await s.worker.sweep();
  assert.equal(await s.waiting(), 1);
  s.state.answer = (request) => (request.modelId === TRIAGE_MODEL_ID ? TRIAGE : DRAFT);
  await s.worker.sweep();
  assert.equal(await s.waiting(), 0);
});

test('сбой модели: повторы с паузами, потом без разбора; удача на повторе — одно обращение', async () => {
  const s = await setup();
  await s.add('<1@x>');
  s.state.answer = () => ({ error: 'provider_error' });
  await s.worker.sweep();
  await s.worker.sweep();
  assert.equal(s.requests.length, 1, 'до паузы не повторяем');
  for (const minutes of [1, 5, 30]) {
    assert.equal(await s.waiting(), 1);
    s.state.now += minutes * MINUTE;
    await s.worker.sweep();
  }
  assert.equal(s.requests.length, 4);
  assert.equal(await s.waiting(), 0);
  assert.equal(await s.tierUsage.used('u-a'), 0);

  await s.add('<2@x>');
  await s.worker.sweep();
  s.state.answer = (request) => (request.modelId === TRIAGE_MODEL_ID ? TRIAGE : DRAFT);
  s.state.now += MINUTE;
  await s.worker.sweep();
  assert.equal(await s.waiting(), 0);
  assert.equal(await s.tierUsage.used('u-a'), 1);
});

test('ответ не по схеме — один повтор; исключение шлюза — тоже попытка', async () => {
  const s = await setup();
  await s.add('<1@x>');
  s.state.answer = () => 'не JSON';
  await s.worker.sweep();
  s.state.now += MINUTE;
  await s.worker.sweep();
  assert.equal(await s.waiting(), 0);
  assert.equal(s.requests.length, 4, 'по две попытки в вызове');

  await s.add('<2@x>');
  s.state.answer = () => {
    throw new Error('сеть');
  };
  await s.worker.sweep();
  await s.worker.sweep();
  assert.equal(s.requests.length, 5);
  assert.equal(await s.waiting(), 1);
});

test('черновик не вышел — письмо разобрано и засчитано', async () => {
  const s = await setup();
  await s.add('<1@x>');
  s.state.answer = (request) =>
    request.modelId === TRIAGE_MODEL_ID ? TRIAGE : { error: 'provider_error' };
  await s.worker.sweep();
  assert.equal(await s.waiting(), 0);
  assert.equal(await s.tierUsage.used('u-a'), 1);
});

test('данные бизнеса — выбранного для ящика агента', async () => {
  const list = [
    agent('one'),
    agent('two', { status: 'paused' }),
    agent('draft', { activeVersion: null }),
    agent('foreign', { ownerId: 'u-b' }),
    agent('helper', { type: 'assistant' as Solution['type'] }),
  ];
  const of = async (id: string) => (await businessOf(solutionsOf(list), 'u-a', id)).name;
  assert.equal(await of('one'), 'Салон one');
  // Выключенный агент данных не даёт — как при автоматическом выборе.
  for (const id of ['two', 'draft', 'foreign', 'helper', 'gone'])
    assert.equal(await of(id), '', id);
});

test('факты владельца — в данных для черновика, и только своего агента', async () => {
  const asked: string[] = [];
  const business = await businessOf(solutionsOf([agent('one')]), 'u-a', 'one', async (...who) => {
    asked.push(who.join(' '));
    return [{ kind: 'fact', text: 'Стрижка — 5000' }];
  });
  assert.match(business.knowledge, /^Подтверждено владельцем[^\n]*\n- Стрижка — 5000\n/);
  assert.deepEqual(asked, ['u-a one']);
});

test('агент не выбран — только единственный включённый агент для клиентов', async () => {
  const of = (...list: Solution[]) => businessOf(solutionsOf(list), 'u-a', null);
  assert.equal((await of(agent('one'))).name, 'Салон one');
  const other = [
    agent('off', { status: 'paused' }),
    agent('helper', { type: 'assistant' as Solution['type'] }),
    agent('foreign', { ownerId: 'u-b' }),
  ];
  assert.equal((await of(agent('one'), ...other)).name, 'Салон one');
  assert.equal((await of(...other)).knowledge, '');
  assert.equal((await of(agent('one'), agent('two'))).knowledge, '', 'чей ящик — неизвестно');
});

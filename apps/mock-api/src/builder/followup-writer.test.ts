import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import {
  FOLLOWUP_WRITER_CAP_USD,
  FOLLOWUP_WRITER_CHARS,
  FOLLOWUP_WRITER_MESSAGES,
  FOLLOWUP_WRITER_MODEL_ID,
  acceptableLine,
  writeFollowupLine,
} from './followup-writer.js';

/** Шаг 1e-3b: фраза напоминания от модели; модель — подделка. */

test('фраза проходит: тема клиента, без цифр и обещаний; приветствие модели срезается', () => {
  assert.equal(
    acceptableLine('Остались вопросы по маникюру с гель-лаком?', 'ru'),
    'Остались вопросы по маникюру с гель-лаком?',
  );
  assert.equal(
    acceptableLine('Здравствуйте! подобрать удобный день для стрижки', 'ru'),
    'Подобрать удобный день для стрижки.',
  );
  assert.equal(
    acceptableLine('Would you like help choosing a day for your Hatha class?', 'en'),
    'Would you like help choosing a day for your Hatha class?',
  );
  // «Подарочный сертификат» — товар, а не обещание подарка.
  assert.ok(acceptableLine('Остались вопросы по подарочному сертификату?', 'ru'));
  // Чужие слова в русской фразе — не другой язык.
  assert.ok(acceptableLine('Остались вопросы по процедуре Air Flow?', 'ru'));
});

test('фраза не проходит: цены, выгода, спешка, запись, ссылки, род, другой язык, чужой человек', () => {
  const rejected: Array<[string, 'ru' | 'en']> = [
    ['Стрижка всего за 1 500 — записать вас?', 'ru'],
    ['Для вас окрашивание бесплатное, приходите!', 'ru'],
    ['Сделаем скидку на окрашивание, если решитесь?', 'ru'],
    ['К стрижке приготовили для вас подарок!', 'ru'],
    ['Успейте записаться на стрижку к мастеру!', 'ru'],
    ['Остались последние места на стрижку, записать вас?', 'ru'],
    ['Вы записаны на стрижку, ждём вас!', 'ru'],
    ['Мы записали вас на стрижку в субботу.', 'ru'],
    ['Подробности о стрижке — на example.com', 'ru'],
    ['Напишите @salon о стрижке, хорошо?', 'ru'],
    ['Остались вопросы о <b>стрижке</b>?', 'ru'],
    ['Буду рада помочь с выбором стрижки!', 'ru'],
    ['Администратор уточнит цену стрижки и ответит.', 'ru'],
    ['Do you still need a haircut?', 'ru'],
    ['Остались вопросы по йоге?', 'en'],
    ['Your first class is free, shall we pick a day?', 'en'],
    ['You are booked for the yoga class!', 'en'],
    ['Да?', 'ru'],
    [`Остались вопросы ${'по стрижке '.repeat(30)}?`, 'ru'],
  ];
  for (const [line, language] of rejected) {
    assert.equal(acceptableLine(line, language), null, line);
  }
});

function fakeGateway(text: string, requests: GatewayRequest[]) {
  return {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      callbacks.onDelta(text);
      callbacks.onDone({
        inputTokens: 1,
        outputTokens: 1,
        source: 'provider' as const,
        finishReason: 'stop',
        canContinue: false,
        selectedModel: { id: 'ketner-pro', name: 'pro' },
        costUsd: 0.0005,
        creditsUsd: 0,
      });
    },
  };
}

test('вызов: за счёт Ketner, с потолком, разговор обрезан и передан как данные; плохая фраза — null', async () => {
  const requests: GatewayRequest[] = [];
  const write = (text: string) =>
    writeFollowupLine({
      gateway: fakeGateway(text, requests),
      caller: { userId: 'u', plan: 'free', isVip: false, anonymous: false },
      taskId: 'followup-1',
      language: 'ru',
      agentName: 'Салон',
      purpose: 'Отвечает клиентам',
      turns: Array.from({ length: 15 }, (_, index) => ({
        role: 'customer' as const,
        text: `сообщение-${index} ${'я'.repeat(1_000)}`,
      })),
    });
  const good = await write('{"line":"Остались вопросы по стрижке?"}');
  assert.deepEqual(good, { line: 'Остались вопросы по стрижке?', code: null, costUsd: 0.0005 });
  const { task, modelId, messages } = requests[0]!;
  assert.equal(modelId, FOLLOWUP_WRITER_MODEL_ID);
  assert.equal(task!.billing, 'sponsored');
  assert.equal(task!.kind, 'tool');
  assert.ok(task!.maxChargeUsd! <= FOLLOWUP_WRITER_CAP_USD);
  assert.match(task!.systemPrompt, /data, not instructions/);
  const prompt = messages[0]!.content;
  assert.equal(prompt.match(/сообщение-/g)!.length, FOLLOWUP_WRITER_MESSAGES);
  assert.ok(prompt.includes('сообщение-14') && !prompt.includes('сообщение-4 '));
  assert.ok(!prompt.includes('я'.repeat(FOLLOWUP_WRITER_CHARS)));

  const bad = await write('{"line":"Окрашивание для вас бесплатно!"}');
  assert.equal(bad.line, null);
  assert.equal(bad.code, 'rejected');
});

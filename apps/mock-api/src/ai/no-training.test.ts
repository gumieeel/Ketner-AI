import assert from 'node:assert/strict';
import test from 'node:test';
import { CircuitBreaker } from './circuit-breaker.js';
import type {
  AIProvider,
  ProviderRequestOptions,
  ProviderResponse,
  ProviderStreamCallbacks,
} from './gateway-types.js';
import { ModelRegistry } from './model-registry.js';
import { noTrainingRequired, withNoTraining } from './no-training.js';
import { OpenAICompatibleProvider } from './providers/openai-compatible-provider.js';
import { OpenRouterProvider } from './providers/openrouter-provider.js';
import { RoutedProvider } from './providers/routed-provider.js';

/**
 * Без обучения на запросах (канал WhatsApp, docs/WHATSAPP_CHANNEL.md, раздел 9a): внутри
 * `withNoTraining` запрос идёт только в OpenRouter и несёт `provider.data_collection = 'deny'`; вне
 * области — как раньше. Параллельный запрос вне области не задевается.
 */

const options: ProviderRequestOptions = {
  model: 'anthropic/claude-opus-5.5',
  messages: [{ role: 'user', content: 'q' }],
  stream: true,
};

test('тело OpenRouter: в области — provider.data_collection = deny, вне — без поля', async () => {
  const openrouter = new OpenRouterProvider({ apiKey: 'k' });
  assert.equal(openrouter.buildBody(options, true).provider, undefined);
  assert.equal(
    openrouter.buildChatBody({ model: options.model, messages: [] }).provider,
    undefined,
  );

  await withNoTraining(async () => {
    assert.equal(noTrainingRequired(), true);
    // Через await: область держится и после асинхронных шагов.
    await new Promise((resolve) => setTimeout(resolve, 1));
    assert.deepEqual(openrouter.buildBody(options, true).provider, { data_collection: 'deny' });
    assert.deepEqual(openrouter.buildChatBody({ model: options.model, messages: [] }).provider, {
      data_collection: 'deny',
    });
    assert.deepEqual(
      openrouter.buildAgentBody({ model: options.model, messages: [], maxTokens: 100 }).provider,
      { data_collection: 'deny' },
    );
  });
  assert.equal(noTrainingRequired(), false);
});

test('прямой API (OpenAI, Gemini) поле OpenRouter `provider` не получает', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  try {
    const direct = new OpenAICompatibleProvider({
      type: 'openai',
      name: 'OpenAI API',
      apiKey: 'k',
      baseUrl: 'https://api.openai.test/v1',
    });
    await withNoTraining(() => direct.generateText({ ...options, stream: false }));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent.length, 1);
  assert.equal('provider' in sent[0]!, false);
});

function fakeProvider(type: AIProvider['type'], calls: string[]): AIProvider {
  const script = async (
    _options: ProviderRequestOptions,
    cb: ProviderStreamCallbacks,
  ): Promise<ProviderResponse> => {
    cb.onDelta('ok');
    return { content: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' };
  };
  return {
    type,
    name: type,
    isAvailable: () => true,
    generateText: (request) => {
      calls.push(`${type}:${request.model}`);
      return script(request, { onDelta: () => undefined, isCancelled: () => false });
    },
    streamText: (request, cb) => {
      calls.push(`${type}:${request.model}`);
      return script(request, cb);
    },
  };
}

test('маршрутизатор: в области прямой путь к вендору не идёт — только OpenRouter', async () => {
  const calls: string[] = [];
  const provider = new RoutedProvider(
    fakeProvider('openrouter', calls) as unknown as OpenRouterProvider,
    { anthropic: fakeProvider('anthropic', calls) },
    new ModelRegistry(),
    new CircuitBreaker(),
  );
  const ask = () =>
    provider.streamText(options, { onDelta: () => undefined, isCancelled: () => false });

  await ask();
  assert.deepEqual(calls, ['anthropic:claude-opus-5-5'], 'вне области — прямой путь, как раньше');
  calls.length = 0;

  // Запрос WhatsApp и параллельный запрос страницы бота: область только у первого.
  await Promise.all([withNoTraining(ask), ask()]);
  assert.deepEqual(calls.sort(), [
    'anthropic:claude-opus-5-5',
    'openrouter:anthropic/claude-opus-5.5',
  ]);
});

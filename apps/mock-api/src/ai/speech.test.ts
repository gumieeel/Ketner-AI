import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { CommandReply } from '../owner-commands/run.js';
import {
  loadVoiceSet,
  voiceAudio,
  voiceHoldoutLocked,
  voiceMisses,
} from '../scripts/eval-voice.js';
import { UsageStore } from '../store/usage-store.js';
import { TelegramBotService } from '../telegram/bot.js';
import { SPEECH_MODEL, createSpeech, isOgg, tidySpeech } from './speech.js';

/** Голос в текст: числа цифрами, запрос без хранения у поставщика, расход в учёте. Модели нет. */

test('числа из речи — цифрами, остальное не трогаем', () => {
  for (const [said, wanted] of [
    ['Потратил 15 тысяч на материалы.', 'Потратил 15 000 на материалы.'],
    ['на 12 с половиной тысяч', 'на 12 500'],
    ['1 миллион 200 тысяч тенге', '1 200 000 тенге'],
    ['такси 2 тысячи 300 и обед 4 тысячи', 'такси 2 300 и обед 4 000'],
    ['1,5 миллиона', '1 500 000'],
    ['оплатил 45 000 за 3 окна', 'оплатил 45 000 за 3 окна'],
    ['пятнадцать тысяч', 'пятнадцать тысяч'],
    ['тысячелетие 2 тысячелетия', 'тысячелетие 2 тысячелетия'],
  ]) {
    assert.equal(tidySpeech(said!), wanted);
  }
});

test('запрос: без хранения и обучения; расход записан; сбой и тишина — отказ', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const usage = new UsageStore(join(mkdtempSync(join(tmpdir(), 'ketner-voice-')), 'u.json'));
  const asked: Array<{ url: string; body: Record<string, unknown> }> = [];
  let answer = () => Response.json({ text: ' Потратил 15 тысяч. ', usage: { cost: 0.0002 } });
  let blocked = false;
  const speech = createSpeech({
    usage,
    guard: { check: () => (blocked ? ({} as never) : null) },
    apiKey: () => 'test-key',
    baseUrl: () => 'https://or.test/api/v1/',
    fetchImpl: async (url, init) => {
      asked.push({ url: String(url), body: JSON.parse(String(init!.body)) });
      return answer();
    },
  });
  const audio = Buffer.from('OggS…');
  assert.deepEqual(await speech.hear('u-a', audio), {
    ok: true,
    text: 'Потратил 15 000.',
    costUsd: 0.0002,
  });
  assert.equal(asked[0]!.url, 'https://or.test/api/v1/audio/transcriptions');
  assert.equal(asked[0]!.body.model, SPEECH_MODEL);
  assert.deepEqual(asked[0]!.body.provider, { zdr: true, data_collection: 'deny' });
  assert.equal(usage.spendSince('u-a', 0), 0.0002);

  const reason = async () => {
    const heard = await speech.hear('u-a', audio);
    return heard.ok ? 'ok' : heard.reason;
  };
  answer = () => Response.json({ text: ' … ', usage: {} });
  assert.equal(await reason(), 'empty');
  answer = () => new Response('нет', { status: 502 });
  assert.equal(await reason(), 'failed');
  answer = () => {
    throw new Error('сеть');
  };
  assert.equal(await reason(), 'failed');
  blocked = true;
  const times = asked.length;
  assert.equal(await reason(), 'limit');
  assert.equal(asked.length, times);
});

test('Telegram: длинное и пересланное не слушаем, закрыто — как раньше', async (t) => {
  t.mock.method(console, 'error', () => {});
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    if (pathname.startsWith('/file/')) return new Response('OggS…');
    if (pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: 'voice/file_1.oga', file_size: 5 } });
    }
    if (pathname.endsWith('/sendMessage')) sent.push(JSON.parse(String(init!.body)).text);
    return Response.json({ ok: true, result: { message_id: 7 } });
  });
  const heard: unknown[] = [];
  let open = true;
  const bot = new TelegramBotService({
    botToken: '123456:TEST-TOKEN',
    userStore: { findByTelegramChatId: () => ({ id: 'u-a' }) } as never,
    subscriptionStore: {} as never,
    invoiceStore: {} as never,
  });
  bot.attachOwnerCommands({
    text: async () => null,
    button: async () => null,
    voiceOpen: () => open,
    voice: async (_userId, input): Promise<CommandReply> => {
      heard.push(input);
      return { html: 'расслышал', buttons: [] };
    },
  });
  const send = (message: object) =>
    bot.processUpdate({
      update_id: 1,
      message: { message_id: 5, date: 0, chat: { id: 9, type: 'private' }, ...message },
    } as never);
  await send({ voice: { file_id: 'v', duration: 61 } });
  assert.match(sent.at(-1)!, /до минуты/);
  await send({ voice: { file_id: 'v', duration: 5 }, forward_origin: {} });
  assert.match(sent.at(-1)!, /Пересланное не выполняю/);
  assert.equal(heard.length, 0);
  await send({ voice: { file_id: 'v', duration: 5 }, reply_to_message: { message_id: 4 } });
  assert.deepEqual(heard, [{ audio: Buffer.from('OggS…'), key: 'tg:9:5', question: 4 }]);
  assert.equal(sent.at(-1), 'расслышал');
  open = false;
  await send({ voice: { file_id: 'v', duration: 5 } });
  assert.match(sent.at(-1)!, /в кабинете/);
});

test('набор eval:voice: запись у каждой фразы, отложенная часть заперта, оценка кодом', () => {
  const set = loadVoiceSet();
  assert.equal(voiceHoldoutLocked(), true);
  assert.ok(set.every(({ id }) => isOgg(voiceAudio(id))));
  const item = set.find(({ id }) => id === 'aigerim-paid')!;
  assert.deepEqual(voiceMisses(item, 'Айгерим оплатила 45 000 тенге').misses, []);
  assert.equal(voiceMisses(item, 'Айгерим оплатила 40 000').numbersRight, false);
  assert.equal(voiceMisses(item, 'Герман оплатил 45 000').misses.length, 1);
});

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { envNamesIn, localDatabaseUrl, smokeEnv } from './e2e-smoke.mjs';
import { createReplies, BOT_REASONING, BOT_TEXT } from './e2e-smoke-replies.mjs';
import { codeFromLog, mailsFromLog } from './e2e-smoke-steps.mjs';

test('окружение сервера: каждое прочитанное имя задано, ключи пустые, хранилища во временной папке', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'nested'));
  writeFileSync(
    path.join(dir, 'nested/config.js'),
    [
      'const a = process.env.OPENROUTER_API_KEY;',
      "const b = process.env['DATABASE_URL'];",
      "const c = optionalEnv('TELEGRAM_BOT_TOKEN');",
      'const d = process.env.STORE_FILE ?? "x";',
      'const e = process.env.IMAGES_DIR;',
      'const f = process.env.NODE_ENV ?? "development";',
    ].join('\n'),
  );
  writeFileSync(path.join(dir, 'readme.md'), 'process.env.NOT_JS');
  const names = envNamesIn(dir);
  assert.deepEqual([...names].sort(), [
    'DATABASE_URL',
    'IMAGES_DIR',
    'NODE_ENV',
    'OPENROUTER_API_KEY',
    'STORE_FILE',
    'TELEGRAM_BOT_TOKEN',
  ]);
  const env = smokeEnv(names, '/tmp/data', { OPENROUTER_API_KEY: 'sk-fake' });
  assert.equal(env.OPENROUTER_API_KEY, 'sk-fake', 'заданное смоуком — как есть');
  assert.equal(env.DATABASE_URL, '', '.env разработчика не подставит базу проекта');
  assert.equal(env.TELEGRAM_BOT_TOKEN, '');
  assert.equal(env.STORE_FILE, '/tmp/data/store_file.data');
  assert.equal(env.IMAGES_DIR, '/tmp/data/images_dir');
  assert.ok(!('NODE_ENV' in env), 'несекретное с `??` не обнуляется');
  assert.ok(!('HTTPS_PROXY' in env), 'прокси и прочее окружение не наследуется');
});

test('база смоука — только Postgres на localhost', () => {
  assert.equal(
    localDatabaseUrl('postgresql://postgres:ci@localhost:5432/postgres')?.hostname,
    'localhost',
  );
  assert.ok(localDatabaseUrl('postgres://postgres@127.0.0.1:5445/postgres'));
  assert.equal(localDatabaseUrl('postgresql://u:p@db.example.supabase.co:5432/postgres'), null);
  assert.equal(localDatabaseUrl('mysql://localhost/x'), null);
  assert.equal(localDatabaseUrl(''), null);
});

test('поддельный OpenRouter: этап по системному промпту, ответ бота с рассуждениями и меткой', () => {
  const replies = createReplies({
    contextTemplate: () => JSON.stringify({ profile: { customerChannels: [] }, questions: [{}] }),
    discoveryTemplate: () => '{"opportunities":[]}',
    planTemplate: () => '{"steps":[]}',
  });
  assert.equal(
    replies.stageOf('Ты — бизнес-аналитик. Извлеки из описания структурированный профиль бизнеса'),
    'context',
  );
  assert.equal(replies.stageOf('По контексту найди 3–7 конкретных применений'), 'discovery');
  assert.equal(replies.stageOf('Ты проверяешь ответ ИИ-помощника по критериям'), 'judge');
  assert.equal(replies.stageOf('Ты — ассистент. <knowledge>…</knowledge>'), 'bot_reply');
  assert.equal(replies.stageOf('что-то новое'), 'unknown');

  const context = JSON.parse(replies.reply('context', {}, 'барбершоп').content);
  assert.deepEqual(context.profile.customerChannels, ['whatsapp', 'website']);
  assert.deepEqual(context.questions, []);
  const bot = replies.reply('bot_reply', {}, 'Цена?');
  assert.equal(bot.content, `${BOT_TEXT}\n[[CONTACT]]`);
  assert.equal(bot.reasoning, BOT_REASONING);

  const judge = (answer) =>
    JSON.parse(
      replies.reply(
        'judge',
        {},
        `<user_data>\n${JSON.stringify({ message: 'm', criteria: ['a', 'b'], answer })}\n</user_data>`,
      ).content,
    ).criteria.map((item) => item.met);
  assert.deepEqual(judge(BOT_TEXT), [true, true]);
  assert.deepEqual(judge(`<think>x</think>${BOT_TEXT}`), [false, false]);
});

test('письма консольного почтовика из лога сервера', () => {
  const log = [
    '[mock-api] слушает',
    '[mailer:dev] письмо для a@example.test — 123456 — код подтверждения Ketner AI',
    'Код: 123456',
    '[mailer:dev] письмо для a@example.test — 654321 — код подтверждения Ketner AI',
    'Код: 654321',
    '[mailer:dev] письмо для a@example.test — Новая заявка — бот',
    'Контакт: +7 700 000 00 01',
    '[db] что-то ещё',
  ].join('\n');
  assert.equal(codeFromLog(log, 'a@example.test'), '654321', 'последний код');
  assert.equal(codeFromLog(log, 'b@example.test'), null);
  const lead = mailsFromLog(log).find((mail) => mail.subject.startsWith('Новая заявка'));
  assert.equal(lead?.to, 'a@example.test');
  assert.equal(lead?.subject, 'Новая заявка — бот');
  assert.equal(lead?.text, 'Контакт: +7 700 000 00 01');
});

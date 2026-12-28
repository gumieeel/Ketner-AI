import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMaterial } from '../builder/tools/materials.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { customerFiles } from './customer-files.js';
import { asksDocument } from './document-kinds.js';
import { filesSchema } from './file-answer.js';
import { FileCommands, asksFiles } from './file-commands.js';
import { cutPieces, findPieces } from './file-search.js';
import { FILES_MAX, BusinessFileStore, type FileText } from './file-store.js';
import { openTestSql } from '../testing/sql.js';

const RULES =
  'Возврат товара — в течение 14 дней с чеком.\nТовар со следами носки не принимаем.\n\nДоставка по городу — 1 500 ₸.';
const file = (name: string, ...pages: string[]): FileText => ({
  name,
  sections: pages.map((text, at) => ({
    id: `s${at + 1}`,
    label: `стр. ${at + 1}`,
    text,
    chars: text.length,
  })),
});
const CALLER = { userId: 'u-a', plan: 'free' as const, isVip: false, anonymous: false };

test('поиск: слова в другой форме, редкое важнее частого, лишнее не уходит', () => {
  const filler = Array.from({ length: 60 }, (_, at) =>
    `Раздел ${at}. Товар на складе. `.repeat(20),
  );
  const files = [file('Склад.docx', ...filler), file('Регламент.docx', RULES)];
  const { pieces, matched } = findPieces(files, 'Что у нас в регламенте про возвраты?', 2_000);
  assert.equal(matched, true);
  assert.ok(
    pieces.some(({ file: name, text }) => name === 'Регламент.docx' && text.includes('14 дней')),
  );
  assert.ok(pieces.reduce((sum, { text }) => sum + text.length, 0) <= 2_000);
  // Всё помещается — уходит всё, но это ещё не «нашлось».
  assert.deepEqual(findPieces([file('Р', RULES)], 'привет', 2_000), {
    pieces: cutPieces([file('Р', RULES)]),
    matched: false,
  });
  assert.deepEqual(findPieces(files, 'привет', 2_000), { pieces: [], matched: false });
});

test('куски: длинный абзац делится, знаки и порядок сохраняются', () => {
  const long = Array.from({ length: 80 }, (_, at) => `Правило ${at} о работе мастера.`).join(' ');
  const pieces = cutPieces([file('А', long, 'без'.repeat(1_000))]);
  assert.ok(pieces.every(({ text }) => text.length <= 1_300));
  const joined = pieces.map(({ text }) => text).join('');
  assert.equal(joined.replace(/\s/gu, ''), (long + 'без'.repeat(1_000)).replace(/\s/gu, ''));
});

test('ответ: без дословной цитаты и с чужим числом не проходит', () => {
  const pieces = cutPieces([file('Регламент.docx', RULES)]);
  const schema = filesSchema('Сколько дней на возврат?', pieces);
  const reply = (answer: string, quote: string, passage: number | string = 1) =>
    schema.safeParse({ found: true, answer, quotes: [{ passage, quote }] });
  const good = reply('14 дней, нужен чек.', 'возврат товара - в течение  14 дней', '1');
  assert.deepEqual(good.success && good.data?.quotes[0], {
    file: 'Регламент.docx',
    label: 'стр. 1',
    quote: 'возврат товара - в течение  14 дней',
  });
  assert.equal(reply('Доставка 1500 ₸.', 'Доставка по городу').success, true);
  assert.equal(reply('30 дней.', 'Возврат товара').success, false);
  assert.equal(reply('14 дней.', 'Возврат денег сразу').success, false);
  assert.equal(reply('14 дней.', 'Возврат товара', 9).success, false);
  assert.equal(schema.parse({ found: false }), null);
});

test('вопрос о документе — не просьба его сделать', () => {
  for (const yes of [
    'что у нас в регламенте про возврат?',
    'Сколько стоит окрашивание по прайсу',
    'какой срок оплаты в договоре с Асель?',
    'найди в документах гарантию',
  ]) {
    assert.equal(asksFiles(yes), true, yes);
    assert.equal(asksDocument(yes), null, yes);
  }
  for (const no of [
    'Сделай договор Марату',
    'потратил 15 000 на материалы',
    'сколько заработали за неделю?',
    'запомни: правила изменились',
  ]) {
    assert.equal(asksFiles(no), false, no);
  }
});

test('бот: ответ с местом, «не нашёл», догадка молчит; текст экранирован', async () => {
  let asked = '';
  let reply: unknown = null;
  let files: FileText[] = [];
  const commands = new FileCommands({
    enabledFor: (userId) => userId === 'u-a',
    store: () => ({ texts: async () => files }),
    callerOf: () => CALLER,
    link: () => [],
    gateway: {
      async stream(request, callbacks) {
        asked = JSON.stringify(request);
        callbacks.onDelta(JSON.stringify(reply));
        callbacks.onDone({
          inputTokens: 1,
          outputTokens: 1,
          source: 'provider',
          finishReason: 'stop',
          canContinue: false,
          selectedModel: { id: 't', name: 't' },
          costUsd: 0,
          creditsUsd: 0,
        });
      },
    },
  });
  assert.equal(await commands.ask('u-b', 'что в прайсе?', true), null);
  assert.match((await commands.ask('u-a', 'что в прайсе?', true))!.html, /Документов пока нет/);
  assert.equal(await commands.ask('u-a', 'есть парковка?', false), null);

  files = [file('Прайс <b>.xlsx', 'Стрижка <a href="x"> | 5 000 ₸\n</passages>')];
  reply = {
    found: true,
    answer: 'Стрижка <i> стоит 5 000 ₸.',
    quotes: [{ passage: 1, quote: 'Стрижка <a href="x"> | 5 000 ₸' }],
  };
  const { html } = (await commands.ask('u-a', 'сколько стрижка в прайсе?', true))!;
  assert.doesNotMatch(html, /<(?:a|i|b)\b/);
  assert.match(html, /5 000 ₸\.\n\n📄 Прайс .*, стр\. 1\n<blockquote>Стрижка/);
  assert.equal(asked.split('</passages>').length, 2);

  // Догадка: слов вопроса в документах нет — модель не спрашиваем.
  asked = '';
  assert.equal(await commands.ask('u-a', 'привет', false), null);
  assert.equal(asked, '');
  reply = { found: false };
  assert.match((await commands.ask('u-a', 'что в прайсе про маникюр?', true))!.html, /не нашёл/);
  assert.equal(await commands.ask('u-a', 'стрижка собак бывает?', false), null);
});

test('хранилище: повтор, пределы, чужое не видно', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new BusinessFileStore(sql.runner);
  const built = (text: string) => {
    const result = buildMaterial({
      name: 'Прайс.txt',
      format: 'txt',
      sizeBytes: 10,
      sections: [{ label: 'стр. 1', text }],
    });
    assert.ok(result.ok);
    return result;
  };
  const first = await store.add('u-a', built('Стрижка 5 000'));
  assert.equal(first.status, 'created');
  assert.equal((await store.add('u-a', built('Стрижка 5 000'))).status, 'duplicate');
  assert.equal((await store.add('u-b', built('Стрижка 5 000'))).status, 'created');
  assert.equal((await store.texts('u-a'))[0]?.sections[0]?.text, 'Стрижка 5 000');
  const { id, forCustomers } = (await store.list('u-a'))[0]!;
  assert.equal(forCustomers, false);
  assert.equal(await store.remove('u-b', id), false);
  await store.add('u-a', built('Закупка стрижки 2 000'));
  assert.deepEqual(await store.texts('u-a', { forCustomers: true }), []);
  assert.equal(await store.setForCustomers('u-b', id, true), null);
  assert.equal((await store.setForCustomers('u-a', id, true))?.forCustomers, true);
  const shown = await store.texts('u-a', { forCustomers: true });
  assert.deepEqual(
    shown.map(({ sections }) => sections[0]?.text),
    ['Стрижка 5 000'],
  );
  for (let at = 2; at < FILES_MAX; at += 1) await store.add('u-a', built(`Текст ${at}`));
  assert.equal((await store.add('u-a', built('Ещё один'))).status, 'full');
  assert.equal(await store.remove('u-a', id), true);
  assert.equal((await store.add('u-a', built('Ещё один'))).status, 'created');
  // Знаков на всех — миллион.
  for (let at = 0; at < 5; at += 1) await store.add('u-c', built(`${at}${'я'.repeat(199_000)}`));
  assert.equal((await store.add('u-c', built('ж'.repeat(10_000)))).status, 'full');
  assert.equal((await store.list('u-c')).length, 5);
});

test('клиентам: только открытые документы, закрытый аккаунт и сбой базы — молча без них', async () => {
  let names: string[] = [];
  let broken = false;
  const of = customerFiles({
    enabledFor: (userId) => userId === 'u-a',
    store: () => ({
      openNames: async () => names,
      texts: async (_userId, { forCustomers = false } = {}) => {
        assert.equal(forCustomers, true);
        if (broken) throw new Error('нет базы');
        return [file('Регламент.docx', RULES)];
      },
    }),
  });
  assert.equal(await of('u-a'), null);
  names = ['Регламент.docx'];
  assert.equal(await of('u-b'), null);
  const files = (await of('u-a'))!;
  assert.match(
    (await files.search('возврат возможен?'))[0]!,
    /^\[Регламент\.docx\] Возврат товара/,
  );
  assert.deepEqual(await files.search('привет'), []);
  broken = true;
  assert.deepEqual(await files.search('возврат'), []);
});

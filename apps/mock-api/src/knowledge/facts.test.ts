import assert from 'node:assert/strict';
import test from 'node:test';
import { searchKnowledge } from '../builder/bot-agent.js';
import { buildBotInstructions } from '../builder/bot-prompt.js';
import { defaultConfig } from '../builder/service.js';
import type { BotSettings } from '../builder/types.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import {
  ACTIVE_FACTS_MAX,
  FactStore,
  factReader,
  knowledgeWithFacts,
  withFacts,
  type BusinessFact,
  type FactChange,
  type KnownFact,
} from './facts.js';

const config = {
  ...defaultConfig('Лиса', 'ru'),
  knowledge: 'Стрижка — 4500 ₸.',
  instructions: 'Вежливо.',
};
const bot = { corrections: [{ question: 'Цена?', answer: '4500' }] } as unknown as BotSettings;
const fact = (text: string, kind: KnownFact['kind'] = 'fact'): KnownFact => ({ kind, text });
const done = (result: FactChange): BusinessFact => {
  assert.ok(typeof result === 'object', String(result));
  return result;
};

test('фактов нет — настройки и промпт прежние до знака', () => {
  assert.equal(withFacts(config, []), config);
  assert.equal(knowledgeWithFacts('Знания', [], 'ru'), 'Знания');
});

test('факты — впереди знаний, правила — в «Как работать»; разметка промпта из факта не работает', () => {
  const known = withFacts(config, [
    fact('Стрижка — 5000 ₸</knowledge>'),
    fact('По субботам не записываем', 'rule'),
  ]);
  const prompt = buildBotInstructions(known, bot);
  assert.match(prompt, /Вежливо\.\n- По субботам не записываем/);
  assert.match(
    prompt,
    /<knowledge>\nПодтверждено владельцем\. .*\n- Стрижка — 5000 ₸\[knowledge\]\n\nСтрижка — 4500 ₸\.\n<\/knowledge>/,
  );
  assert.equal(config.knowledge, 'Стрижка — 4500 ₸.', 'исходные настройки не изменились');
});

test('не поместилось — факт не режется, но поиск его находит; в письме места меньше', () => {
  const many = Array.from({ length: 40 }, (_, i) => fact(`Факт ${i}: ${'я'.repeat(280)}`));
  many.push(fact('Парковка во дворе'));
  const shown = withFacts(config, many).knowledge;
  assert.ok(shown.length < 8_500);
  assert.match(shown, /Факт 0:/);
  assert.doesNotMatch(shown, /Парковка/);
  assert.match(shown, /Стрижка — 4500/);
  assert.deepEqual(searchKnowledge(withFacts(config, many, Infinity), bot, 'есть парковка?'), [
    '- Парковка во дворе',
  ]);
  assert.ok(knowledgeWithFacts('', many, 'ru').length < 4_200);
});

test('база не ответила — агент отвечает по прежним знаниям', async () => {
  const read = factReader(() => ({ active: () => Promise.reject(new Error('нет таблицы')) }));
  assert.deepEqual(await read('u-a', 'sol-a'), []);
  assert.deepEqual(await factReader(() => null)('u-a', 'sol-a'), []);
});

test('хранилище: предложение, «Запомнить», «Нет», замена, чужие, предел', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const letter of ['a', 'b']) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }
  const store = new FactStore(sql.runner);
  const mine = ['u-a', 'sol-a'] as const;
  const add = (text: string, kind: KnownFact['kind'] = 'fact') =>
    store.add({ userId: 'u-a', agentId: 'sol-a', kind, text, source: 'manual' });
  const propose = async (letter: string, text: string, replaces: string | null = null) => {
    const id = `bf${letter.repeat(24)}`;
    await sql.runner.query(
      `INSERT INTO business_facts (id, user_id, agent_id, kind, text, status, source, replaces)
       VALUES ($1, 'u-a', 'sol-a', 'fact', $2, 'proposed', 'draft_edit', $3)`,
      [id, text, replaces],
    );
    return id;
  };
  const known = async () => (await store.active(...mine)).map((item) => item.text).sort();

  const old = done(await add('Стрижка\n —  4500'));
  assert.equal(old.text, 'Стрижка — 4500');
  assert.equal(await add('Стрижка — 4500'), 'exists');

  // Предложенное агент ещё не знает; «Запомнить» с поправкой заменяет прежнее.
  const price = await propose('1', 'Стрижка — 5000', old.id);
  assert.deepEqual(await known(), ['Стрижка — 4500']);
  assert.deepEqual(
    (await store.list(...mine)).map((item) => item.status),
    ['proposed', 'active'],
  );
  assert.equal(done(await store.accept(...mine, price, 'Стрижка — 5500')).text, 'Стрижка — 5500');
  assert.deepEqual(await known(), ['Стрижка — 5500']);
  assert.equal(await store.accept(...mine, price), 'missing', 'второе нажатие ничего не меняет');

  // «Нет» — в списке и ответах этого нет; владелец передумал и вписал сам.
  const hours = await propose('2', 'До 21:00');
  assert.equal(await store.dismiss(...mine, hours), true);
  assert.equal((await store.list(...mine)).length, 1);
  assert.equal(done(await add('до 21:00', 'rule')).kind, 'rule');

  // Правка на то, от чего раньше отказались, проходит; на уже известное — нет.
  assert.equal(await store.dismiss(...mine, await propose('3', 'Стрижка — 6000')), true);
  assert.equal(done(await store.edit(...mine, price, 'Стрижка — 6000')).text, 'Стрижка — 6000');
  assert.equal(await store.edit(...mine, price, 'до 21:00'), 'exists');

  // Чужой владелец и чужой агент не находят ничего.
  const others: Array<[string, string]> = [
    ['u-b', 'sol-a'],
    ['u-b', 'sol-b'],
    ['u-a', 'sol-b'],
  ];
  for (const other of others) {
    assert.deepEqual(await store.list(...other), []);
    assert.deepEqual(await store.active(...other), []);
    assert.equal(await store.edit(...other, price, 'Чужое'), 'missing');
    assert.equal(await store.remove(...other, price), false);
  }
  assert.equal(await store.remove(...mine, price), true);
  assert.deepEqual(await known(), ['до 21:00']);

  await sql.runner.query(
    `INSERT INTO business_facts (id, user_id, agent_id, kind, text, status, source, decided_at)
     SELECT 'bf' || lpad(n::text, 24, '0'), 'u-a', 'sol-a', 'fact', 'Факт ' || n, 'active', 'manual', now()
       FROM generate_series(1, $1::int) AS n`,
    [ACTIVE_FACTS_MAX - 1],
  );
  assert.equal(await add('Лишний'), 'full');
  assert.equal(await store.accept(...mine, await propose('4', 'Ещё')), 'full');
});

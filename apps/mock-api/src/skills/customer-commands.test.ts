import assert from 'node:assert/strict';
import test from 'node:test';
import { MIGRATIONS } from '../db/migration-list.js';
import { runMigrations } from '../db/migrate.js';
import { openTestSql } from '../testing/sql.js';
import { CustomerCommands, asksCustomer, readCustomer } from './customer-commands.js';
import { CustomerStore } from './customer-store.js';
import { DealStore } from './deal-store.js';
import { newDeal } from './deals.js';

test('фразы о базе клиентов узнаёт код', () => {
  const find = (text: string) => {
    const ask = asksCustomer(text);
    return ask?.do === 'find' ? ask.who : ask;
  };
  assert.equal(find('Клиент Марат'), 'Марат');
  assert.equal(find('найди клиента Даниила'), 'Даниила');
  assert.equal(find('Что с клиентом Марат Ким?'), 'Марат Ким');
  assert.equal(find('карточка Айгерим'), 'Айгерим');
  assert.equal(find('клиент михаил ким'), 'михаил ким');
  assert.equal(find('клиент Марат Ержанов'), 'Марат Ержанов');
  assert.equal(find('кто это 8 700 123-45-67?'), '8 700 123-45-67');
  assert.deepEqual(asksCustomer('Сколько у меня клиентов?'), { do: 'list' });
  assert.deepEqual(asksCustomer('покажи всех клиентов'), { do: 'list' });
  assert.deepEqual(asksCustomer('Новый клиент: Асель, 8 700 123-45-67'), {
    do: 'add',
    words: 'Асель, 8 700 123-45-67',
  });
  assert.deepEqual(asksCustomer('Запиши про клиента Марата: любит утро'), {
    do: 'note',
    who: 'Марата',
    text: 'любит утро',
  });
  assert.deepEqual(asksCustomer('добавь в карточку Айгерим: аллергия на аммиак'), {
    do: 'note',
    who: 'Айгерим',
    text: 'аллергия на аммиак',
  });
});

test('остальное — не о базе: записи, деньги, правила агента, рассказ', () => {
  for (const text of [
    'Запиши клиента Марата на завтра в 15:00',
    'Клиент Марат оплатил 45 000',
    'клиент просит скидку',
    'Клиент Марат хочет перенести запись',
    'Запомни про клиентов: постоянным скидка 5%',
    'Запомни: парковка бесплатная',
    'Добавь клиента в сделку Марата',
    'Сделка Марата: договорились',
    'Напиши всем клиентам, что завтра закрыто',
    'Спроси клиентов, как всё прошло',
    'Кто записан на завтра?',
    'Кто мне должен?',
    'найди договор аренды',
  ]) {
    assert.equal(asksCustomer(text), null, text);
  }
});

test('новый клиент словами: имя, номер, почта и заметка — в любом порядке', () => {
  assert.deepEqual(readCustomer('Асель Ким 8 700 123-45-67, любит утро, VIP'), {
    name: 'Асель Ким',
    phone: '8 700 123-45-67',
    email: null,
    note: 'любит утро, VIP',
    tags: [],
  });
  assert.equal(readCustomer('Марат, @marat_kz')?.phone, '@marat_kz');
  assert.equal(readCustomer('ТОО Береке zakaz@bereke.example')?.email, 'zakaz@bereke.example');
  assert.equal(readCustomer(' , '), null);
});

test('карточка, заметка, несколько с одним именем, чужая база', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new CustomerStore(sql.runner);
  const deals = new DealStore(sql.runner);
  const state = { enabled: true };
  const commands = new CustomerCommands({
    enabledFor: () => state.enabled,
    store: () => store,
    debts: async () => [],
    link: (path) => [{ text: 'Открыть в Ketner', url: `https://ketner.example${path}` }],
  });
  const say = async (text: string, user = 'u-a') => {
    const ask = asksCustomer(text);
    assert.ok(ask, text);
    return (await commands.run(user, ask))!;
  };
  assert.match((await say('мои клиенты')).html, /пока нет/);
  await deals.create({
    ...newDeal(
      'u-a',
      {
        at: new Date().toISOString(),
        agentId: null,
        conversationId: null,
        sourceKey: null,
        source: 'telegram',
        title: 'Окна <b>',
        name: 'Марат',
        contact: '8 700 000 00 01',
      },
      'offered',
    ),
    amount: 45_000,
    currency: 'KZT',
  });
  const card = await say('клиента Марата');
  assert.match(card.html, /<b>Марат<\/b>\n8 700 000 00 01/);
  assert.match(card.html, /Окна &#60;b&#62;, 45\s000\s₸ — Предложили/);
  assert.deepEqual(
    card.buttons.flat().map(({ text }) => text),
    ['WhatsApp', 'Telegram', 'Открыть в Ketner'],
  );

  assert.match((await say('запиши про клиента Марата: любит утро')).html, /Записал/);
  assert.match((await say('запиши про клиента Марата: звонить после 10')).html, /Записал/);
  const [saved] = (await store.list('u-a')).customers;
  assert.equal((await store.get('u-a', saved!.id))?.note, 'любит утро\nзвонить после 10');

  assert.match((await say('новый клиент: Марат, 8 700 000 00 02')).html, /Новый клиент/);
  assert.match((await say('добавь клиента Марик 8 700 000 00 02')).html, /уже есть/);
  const two = await say('клиент Марат');
  assert.match(two.html, /несколько/);
  assert.match((await say('клиент 8 700 000 00 02')).html, /8 700 000 00 02/);
  assert.match((await say('запиши про клиента Марата: чей-то')).html, /с номером/);
  assert.match((await say('клиент Марат', 'u-b')).html, /в базе нет/);

  state.enabled = false;
  assert.equal(await commands.run('u-a', { do: 'list' }), null);
});

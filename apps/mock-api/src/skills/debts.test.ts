import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import type { CommandReply } from '../owner-commands/run.js';
import { openTestSql } from '../testing/sql.js';
import { DealStore } from './deal-store.js';
import { newDeal, type Deal } from './deals.js';
import { DebtCommands } from './debt-commands.js';
import { DebtStore } from './debt-store.js';
import { asksDebts, debtOf, dueText, reminderText, sortDebts, type DebtFacts } from './debts.js';
import { LedgerStore } from './ledger-store.js';
import { OutgoingStore } from './outgoing-store.js';

/** Кто должен: счёт, срок, частичная оплата и слова клиенту. */

const TODAY = '2027-01-13';
const invoice = (number: string, amount: number, dueOn: string | null, currency = 'KZT') => ({
  id: `od${number}`,
  number,
  amount,
  dueOn,
  currency,
});
const paid = (amount: number, currency = 'KZT', voided = false) => ({ amount, currency, voided });
const facts = (change: Partial<DebtFacts> = {}): DebtFacts => ({
  dealId: 'dl1',
  customer: 'Марат Иванов',
  title: 'Окна',
  contact: null,
  stopped: false,
  agreed: { amount: 100_000, currency: 'KZT' },
  invoices: [],
  incomes: [],
  ...change,
});

test('долг: сделка без счёта, счета вместо неё, приходы — сначала раннему сроку', () => {
  assert.equal(debtOf(facts(), TODAY)?.left, 100_000);
  assert.equal(debtOf(facts({ agreed: null }), TODAY), null, 'не договорились и счёта нет');
  assert.equal(debtOf(facts({ incomes: [paid(100_000)] }), TODAY), null);
  assert.equal(
    debtOf(facts({ incomes: [paid(30_000), paid(9_000, 'USD'), paid(50_000, 'KZT', true)] }), TODAY)
      ?.left,
    70_000,
    'другая валюта и убранная запись не платят',
  );
  const two = facts({
    invoices: [invoice('2', 70_000, '2027-01-20'), invoice('1', 30_000, '2027-01-10')],
  });
  const late = debtOf(two, TODAY)!;
  assert.deepEqual([late.left, late.overdue, late.dueOn], [100_000, 30_000, '2027-01-10']);
  assert.equal(dueText(late, TODAY), 'просрочено на 3 дня');
  const rest = debtOf({ ...two, incomes: [paid(30_000.1)] }, TODAY)!;
  assert.deepEqual([rest.left, rest.overdue, rest.dueOn], [69_999.9, 0, '2027-01-20']);
  assert.equal(dueText(rest, TODAY), 'срок 20 января');
  assert.equal(dueText({ dueOn: TODAY, overdue: 0 }, TODAY), 'срок сегодня');
  assert.deepEqual(
    sortDebts([{ ...rest, key: 'б' }, debtOf(facts(), TODAY)!, late]).map(({ key, left }) => [
      key,
      left,
    ]),
    [
      ['dl1', 100_000],
      ['dl1', 100_000],
      ['б', 69_999.9],
    ],
  );
});

test('текст клиенту: сумма и срок — из счёта, без угроз; несколько счетов — без номера', () => {
  const one = debtOf(facts({ invoices: [invoice('7', 45_000, '2027-01-10')] }), TODAY)!;
  const spaces = (text: string) => text.replace(/\s/gu, ' ');
  assert.equal(
    spaces(reminderText(one, TODAY, 'ru')),
    'Здравствуйте, Марат! Напоминаем об оплате: 45 000 ₸ по счёту № 7, срок был 10 января. Если уже оплатили, напишите нам — проверим.',
  );
  assert.match(
    spaces(reminderText(one, TODAY, 'en')),
    /^Hello, .* invoice No\. 7, due 10 January\./,
  );
  const many = debtOf(
    facts({
      customer: '<b>ТОО</b>',
      invoices: [
        invoice('1', 10_000, '2027-01-09'),
        invoice('2', 20_000, '2027-01-10'),
        invoice('3', 5_000, '2027-02-10'),
      ],
    }),
    TODAY,
  )!;
  assert.equal(
    spaces(reminderText(many, TODAY, 'ru')),
    'Здравствуйте! Напоминаем об оплате: 30 000 ₸. Если уже оплатили, напишите нам — проверим.',
  );
  for (const text of [reminderText(one, TODAY, 'ru'), reminderText(many, TODAY, 'ru')]) {
    assert.doesNotMatch(text, /суд|пен[яию]|штраф|взыска|коллект/iu);
  }
});

test('вопрос о долгах, а не запись о деньгах и не долги владельца', () => {
  for (const yes of [
    'Кто мне должен?',
    'кто нам ещё не заплатил',
    'сколько должен Марат',
    'Кто не оплатил счёт?',
    'покажи должников',
    'неоплаченные счета',
    'долги',
    'who owes me money?',
    'Кім маған қарыз?',
  ]) {
    assert.equal(asksDebts(yes), true, yes);
  }
  for (const no of [
    'кому я должен?',
    'сколько мы должны поставщику',
    'Марат должен 45 000',
    'Марат оплатил 45 000',
    'сколько заработали за неделю',
    'кто записан на завтра?',
    'клиент должен прийти завтра',
    'запомни: клиент должен внести предоплату',
  ]) {
    assert.equal(asksDebts(no), false, no);
  }
});

test('бот: список, карточка, «Оплатил» один раз, приход под оплаченной сделкой, чужое', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const now = () => Date.UTC(2027, 0, 13, 6);
  const deals = new DealStore(sql.runner, now);
  const ledger = new LedgerStore(sql.runner, now);
  const outgoing = new OutgoingStore(sql.runner, 'ключ', now);
  const reminded: string[] = [];
  const commands = new DebtCommands({
    enabledFor: (userId) => userId !== 'u-closed',
    store: () => new DebtStore(sql.runner),
    ledger: () => ledger,
    deals: () => deals,
    nudges: () => ({
      remind: async (_userId, debt) => {
        reminded.push(debt.key);
        return { html: 'текст', buttons: [] };
      },
    }),
    link: () => [],
  });
  const add = async (name: string, change: Partial<Deal>, userId = 'u-a') => {
    const at = new Date(now()).toISOString();
    const deal: Deal = {
      ...newDeal(
        userId,
        {
          at,
          agentId: null,
          conversationId: null,
          sourceKey: null,
          source: 'manual',
          title: 'Окна <a href="x">',
          name,
          contact: null,
        },
        'agreed',
        'owner',
      ),
      ...change,
    };
    assert.ok(await deals.create(deal));
    return deal;
  };
  const bill = async (dealId: string | null, amount: number, dueOn: string, userId = 'u-a') => {
    const { id } = await outgoing.add(userId, {
      kind: 'invoice',
      dealId,
      sourceKey: null,
      customer: 'ТОО <b>',
      lines: [],
      body: 'Счёт',
      amount,
      currency: 'KZT',
      words: [],
    });
    await outgoing.approve(userId, id, { day: TODAY, dueOn });
    return id;
  };
  const press = (reply: CommandReply, start: string, userId = 'u-a') => {
    const button = reply.buttons
      .flat()
      .find((item) => 'callback_data' in item && item.callback_data.startsWith(start));
    assert.ok(button && 'callback_data' in button, `нет кнопки ${start}`);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64);
    return commands.button(userId, button.callback_data.split(':').slice(2), TODAY);
  };

  assert.equal(await commands.list('u-closed', 'кто должен', TODAY), null);
  assert.match((await commands.list('u-a', 'кто должен', TODAY))!.html, /Никто не должен/);

  const marat = await add('Марат', { amount: 100_000, currency: 'KZT' });
  await add('Асель', { amount: 20_000, currency: 'KZT', stage: 'offered' });
  await add('Чужой', { amount: 999, currency: 'KZT' }, 'u-b');
  await bill(marat.id, 45_000, '2027-01-10');
  const loose = await bill(null, 5_000, '2027-01-20');
  await bill(null, 777, '2027-01-01', 'u-b');

  const list = (await commands.list('u-a', 'кто мне должен?', TODAY))!;
  assert.match(list.html, /Вам должны: 50\s000\s₸<\/b>\nПросрочено: 45\s000\s₸/u);
  assert.match(
    list.html,
    /• Марат — 45\s000\s₸, просрочено на 3 дня\n• ТОО &#60;b&#62; — 5\s000\s₸, срок 20/u,
  );
  assert.doesNotMatch(list.html, /Асель|Чужой|777/);
  const named = (await commands.list('u-a', 'сколько должен Марат?', TODAY))!;
  assert.match(named.html, /^<b>Марат — 45/);
  assert.doesNotMatch(named.html, /<a /);

  const card = (await press(list, `cm:u:o:${marat.id}`))!;
  await press(card, 'cm:u:r:');
  assert.deepEqual(reminded, [marat.id]);
  assert.match((await press(card, 'cm:u:p:', 'u-b'))!.html, /уже всё оплачено/, 'чужая сделка');
  const early = await commands.button('u-a', ['r', loose], TODAY);
  assert.match(early!.html, /напоминать рано/);

  // Пришла часть: старая кнопка не запишет прежнюю сумму.
  const part = { kind: 'income', currency: 'KZT', category: 'sales', note: null } as const;
  await ledger.add('u-a', {
    ...part,
    amount: 5_000,
    occurredOn: TODAY,
    source: 'text',
    sourceKey: 'm1',
    dealId: marat.id,
  });
  const changed = (await press(card, 'cm:u:p:'))!;
  assert.match(changed.html, /Сумма с тех пор изменилась/);
  assert.match(changed.html, /Уже оплачено: 5\s000\s₸/u);
  const [first, second] = await Promise.all([press(changed, 'cm:u:p:'), press(changed, 'cm:u:p:')]);
  assert.ok(
    [first, second].some((reply) =>
      /Приход 40\s000\s₸ · Продажи · сегодня · Марат/u.test(reply!.html),
    ),
  );
  const month = { from: '2027-01-01', to: '2027-01-31' };
  assert.equal((await ledger.list('u-a', month)).length, 2, 'два нажатия — одна запись');
  assert.match((await press(changed, 'cm:u:p:'))!.html, /уже всё оплачено/);

  // Убрали запись — долг вернулся, и записать его можно снова.
  const saved = (await ledger.list('u-a', month)).find(({ amount }) => amount === 40_000)!;
  assert.equal(saved.dealId, marat.id);
  await ledger.edit('u-a', saved.id, { voided: true });
  assert.match((await press(changed, 'cm:u:p:'))!.html, /Приход 40/);

  // Счёт без сделки.
  await commands.button('u-a', ['p', loose, '5000'], TODAY);
  assert.match((await commands.list('u-a', 'кто должен', TODAY))!.html, /Никто не должен/);

  // Сделку отметили оплаченной: долга нет, но приход можно дописать.
  const won = (await deals.edit('u-a', marat.id, { stage: 'won' })) as { deal: Deal };
  const [button] = await commands.incomeButtons({ ...won.deal, amount: 100_000 });
  assert.match(button!.text, /Записать приход 55\s000/u);
  await press({ html: '', buttons: [[button!]] }, 'cm:u:i:');
  assert.deepEqual(await commands.incomeButtons(won.deal), []);
  assert.match((await press({ html: '', buttons: [[button!]] }, 'cm:u:i:'))!.html, /уже записан/);
});

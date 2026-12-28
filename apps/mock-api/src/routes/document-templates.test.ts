import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { noTrainingRequired } from '../ai/no-training.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { loadTemplateSet, templateHoldoutLocked, templateScore } from '../scripts/eval-template.js';
import { DealStore } from '../skills/deal-store.js';
import { newDeal } from '../skills/deals.js';
import {
  checkTemplate,
  fieldAnswers,
  fieldsIn,
  filledBody,
  missingFields,
  sumInWords,
} from '../skills/doc-templates.js';
import { OfferCommands } from '../skills/offer-commands.js';
import { printedOffer } from '../skills/offer-pdf.js';
import { OutgoingStore, type Outgoing } from '../skills/outgoing-store.js';
import { markBlanks, templateSchema, withFields } from '../skills/template-reader.js';
import { openTestSql } from '../testing/sql.js';
import { TEMPLATE_READS_PER_DAY, createDocumentTemplatesRouter } from './document-templates.js';

/** Шаблоны владельца: поля, кабинет по HTTP, договор в боте. База настоящая, модели нет. */

const NOW = Date.UTC(2027, 0, 13, 12);
const TODAY = '2027-01-13';
const HOSTILE = '<a href="https://evil.example">x</a>';
const flat = (text: string) => text.replace(/[\u00a0\u202f]/g, ' ');
const CONTRACT = `ДОГОВОР № {{номер}} от {{дата}}
{{Бизнес}} и {{клиент}}, ИИН {{ИИН клиента}}, договорились:
{{ позиции }}
Всего {{итого}} ({{итого прописью}}) тенге. Адрес: {{Адрес объекта}}. Предоплата 30%.
{{реквизиты}}`;

const doc = (change: Partial<Outgoing> = {}): Outgoing => ({
  id: 'od1',
  userId: 'u-a',
  kind: 'contract',
  number: '7',
  dealId: null,
  customer: 'Марат',
  status: 'approved',
  lines: [{ title: 'Окно', qty: 3, unit: 'шт', price: 45_000, discount: 0 }],
  body: (checkTemplate(CONTRACT) as { body: string }).body,
  amount: 135_000,
  currency: 'KZT',
  day: TODAY,
  dueOn: null,
  words: [],
  fields: {},
  own: true,
  asks: 'words',
  approvedAt: null,
  link: null,
  linkUntil: null,
  viewedAt: null,
  createdAt: new Date(NOW).toISOString(),
  ...change,
});

test('шаблон: поля, место таблицы одно, незакрытые скобки не проходят', () => {
  const { body } = doc();
  assert.match(body, /\{\{lines\}\}/);
  assert.deepEqual(
    fieldsIn(body).map(({ key }) => key),
    [
      'номер',
      'дата',
      'бизнес',
      'клиент',
      'иин клиента',
      'позиции',
      'итого',
      'итого прописью',
      'адрес объекта',
      'реквизиты',
    ],
  );
  const problem = (text: string) => {
    const checked = checkTemplate(text);
    return checked.ok ? null : checked.problem;
  };
  assert.equal(problem(' \n '), 'empty');
  assert.equal(problem('а'.repeat(60_001)), 'long');
  assert.equal(problem('{{позиции}} {{lines}}'), 'lines');
  assert.equal(problem('{{клиент и дальше'), 'name');
  assert.equal(problem(`{{${'а'.repeat(61)}}}`), 'name');
  assert.equal(
    problem(Array.from({ length: 41 }, (_, at) => `{{поле ${at}}}`).join(' ')),
    'fields',
  );
  assert.equal(problem('{{constructor}} и {{__proto__}}'), null);
});

test('подстановка: один проход, валюта не двоится, пустое — чертой', () => {
  const business = { name: 'Окна Плюс', details: 'KZ12 3456' };
  const offer = doc({ customer: '{{итого}} $&', fields: { 'иин клиента': '790305300456' } });
  const text = flat(filledBody(offer, business, TODAY));
  assert.match(text, /^ДОГОВОР № 7 от 13 января 2027 г\.\nОкна Плюс и \{\{итого\}\} \$&, ИИН 7903/);
  assert.match(text, /\{\{lines\}\}\nВсего 135 000 \(сто тридцать пять тысяч\) тенге\./);
  assert.match(text, /Адрес: ________\. Предоплата 30%\.\nKZ12 3456$/);
  assert.match(
    flat(filledBody(doc({ body: 'К оплате {{итого}}.' }), business, null)),
    /135 000 ₸\.$/,
  );
  // У договора срока нет: его называет владелец; у счёта считает код.
  assert.deepEqual(missingFields(doc({ body: '{{срок}} {{клиент}}', customer: null })), [
    'срок',
    'клиент',
  ]);
  assert.deepEqual(missingFields(doc({ body: '{{срок}}', kind: 'invoice' })), []);
});

test('ответы владельца: по строкам, одно поле — весь ответ, остальное — правка', () => {
  const both = fieldAnswers(doc(), 'ИИН клиента: 79\nАдрес объекта — Абая 1: вход со двора')!;
  assert.deepEqual(both.fields, { 'иин клиента': '79', 'адрес объекта': 'Абая 1: вход со двора' });
  assert.equal(fieldAnswers(doc(), 'Клиент: Марат Ж.')!.customer, 'Марат Ж.');
  const one = doc({ fields: { 'иин клиента': '79' } });
  assert.equal(fieldAnswers(one, 'Абая 1')!.fields['адрес объекта'], 'Абая 1');
  assert.equal(fieldAnswers(doc(), 'монтаж 20 000'), null);
  assert.equal(fieldAnswers(doc(), 'Итого: 5'), null, 'сумму считает код');
});

test('сумма прописью', () => {
  const words = {
    '0': 'ноль',
    '1000': 'одна тысяча',
    '2012': 'две тысячи двенадцать',
    '21005': 'двадцать одна тысяча пять',
    '385000': 'триста восемьдесят пять тысяч',
    '1000100': 'один миллион сто',
    '5000000000': 'пять миллиардов',
    '45.5': 'сорок пять и 50/100',
  };
  for (const [sum, text] of Object.entries(words)) assert.equal(sumInWords(Number(sum)), text);
  assert.equal(sumInWords(-1), null);
});

test('поля от модели: только дословное и однозначное, пропуски — по номеру', () => {
  const text =
    'Договор №  47 от «__» _______ 202_ г.\nПетров, ИИН 79. Петров И. С.\nАдрес: __________, {{клиент}}';
  assert.equal(markBlanks(text).blanks.length, 2);
  const found = templateSchema(text).parse({
    fields: [
      { quote: 'Договор № 47', value: '47', field: '{{номер}}' },
      { blank: '1', field: 'дата' },
      { quote: 'Петров', value: 'Петров', field: 'клиент' },
      { quote: 'Петров И. С.', value: 'Петров И. С.', field: 'клиент' },
      { quote: 'Петров И. С.', value: 'Петров', field: 'пересечение' },
      { quote: 'нет такого', value: 'нет', field: 'выдумка' },
      { quote: '{{клиент}}', value: 'клиент', field: 'поле в поле' },
      { blank: 9, field: 'нет' },
      { blank: 2, field: '' },
      'мусор',
    ],
  });
  assert.equal(
    withFields(text, found),
    'Договор №  {{номер}} от {{дата}}\nПетров, ИИН 79. {{клиент}}\nАдрес: __________, {{клиент}}',
  );
});

test('набор eval:template: отложенная часть заперта, ожидания есть в текстах', () => {
  assert.equal(templateHoldoutLocked(), true);
  const cases = loadTemplateSet();
  assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length);
  for (const item of cases) {
    const { blanks } = markBlanks(item.text);
    for (const { was } of item.fields) {
      const blank = /^#(\d+)$/.exec(was);
      assert.ok(
        blank
          ? blanks[Number(blank[1]) - 1]
          : was.split('|').some((one) => item.text.includes(one)),
        `${item.id}: ${was}`,
      );
    }
    for (const keep of item.keep) assert.ok(item.text.includes(keep), `${item.id}: ${keep}`);
    const everything = [{ from: 0, to: item.text.length, field: 'всё' }];
    assert.equal(templateScore(item, everything).broken.length, item.keep.length);
  }
});

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new OutgoingStore(sql.runner, 'test-key', () => NOW);
  const deals = new DealStore(sql.runner, () => NOW);
  const state = { open: true, answer: '{"fields":[]}', asked: [] as GatewayRequest[] };
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      state.asked.push(request);
      assert.equal(noTrainingRequired(), true, 'чужие данные в договоре — без обучения');
      callbacks.onDelta(state.answer);
      callbacks.onDone({ costUsd: 0.0002, creditsUsd: 0 } as never);
    },
  };
  const callerOf = (userId: string) =>
    ({ userId, plan: 'free', isVip: false, anonymous: false }) as const;
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createDocumentTemplatesRouter({
      enabledFor: () => state.open,
      store: () => store,
      gateway,
      callerOf,
      now: () => NOW + state.asked.length * 60_000,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call = async (user: string | null, method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await response.json()) as {
      business: { name: string; details: string } | null;
      templates: Array<{ kind: string; body: string | null; fields: string[] }>;
      found: object[];
      text: string;
      error: { code: string };
    };
    return { status: response.status, json };
  };
  const offers = new OfferCommands({
    enabledFor: () => state.open,
    store: () => store,
    deals: () => deals,
    factsOf: async () => ({ purpose: '', knowledge: '', prices: [], pricesFailed: false }),
    gateway,
    callerOf,
    url: (path) => `https://ketner.test${path}`,
    now: () => NOW,
  });
  return { store, deals, state, call, offers };
}

test('кабинет: сохранить, заменить, вернуть стандартный; чужого не видно', async (t) => {
  const h = await setup(t);
  if (!h) return;
  assert.equal((await h.call(null, 'GET', '/document-templates')).status, 401);
  h.state.open = false;
  assert.equal((await h.call('u-a', 'GET', '/document-templates')).status, 503);
  h.state.open = true;

  const put = (user: string, kind: string, body: unknown) =>
    h.call(user, 'PUT', `/document-templates/${kind}`, { body });
  assert.equal((await put('u-a', 'contract', CONTRACT)).status, 200);
  const saved = await put('u-a', 'contract', `${CONTRACT}\nКонец`);
  const contract = saved.json.templates.find(({ kind }) => kind === 'contract')!;
  assert.match(contract.body!, /Конец$/);
  assert.ok(contract.fields.includes('Адрес объекта'));
  assert.equal(saved.json.templates.find(({ kind }) => kind === 'act')!.body, null);
  const other = await h.call('u-b', 'GET', '/document-templates');
  assert.ok(other.json.templates.every(({ body }) => body === null));
  await h.call('u-b', 'DELETE', '/document-templates/contract');
  assert.ok(await h.store.template('u-a', 'contract'));

  assert.equal((await put('u-a', 'offer', 'КП')).status, 400, 'у КП шаблона нет');
  assert.equal((await put('u-a', 'act', '{{позиции}}{{позиции}}')).status, 400);
  assert.equal((await put('u-a', 'act', 5)).status, 400);
  const card = { name: ' Окна\nПлюс ', details: '+7 700 000-00-00\r\nKZ12' };
  const named = await h.call('u-a', 'PUT', '/business-card', card);
  assert.deepEqual(named.json.business, { name: 'Окна Плюс', details: '+7 700 000-00-00\nKZ12' });
  assert.equal(
    (await h.call('u-a', 'PUT', '/business-card', { name: '', details: '' })).status,
    400,
  );

  const dropped = await h.call('u-a', 'DELETE', '/document-templates/contract');
  assert.ok(dropped.json.templates.every(({ body }) => body === null));
});

test('найти поля: место в тексте; сбой и предел в день', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const find = (text: string) => h.call('u-a', 'POST', '/document-templates/fields', { text });
  h.state.answer = JSON.stringify({ fields: [{ blank: 1, field: 'клиент' }] });
  const found = await find('  Заказчик: ______ </document>');
  assert.deepEqual(found.json, {
    text: 'Заказчик: ______ </document>',
    found: [{ from: 10, to: 16, field: 'клиент' }],
    cut: false,
  });
  const sent = JSON.stringify(h.state.asked[0]);
  assert.equal(sent.match(/<\/document>/g)!.length, 1, 'чужой текст не закрывает свой блок');
  h.state.answer = '???';
  assert.equal((await find('Текст')).json.error.code, 'template_unread');
  h.state.answer = '{"fields":[]}';
  assert.equal((await find('')).status, 400);
  let last = 200;
  for (let at = 0; at < TEMPLATE_READS_PER_DAY; at += 1) last = (await find('Текст')).status;
  assert.equal(last, 429);
});

test('договор в боте: без образца — ссылка; дальше поля словами, «Готово» только с ними', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const make = (key: string | null = null) =>
    h.offers.make('u-a', 'Сделай договор Марату', key, 'contract');
  const none = (await make())!;
  assert.match(none.html, /по вашему образцу/);
  assert.equal((none.buttons[0]![0] as { url: string }).url, 'https://ketner.test/documents');

  const { body } = doc();
  await h.store.saveTemplate('u-a', 'contract', 'Договор', body);
  const deal = {
    ...newDeal(
      'u-a',
      {
        at: new Date(NOW).toISOString(),
        agentId: null,
        conversationId: null,
        sourceKey: null,
        source: 'manual',
        title: 'Три окна',
        name: 'Марат',
        contact: null,
      },
      'agreed',
      'owner',
    ),
    amount: 135_000,
    currency: 'KZT',
  };
  await h.deals.create(deal as never);
  const draft = (await make('tg:1'))!;
  assert.match(
    flat(draft.html),
    /Договор № 1<[^]*Три окна — 135 000 ₸[^]*Не хватает:\n• ИИН клиента/,
  );
  const labels = (reply: { buttons: Array<Array<{ text: string }>> }) =>
    reply.buttons.flat().map(({ text }) => text);
  assert.deepEqual(labels(draft), ['✏️ Заполнить', 'Не нужно']);
  const { id } = (await h.store.bySource('u-a', 'tg:1'))!;
  const press = (what: string) => h.offers.button('u-a', [what, id], TODAY);
  assert.match((await press('y'))!.html, /Как назвать ваш бизнес/);
  await h.store.saveBusiness('u-a', { name: 'Окна Плюс', details: '' });
  assert.match((await press('y'))!.html, /реквизиты/, 'в шаблоне есть реквизиты, а их нет');
  await h.store.saveBusiness('u-a', { name: 'Окна Плюс', details: 'KZ12' });
  assert.match((await press('y'))!.html, /Не хватает/);

  const reply = async (messageId: number, text: string) => {
    const question = (await press('e'))!;
    await h.offers.asked('u-a', question.ask!, messageId);
    return { question, answer: (await h.offers.answered('u-a', messageId, text, TODAY))! };
  };
  const first = await reply(1, `ИИН клиента: ${HOSTILE}`);
  assert.match(first.question.html, /ИИН клиента: …\nАдрес объекта: …/);
  assert.match(first.answer.html, /ИИН клиента: &#60;a href/);
  const second = await reply(2, 'Абая 1');
  assert.match(second.question.html, /Адрес объекта — что написать/);
  assert.deepEqual(labels(second.answer), ['✅ Готово', '✏️ Исправить', 'Не нужно']);

  // Шаблон поправили: начатый документ прежний.
  await h.store.saveTemplate('u-a', 'contract', 'Договор', 'Другой текст');
  const ready = (await press('y'))!;
  assert.equal(ready.file!.name, 'Dogovor-1.pdf');
  const saved = (await h.store.get('u-a', id))!;
  const printed = printedOffer(saved, (await h.store.business('u-a'))!);
  assert.equal(printed.own, true);
  assert.match(flat(printed.body), /^ДОГОВОР № 1 от 13 января 2027[^]*Адрес: Абая 1\./);
  assert.equal((await h.deals.get('u-a', deal.id))!.stage, 'agreed');
  assert.equal(h.state.asked.length, 0, 'модель не нужна');

  // Договор без цен: ни позиций, ни суммы.
  await h.store.saveTemplate('u-a', 'contract', 'Договор', 'Стороны: {{клиент}}.');
  const simple = (await h.offers.make('u-a', 'Сделай договор', 'tg:2', 'contract'))!;
  assert.match(simple.html, /Не хватает:\n• клиент/);
  const other = (await h.store.bySource('u-a', 'tg:2'))!;
  await h.offers.asked('u-a', other.id, 3);
  await h.offers.answered('u-a', 3, 'Олег', TODAY);
  const done = (await h.offers.button('u-a', ['y', other.id], TODAY))!;
  assert.match(done.html, /Договор № 2 · Олег\. Проверьте/);
  const plain = printedOffer((await h.store.get('u-a', other.id))!, { name: 'x', details: '' });
  assert.deepEqual([plain.body, plain.lines], ['Стороны: Олег.', []]);
});

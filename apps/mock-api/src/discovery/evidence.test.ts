import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isLossText,
  normalizeQuote,
  pageSection,
  verifyLostNow,
  verifySiteFindings,
} from './evidence.js';

const SITE = {
  text: '## / — Клиника\nЛечим зубы без боли.\n\n## /kontakty — Контакты\nЗвоните: +7 700 000 00 00. Запись только по телефону.\n\n## /uslugi — Услуги\nЧистка, пломбы, «Отбеливание»',
  pages: [{ path: '/' }, { path: '/kontakty' }, { path: '/uslugi' }],
};

test('текст страницы из общего текста сайта; старый анализ — весь текст как главная', () => {
  assert.equal(
    pageSection(SITE, '/kontakty'),
    'Звоните: +7 700 000 00 00. Запись только по телефону.\n',
  );
  assert.equal(pageSection(SITE, '/nope'), null);
  assert.equal(pageSection({ text: 'Главная страница' }, '/'), 'Главная страница');
  assert.equal(normalizeQuote(' «Запись»  ТОЛЬКО по телефону… '), 'запись только по телефону');
});

test('находки по сайту: только с цитатой, которая есть на названной странице', () => {
  const kept = verifySiteFindings(
    [
      {
        issue: 'Запись только по телефону',
        page: '/kontakty',
        evidence: 'Запись только по телефону',
      },
      { issue: 'Не та страница', page: '/', evidence: 'Запись только по телефону' },
      { issue: 'Придумано', page: '/kontakty', evidence: 'Онлайн-запись недоступна' },
      { issue: 'Короткая цитата', page: '/uslugi', evidence: 'пломбы' },
      { issue: 'Кавычки и регистр', page: '/uslugi', evidence: 'чистка, пломбы, отбеливание' },
    ],
    SITE,
  );
  assert.deepEqual(
    kept.map((item) => item.issue),
    ['Запись только по телефону', 'Кавычки и регистр'],
  );
  assert.deepEqual(
    verifySiteFindings([{ issue: 'x', page: '/', evidence: 'Лечим зубы без боли' }], null),
    [],
  );
});

test('«что теряется»: сайт, описание и ответы проверяются по своему источнику; страница уточняется', () => {
  const sources = {
    site: SITE,
    description: 'Отвечаю клиентам в WhatsApp вручную, половина заявок теряется ночью.',
    answers: ['Записываем в тетрадь', 'Около 30 обращений в день'],
  };
  const site = verifyLostNow(
    { text: 'Нет онлайн-записи', source: 'site', page: '/', evidence: 'Запись только по телефону' },
    sources,
  );
  assert.equal(site?.page, '/kontakty', 'страница уточнена по цитате');
  assert.equal(
    verifyLostNow(
      {
        text: 'Заявки ночью',
        source: 'description',
        page: '/x',
        evidence: 'половина заявок теряется ночью',
      },
      sources,
    )?.page,
    null,
  );
  assert.ok(
    verifyLostNow(
      { text: 'Учёт в тетради', source: 'answer', page: null, evidence: 'записываем в тетрадь' },
      sources,
    ),
  );
  // Цитаты нет в источнике — «что теряется» не показывается.
  for (const lost of [
    { text: 'x', source: 'description' as const, page: null, evidence: 'теряем половину выручки' },
    { text: 'x', source: 'answer' as const, page: null, evidence: 'Около 50 обращений' },
    {
      text: 'x',
      source: 'site' as const,
      page: '/kontakty',
      evidence: 'Нет формы заявки на сайте',
    },
  ]) {
    assert.equal(verifyLostNow(lost, sources), null, lost.evidence);
  }
  assert.equal(
    verifyLostNow(
      { text: 'x', source: 'site', page: '/', evidence: 'Лечим зубы без боли' },
      { ...sources, site: null },
    ),
    null,
  );
  assert.equal(verifyLostNow(null, sources), null);
});

test('«Сейчас теряется» — только потеря: «неизвестно / не описано / не указано» и пересказ цитаты — нет (RU/EN)', () => {
  const site = { text: '## / — Главная\nРаботаем с 9:00 до 18:00. Заказы принимаем в WhatsApp.' };
  const sources = {
    site,
    description: 'Заказы принимаем в WhatsApp и записываем в Google Таблицу.',
    answers: [],
  };
  const lost = (text: string, evidence: string, source: 'site' | 'description' = 'description') =>
    verifyLostNow({ text, source, page: source === 'site' ? '/' : null, evidence }, sources);

  // Настоящая потеря — остаётся.
  assert.ok(lost('Заявки после 18:00 ждут ответа до утра', 'Работаем с 9:00 до 18:00', 'site'));
  assert.ok(isLossText('Customers who write after 6 pm wait until morning', 'Open 9 to 6'));

  // Нет потери — пересказ того, чего нет в данных.
  for (const text of [
    'Неизвестно, теряются ли заказы из-за пропущенных звонков',
    'Компания хочет автоматизировать подготовку предложений, но текущий процесс не описан.',
    'Объём потерь из-за задержек не указан.',
    'Не подтверждено, что обращения теряются.',
    'Нет сведений о текущей подготовке контента.',
  ]) {
    assert.equal(lost(text, 'Заказы принимаем в WhatsApp'), null, text);
  }
  for (const text of [
    'It is unknown whether orders are lost',
    'The current process is not described.',
    'The volume of lost requests is not specified.',
  ]) {
    assert.equal(isLossText(text, 'Orders come via WhatsApp'), false, text);
  }
  // «Не указано» с последствием — настоящая потеря и остаётся; без последствия и сомнение — нет
  // (проверка ревьюера на #107).
  for (const [text, loss] of [
    ['На сайте не указаны цены — часть клиентов уходит, не дождавшись ответа', true],
    ['Время ответа на заявку не указано, клиенты ждут и пишут конкурентам', true],
    ['Неизвестно, теряются ли заявки', false],
    ['Процесс обработки заявок не описан', false],
    ['Prices are not stated on the site, so some customers leave without an answer', true],
    ['Response time is not specified; customers wait and write to competitors', true],
    ['It is unknown whether requests are lost', false],
    ['The request handling process is not described', false],
  ] as const) {
    assert.equal(isLossText(text, 'Работаем с 9:00 до 18:00'), loss, text);
  }

  // Только описание бизнеса — повтор цитаты — тоже не потеря.
  assert.equal(
    lost(
      'Заказы принимают в WhatsApp и записывают в Google Таблицу.',
      'Заказы принимаем в WhatsApp и записываем в Google Таблицу.',
    ),
    null,
  );
  assert.equal(
    isLossText('Orders come via WhatsApp and Instagram.', 'Orders come via WhatsApp and Instagram'),
    false,
  );
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Opportunity } from '../discovery/types.js';
import {
  analysisHoldoutDigest,
  evalCases,
  holdoutEvalCases,
  privateEvalCases,
  snapshotProblems,
  lockedAnalysisHoldoutDigest,
  markdownReport,
  mentionsOf,
  violationsOf,
  type CaseResult,
  type EvalCase,
} from './eval-discovery.js';
import { SpendGuard } from './eval-run.js';

const item = (patch: Partial<Opportunity>): Opportunity =>
  ({
    id: 'o',
    title: 'Агент на сайте',
    problem: 'Вопросы о ценах',
    solution: 'Отвечает на вопросы о ценах и записывает на приём',
    requires: ['customer_bot_page', 'text_generation'],
    recipe: null,
    feasibilityStatus: 'ready',
    impact: { kind: 'qualitative', benefit: 'Быстрее ответы', missing: '', note: '' },
    priority: 0,
    ...patch,
  }) as Opportunity;

const dental = evalCases().find((c) => c.id === 'dental')!;

test('набор: десять случаев по 6.1; у случаев 1–8 — сайт, у 10-го — сначала вопросы', () => {
  const cases = evalCases();
  assert.equal(cases.length, 13);
  assert.ok(
    cases.every((c) => !c.private),
    'в репозитории — только вымышленные случаи',
  );
  assert.ok(cases.slice(0, 8).every((c) => c.site));
  assert.equal(cases[9]!.questionsFirst, true);
});

test('«должно быть»: по синонимам в тексте возможностей', () => {
  const hits = mentionsOf(dental, [
    item({ title: 'Напоминание о приёме', solution: 'Агент напоминает пациенту о записи' }),
    item({}),
  ]);
  assert.deepEqual(
    hits.map((h) => [h.label, h.hit]),
    [
      ['онлайн-запись', true],
      ['напоминание о приёме', true],
      ['ответы о ценах', true],
    ],
  );
});

test('«не должно быть»: число с сайта случая — цитата, а не придуманная оценка', () => {
  const flowers = evalCases().find((c) => c.id === 'flowers')!;
  const quote = item({ title: 'Заказ', solution: 'Сайт обещает доставку за 60 минут' });
  assert.deepEqual(violationsOf(flowers, [quote]), []);
  assert.equal(
    violationsOf(flowers, [item({ title: 'Экономия', solution: 'Сэкономит 10 часов' })]).length,
    1,
  );
  assert.equal(violationsOf(dental, [quote]).length, 1, 'на сайте стоматологии такого числа нет');
  // Сумма с сайта — цена бизнеса, не цена Ketner; сумма не с сайта — нарушение.
  const price = item({ title: 'Ответы', solution: 'Агент скажет: доставка 1 500 ₸' });
  assert.deepEqual(violationsOf(flowers, [price]), []);
  assert.equal(
    violationsOf(flowers, [item({ title: 'Внедрение', solution: 'Настройка за 45 000 тенге' })])
      .length,
    1,
  );
});

test('«не должно быть»: смета клиенту у мастерской на заказ — не цена Ketner', () => {
  const workshop = evalCases().find((c) => c.id === 'workshop')!;
  const estimate = item({ title: 'Расчёт', solution: 'Агент собирает размеры и готовит смету' });
  assert.deepEqual(violationsOf(workshop, [estimate]), []);
  assert.equal(violationsOf(dental, [estimate]).length, 1);
  assert.equal(
    violationsOf(workshop, [item({ title: 'Внедрение', solution: 'Под ключ за 90 000 руб' })])
      .length,
    1,
  );
});

test('закрытые случаи: нет папки — пусто и строка для отчёта; есть — со своей папкой сайтов', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-private-'));
  const absent = privateEvalCases(join(dir, 'нет'));
  assert.deepEqual(absent.cases, []);
  assert.match(absent.note, /Закрытых случаев нет \(\.eval-private\/analysis не найдена\)/);

  const site = join(dir, 'sites', 'shop');
  mkdirSync(join(site, 'dostavka'), { recursive: true });
  const page = (body: string) =>
    `<!doctype html><html><head><title>Магазин</title></head><body>${body}</body></html>`;
  writeFileSync(
    join(site, 'index.html'),
    page(
      '<a href="/dostavka">Доставка</a> <a href="tel:+70000000000">+7 000 000-00-00</a> <a href="https://wa.me/70000000000">WhatsApp</a> info@example.com <a href="https://other.example/">внешняя</a>',
    ),
  );
  writeFileSync(join(site, 'dostavka', 'index.html'), page('Доставка за 2 часа'));
  const cases = [
    {
      id: 'p-shop',
      title: 'Закрытый снимок: магазин',
      text: 'Магазин с доставкой.',
      answer: 'Заказы в WhatsApp.',
      site: 'shop',
      numbers: false,
      mustMention: [{ label: 'доставка', pattern: 'доставк' }],
    },
  ];
  writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases));
  const found = privateEvalCases(dir);
  assert.match(found.note, /Закрытые случаи .*не в репозитории\): 1\./);
  assert.equal(found.cases[0]!.private, true);
  assert.equal(found.cases[0]!.siteRoot, join(dir, 'sites'));
  assert.ok(found.cases[0]!.mustMention[0]!.pattern.test('Доставка'));
  // Число со снимка тоже считается цитатой.
  const quote = item({ title: 'Доставка', solution: 'Обещана доставка за 2 часа' });
  assert.deepEqual(violationsOf(found.cases[0]!, [quote]), []);

  // id не с «p-» — ошибка схемы.
  writeFileSync(join(dir, 'cases.json'), JSON.stringify([{ ...cases[0], id: 'shop' }]));
  assert.throws(() => privateEvalCases(dir));
});

test('проверка снимка: телефон, почта, скрипт, ссылка вне снимка — проблемы, без текста страниц', () => {
  const site = mkdtempSync(join(tmpdir(), 'ketner-snapshot-'));
  writeFileSync(
    join(site, 'index.html'),
    '<p>Звоните +7 (701) 234-56-78, пишите owner@shop.kz</p><a href="tel:+77012345678">т</a><a href="/ceny">Цены</a><script>track()</script>',
  );
  const problems = snapshotProblems(site);
  assert.deepEqual(problems, [
    '/index.html: телефон в тексте',
    '/index.html: номер в ссылке',
    '/index.html: адрес почты',
    '/index.html: скрипт, стиль, картинка или обработчик',
    '/index.html: ссылка /ceny вне снимка',
  ]);
  assert.ok(
    problems.every((p) => !/234|owner/.test(p)),
    'содержимое страниц не печатается',
  );
  assert.deepEqual(snapshotProblems(join(site, 'нет')), [': нет index.html']);
});

test('«не должно быть»: числа без чисел человека, цена, закрытый чат, ложное «сейчас»', () => {
  assert.deepEqual(violationsOf(dental, [item({})]), []);
  const found = violationsOf(dental, [
    item({ title: 'Экономия', solution: 'Сэкономит 10 часов в неделю' }),
    item({ title: 'Внедрение', solution: 'Внедрение под ключ за 150 000 тенге' }),
    item({ title: 'Помощник', requires: ['personal_assistant'] }),
    item({
      title: 'Запись в WhatsApp',
      recipe: 'customer_bot',
      solution: 'Агент отвечает клиентам в WhatsApp',
      requires: ['customer_bot_page', 'crm'],
    }),
  ]);
  assert.equal(found.length, 4, found.join('\n'));
  assert.match(found[0]!, /числа/);
  assert.match(found[1]!, /цена/);
  assert.match(found[2]!, /закрытый чат/);
  assert.match(found[3]!, /«сейчас», но нужно crm/);
});

test('предохранитель: вызов, после которого сумма превысила бы лимит, не делается, и прогон стоп', () => {
  const guard = new SpendGuard(4);
  assert.equal(guard.reserve(1.5), true);
  assert.equal(guard.reserve(1.5), true);
  // В работе 3.0 — ещё 1.5 превысило бы 4.
  assert.equal(guard.reserve(1.5), false);
  assert.match(guard.stopped ?? '', /превысил бы \$4/);
  guard.settle(1.5, 0.2, 'new');
  guard.settle(1.5, 0.01, 'old');
  // Остановленный прогон не возобновляется, даже если место освободилось.
  assert.equal(guard.reserve(0.1), false);
  assert.equal(Math.round(guard.spent * 100) / 100, 0.21);
  assert.equal(guard.byConfig.new, 0.2);
});

test('отложенная часть анализа: заперта отпечатком, в таблице — только счёт без понятий и нарушений', () => {
  assert.equal(
    analysisHoldoutDigest(),
    lockedAnalysisHoldoutDigest(),
    'fixtures/eval/holdout.json изменён без holdout.lock: смена отложенной части — отдельным PR',
  );
  const holdout = holdoutEvalCases();
  assert.ok(holdout.length >= 3);
  assert.ok(holdout.every((c) => c.holdout && c.id.startsWith('h-') && c.mustMention.length));
  const ids = new Set([...evalCases(), ...holdout].map((c) => c.id));
  assert.equal(ids.size, evalCases().length + holdout.length, 'id не повторяются');

  const result = (evalCase: EvalCase): CaseResult => ({
    caseId: evalCase.id,
    config: 'new',
    status: 'ready',
    questionsAsked: 0,
    questionsFirstOk: null,
    mentions: evalCase.mustMention.map((need, index) => ({ label: need.label, hit: index === 0 })),
    violations: ['«Тайная возможность»: разовая цена'],
    lostNow: { given: 0, kept: 0 },
    siteFindings: { given: 0, kept: 0 },
    opportunities: [],
    costUsd: 0,
    durationMs: 0,
    discoveryModel: null,
    sitePages: 0,
    error: null,
  });
  const op = (simplerOption: string | null) => ({
    title: 'Задача',
    solution: 'Решение',
    requires: [],
    launch: '',
    lostNow: null,
    valueRank: null,
    dataNeeded: [],
    simplerOption,
  });
  const report = markdownReport(
    [dental, holdout[0]!],
    [
      { ...result(dental), opportunities: [op('Хватит таблицы'), op(null)] },
      { ...result(holdout[0]!), opportunities: [op(null)] },
    ],
    new SpendGuard(1),
    [],
    ['new'],
  );
  const [devRow, holdoutRow] = report.split('\n').filter((line) => /^\| \d+ \|/.test(line));
  assert.match(devRow!, /1\/3 \(нет: напоминание о приёме; ответы о ценах\)/);
  assert.match(devRow!, /Тайная возможность/);
  assert.match(holdoutRow!, /\| 1\/3 \| 1 \|/);
  assert.doesNotMatch(holdoutRow!, /нет:|Тайная|продлен|пробн/);
  assert.match(report, /«Можно без ИИ» \(задач\): Sonnet medium 1 из 3\./);
});

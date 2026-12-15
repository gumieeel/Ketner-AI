import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Opportunity } from '../discovery/types.js';
import {
  analysisHoldoutDigest,
  evalCases,
  holdoutEvalCases,
  lockedAnalysisHoldoutDigest,
  markdownReport,
  mentionsOf,
  SpendGuard,
  violationsOf,
  type CaseResult,
  type EvalCase,
} from './eval-discovery.js';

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

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../discovery/fixtures/eval');
const dental = evalCases().find((c) => c.id === 'dental')!;

test('набор: десять случаев по 6.1; у случаев 1–8 — сайт, у 10-го — сначала вопросы', () => {
  const cases = evalCases();
  assert.equal(cases.length, 13);
  assert.ok(cases.slice(0, 8).every((c) => c.site));
  assert.equal(cases[9]!.questionsFirst, true);
});

test('снимки настоящих сайтов: есть страницы, ссылки внутри снимка, без телефонов и почты', () => {
  const real = evalCases().filter((c) => c.id.startsWith('real-'));
  assert.equal(real.length, 3);
  const pages = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? pages(join(dir, entry.name))
        : entry.name === 'index.html'
          ? [join(dir, entry.name)]
          : [],
    );
  for (const evalCase of real) {
    assert.equal(evalCase.site, evalCase.id);
    const root = join(FIXTURES, evalCase.site!);
    const files = pages(root);
    assert.ok(files.length >= 2, `${evalCase.id}: главная и хотя бы одна страница`);
    for (const file of files) {
      const html = readFileSync(file, 'utf8');
      const text = html.replace(/<[^>]+>/g, ' ').replaceAll('+7 000 000-00-00', ' ');
      // Телефоны и номера мессенджеров — только заглушки, почта — только example.com.
      assert.doesNotMatch(
        text,
        /(?<!\d)(\+?\s?[78])[\s-]*\(?\d{3}\)?[\s-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/,
        file,
      );
      for (const phone of html.match(/tel:[^"]*|wa\.me\/\d+/g) ?? []) {
        assert.match(phone, /^(tel:\+70000000000|wa\.me\/70000000000)$/, file);
      }
      for (const email of html.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []) {
        assert.equal(email, 'info@example.com', file);
      }
      assert.doesNotMatch(html, /<script(?![^>]*src=)|<style|<img|on\w+=/i, file);
      // Внутренние ссылки — только на страницы снимка (иначе локально 404 и ложная находка).
      for (const [, href] of html.matchAll(/href="(\/[^"#?]*)/g)) {
        const path = href!.replace(/\/$/, '');
        assert.ok(existsSync(join(root, path, 'index.html')), `${file}: ${href}`);
      }
    }
  }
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
  const flowers = evalCases().find((c) => c.id === 'real-flowers')!;
  const quote = item({ title: 'Заказ', solution: 'Сайт обещает доставку за 45 минут' });
  assert.deepEqual(violationsOf(flowers, [quote]), []);
  assert.equal(
    violationsOf(flowers, [item({ title: 'Экономия', solution: 'Сэкономит 10 часов' })]).length,
    1,
  );
  assert.equal(violationsOf(dental, [quote]).length, 1, 'на сайте стоматологии такого числа нет');
});

test('«не должно быть»: смета клиенту у мастерской на заказ — не цена Ketner', () => {
  const metal = evalCases().find((c) => c.id === 'real-metal')!;
  const estimate = item({ title: 'Расчёт', solution: 'Агент собирает размеры и готовит смету' });
  assert.deepEqual(violationsOf(metal, [estimate]), []);
  assert.equal(violationsOf(dental, [estimate]).length, 1);
  assert.equal(
    violationsOf(metal, [item({ title: 'Внедрение', solution: 'Под ключ за 90 000 руб' })]).length,
    1,
  );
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
  const report = markdownReport(
    [dental, holdout[0]!],
    [result(dental), result(holdout[0]!)],
    new SpendGuard(1),
    [],
    ['new'],
  );
  const [devRow, holdoutRow] = report.split('\n').filter((line) => /^\| \d+ \|/.test(line));
  assert.match(devRow!, /1\/3 \(нет: напоминание о приёме; ответы о ценах\)/);
  assert.match(devRow!, /Тайная возможность/);
  assert.match(holdoutRow!, /\| 1\/3 \| 1 \|/);
  assert.doesNotMatch(holdoutRow!, /нет:|Тайная|продлен|пробн/);
});

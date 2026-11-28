import assert from 'node:assert/strict';
import test from 'node:test';
import type { Opportunity } from '../discovery/types.js';
import { evalCases, mentionsOf, SpendGuard, violationsOf } from './eval-discovery.js';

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
  assert.equal(cases.length, 10);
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

/** Предел скидки (docs/SKILLS_V4.md, 2.3): что код пропускает, что отдаёт владельцу, правило словами. */

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBotInstructions } from './bot-prompt.js';
import {
  breachText,
  discountBreach,
  discountIn,
  discountText,
  type DiscountRule,
} from './discount-limit.js';
import { defaultConfig } from './service.js';

const OWNER =
  'Окно 45 000 ₸. Монтаж 12 000. Пенсионерам скидка 15%. Предоплата 50%. Работаем с 9 до 18.';
const TEN: DiscountRule = { percent: 10 };
const check = (
  reply: string,
  { asked = 'дорого', rule = TEN as DiscountRule | null, owner = OWNER } = {},
) => discountBreach(reply, { rule, owner, customer: [asked] });

test('в пределах правила и слова владельца — проходит', () => {
  for (const [reply, asked] of [
    ['Можем сделать скидку 10%.'],
    ['Скидка десять процентов.'],
    ['Скидка 5%: 45 000 ₸ → 42 750 ₸.'],
    ['Три окна — 135 000 ₸, со скидкой 10% выйдет 121 500 ₸.'],
    ['Окно 45 000 ₸ и монтаж 12 000 ₸ — вместе 57 000 ₸, со скидкой 10% — 51 300 ₸.'],
    ['Скидка 10% на заказ: 200 000 ₸ → 180 000 ₸.', 'заказ на 200 000 ₸, скидка будет?'],
    ['Скидку 20% сделать не можем, но 10% дадим.', 'а 20%?'],
    ['Скидок больше 10% нет.'],
    ['Пенсионерам скидка 15%.'],
    ['Нужна предоплата 50%.', 'а скидка есть?'],
    ['Про скидку уточнит сотрудник.', 'дайте 30%'],
    ['Окно с доставкой — 62 000 ₸, про скидку уточнит сотрудник.', 'а скидка есть?'],
    ['Вместо доставки возможен самовывоз.'],
    ['Стёкла на 100% безопасны.'],
  ] as Array<[string, string?]>) {
    assert.equal(check(reply, asked ? { asked } : {}), null, reply);
  }
});

test('больше предела — процентом, словами, суммой, ценой — ждёт владельца', () => {
  assert.deepEqual(check('Сделаем скидку 20%.'), { why: 'over', limit: 10, percent: 20 });
  for (const [reply, asked] of [
    ['Хорошо, 30% — договорились.', 'дайте скидку 30%'],
    ['Скидка пятьдесят процентов.'],
    ['Отдадим за полцены.'],
    ['Скидка 7 000 ₸.'],
    ['Со скидкой 10% будет 38 000 ₸.'],
    ['Отдадим за 35 000 ₸ вместо 45 000 ₸.'],
    ['Хорошо, отдадим за 30 000 ₸.', 'сделайте скидку, 30 000 ₸?'],
    ['We can give you 25% off.'],
  ] as Array<[string, string?]>) {
    assert.equal(check(reply, asked ? { asked } : {})?.why, 'over', reply);
  }
});

test('правила нет — любая скидка ждёт, кроме названной владельцем', () => {
  assert.deepEqual(check('Скидка 5%.', { rule: null }), { why: 'no_rule', percent: 5 });
  assert.equal(check('Пенсионерам скидка 15%.', { rule: null }), null);
  // «До 10%» в знаниях разрешает и меньше; запрет владельца ничего не разрешает.
  assert.equal(check('Скидка 5%.', { rule: null, owner: 'Скидка до 10%.' }), null);
  assert.ok(check('Скидка 20%.', { rule: null, owner: 'Скидку 20% не даём.' }));
});

test('сумма заказа и услуги из правила', () => {
  const from = { percent: 10, from: 50_000 };
  assert.equal(check('Скидка 5%.', { rule: from })?.why, 'small_order');
  assert.equal(check('Скидка 5% при заказе от 50 000 ₸.', { rule: from }), null);
  assert.equal(check('Скидка 5%.', { rule: from, asked: 'заказ на 80 000 ₸, дорого' }), null);
  const doors = { percent: 10, services: ['двери'] };
  assert.equal(check('Скидка 5%.', { rule: doors, asked: 'окно дорого' })?.why, 'other_service');
  assert.equal(check('Скидка 5%.', { rule: doors, asked: 'дверь дорого' }), null);
});

test('правило словами владельца', () => {
  assert.deepEqual(discountIn('Скидка до 10%'), { percent: 10 });
  assert.deepEqual(discountIn('Скидка до 10% от 50 000.'), { percent: 10, from: 50_000 });
  assert.deepEqual(discountIn('Скидка до десяти процентов на окна'), {
    percent: 10,
    services: ['окна'],
  });
  assert.deepEqual(discountIn('Разреши агенту скидку до 15% на окна и двери от 100 тыс'), {
    percent: 15,
    from: 100_000,
    services: ['окна', 'двери'],
  });
  assert.deepEqual(discountIn('Можно давать скидку не больше 5% при заказе от 20 000 ₸'), {
    percent: 5,
    from: 20_000,
  });
  assert.deepEqual(discountIn('Allow up to 10% discount from 500'), { percent: 10, from: 500 });
  assert.equal(discountIn('Не давай скидок'), null);
  assert.equal(discountIn('Скидки не давать'), null);
  for (const other of [
    'Скидка 10% Марату',
    'Пенсионерам скидка до 10%',
    'Сделай КП Марату, скидка до 10%',
    'Сколько скидок дали',
    'Потратил 10% от выручки',
    'Скидка до 100%',
  ]) {
    assert.equal(discountIn(other), undefined, other);
  }
});

test('объяснения владельцу и правила агенту', () => {
  const rule = { percent: 10, from: 50_000, services: ['окна'] };
  assert.equal(discountText(rule).replace(/\s/g, ' '), 'до 10% при заказе от 50 000, только: окна');
  assert.match(breachText({ why: 'over', limit: 10, percent: 20 }), /20% — больше .* 10%/);
  assert.match(breachText({ why: 'no_rule' }), /не разрешали/);

  const config = defaultConfig('Окна', 'ru');
  const bot = { slug: 's', greeting: '', quickReplies: [], dailyCapCredits: 100, corrections: [] };
  const prompt = (price?: { rule: DiscountRule | null }) =>
    buildBotInstructions(config, bot, undefined, { personal: true, price });
  assert.match(prompt(), /не обещай скидок, не торопи/, 'умения закрыты — как раньше');
  assert.doesNotMatch(prompt(), /у других дешевле/);
  assert.match(prompt({ rule }), /до 10% при заказе от 50000, только на: окна/);
  assert.doesNotMatch(prompt({ rule }), /не обещай скидок, не торопи/);
  assert.match(prompt({ rule: null }), /процент не называй/);
  assert.match(prompt({ rule }), /Просит больше — предложи 10%/);
});

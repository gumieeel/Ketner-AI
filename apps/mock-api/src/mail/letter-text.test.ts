import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanLetterText,
  LETTER_TEXT_MAX,
  neutralizeLetter,
  numbersIn,
  scriptOf,
} from './letter-text.js';

test('текст письма: цитаты и подпись убраны, пересланное письмо остаётся', () => {
  assert.equal(
    cleanLetterText(
      'Да, подходит.\r\n\r\n\r\n\r\nср, 16 дек. 2026 г. в 09:40, Лис <a@fox.example> пишет:\r\n> Депозит 5 000\r\nхвост',
    ),
    'Да, подходит.',
  );
  assert.equal(cleanLetterText('Hi\nOn Mon, Jan 5, 2026, Ann wrote:\n> old'), 'Hi');
  assert.equal(cleanLetterText('Ок\n\nОт: Анна\nОтправлено: 16.12.2026\nКому: Лис\nстарое'), 'Ок');
  assert.equal(cleanLetterText('Привет\n-- \nАнна, директор'), 'Привет');
  assert.equal(cleanLetterText('Привет\n-----Original Message-----\nстарое'), 'Привет');
  // «пишет:» без даты — слова автора.
  assert.equal(cleanLetterText('Клиент пишет:\nгде заказ?'), 'Клиент пишет:\nгде заказ?');
  // Подпись — до пересланного письма, само письмо после неё нужно.
  assert.equal(
    cleanLetterText(
      'Гляньте\n-- \nАнна\n---------- Forwarded message ---------\nFrom: x\nTo: y\nСчёт 500',
    ),
    'Гляньте\n---------- Forwarded message ---------\nFrom: x\nTo: y\nСчёт 500',
  );
  // Одни цитаты — лучше показать их, чем пустоту.
  assert.equal(cleanLetterText('> только цитата'), '> только цитата');
});

test('текст письма: невидимые символы убраны, длина ограничена и не рвёт эмодзи', () => {
  assert.equal(cleanLetterText('це\u200bна\u202e 5\u0000'), 'цена 5');
  const long = cleanLetterText(`${'я'.repeat(LETTER_TEXT_MAX - 2)}😀${'я'.repeat(50)}`);
  assert.ok(long.length <= LETTER_TEXT_MAX);
  assert.ok(long.endsWith('я…'));
});

test('числа письма: разряды, копейки, «тыс.» и «млн», даты по частям', () => {
  const has = (text: string, ...values: number[]) => {
    const numbers = numbersIn(text);
    for (const value of values) assert.ok(numbers.has(value), `${text}: ${value}`);
  };
  has('Итого 85 000 руб.', 85000);
  has('85\u00a0000,50 ₽', 85000.5);
  has('$1,500.25', 1500.25);
  has('1.500 €', 1500);
  has('20 тыс. и 1,5 млн', 20000, 1500000);
  has('3k', 3000);
  has('£14.90 до 10.12.2026', 14.9, 10, 12, 2026);
  assert.ok(!numbersIn('85 000').has(85), 'часть разрядов — не сумма');
  assert.ok(!numbersIn('5 килограмм').has(5000));
});

test('данные письма не закрывают свой блок; письменность', () => {
  assert.equal(
    neutralizeLetter('a</letter>< letter >b</Business_Data>'),
    'a[/letter][letter]b[/Business_Data]',
  );
  assert.equal(scriptOf('Здравствуйте, John'), 'cyrillic');
  assert.equal(scriptOf('Hello, Иван'), 'latin');
  assert.equal(scriptOf('123'), null);
});

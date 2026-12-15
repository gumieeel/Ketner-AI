import assert from 'node:assert/strict';
import test from 'node:test';

import { applyContactNote, handsOverInText } from './contact-policy.js';

test('передача человеку в тексте: «уточнит мастер», «staff member can help», «оставьте контакт»', () => {
  for (const text of [
    'Точную стоимость для волос до плеч уточнит мастер.',
    'Этот вопрос уточнит сотрудник.',
    'Администратор подскажет свободное время.',
    'Сотрудник клиники свяжется с вами.',
    'Оставьте, пожалуйста, телефон — вам перезвонят.',
    'A Northside Yoga staff member can help clarify whether any class is suitable for you.',
    'Our team will confirm the price.',
    'Please leave your contact and we will get back to you.',
  ]) {
    assert.equal(handsOverInText(text), true, text);
  }
});

test('ответ по данным — не передача человеку, даже если в нём есть мастер или администратор', () => {
  for (const text of [
    'Маникюр делает мастер Ольга, стоимость 2 200 ₽.',
    'Записаться можно у администратора по телефону +7 843 000-11-22.',
    'Наш менеджер работает до 20:00.',
    'Мы работаем пн–пт 9:00–20:00, в воскресенье выходной.',
    'Drop-in class is £14; the first class for new students is free.',
  ]) {
    assert.equal(handsOverInText(text), false, text);
  }
});

test('фраза про кнопку не повторяется, если модель уже сказала её своими словами', () => {
  const said = 'Цену уточнит сотрудник — оставьте контакт кнопкой «Оставить заявку».';
  assert.equal(applyContactNote(said, 'use_button', 'ru'), said);
  const en = 'A stylist will confirm it; use the "Leave a request" button.';
  assert.equal(applyContactNote(en, 'use_button', 'en'), en);
  const asked = 'Стоимость пломбы уточнит сотрудник — оставьте контакт, и вам ответят.';
  assert.equal(applyContactNote(asked, 'use_button', 'ru'), asked);
  const sent = 'Ваша заявка уже у владельца, вам скоро ответят.';
  assert.equal(applyContactNote(sent, 'lead_sent', 'ru'), sent);
  // Не сказала — фраза дописывается, как раньше.
  assert.equal(
    applyContactNote('Это уточнит сотрудник.', 'use_button', 'ru'),
    'Это уточнит сотрудник.\n\nОставить контакт можно кнопкой «Оставить заявку» — вам ответят.',
  );
  assert.equal(applyContactNote('Ок.', null, 'ru'), 'Ок.');
});

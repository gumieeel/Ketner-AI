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
    // eval studio-surgery-handoff-en (#217): «will be happy to discuss» — тоже передача.
    "I'm sorry, but we can't give medical advice. A staff member will be happy to discuss your situation and help you choose a class.",
    'Our team would be glad to help with that.',
    'A specialist can discuss the options with you.',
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
    // Роль в обычном ответе, без признака незнания (eval: dental-admin-saturday,
    // beauty-admin-certificate, заметка ревьюера к #192).
    'Да, по субботам стоматология работает с 10:00 до 16:00. Администратор поможет вам на месте.',
    'Если захотите сразу оформить — администратор поможет выбрать номинал и дизайн.',
    'Администратор ответит на звонок с 9 до 18.',
    'Our staff can help you at the front desk from 7:00 to 21:00.',
    'Our team will be happy to help you at the studio from 7:00 to 21:00.',
  ]) {
    assert.equal(handsOverInText(text), false, text);
  }
});

test('нейтральная фраза не прячет передачу: есть признак незнания — это передача человеку', () => {
  for (const text of [
    'Администратор поможет вам на месте, а точную цену уточнит мастер.',
    'О том, будет ли администратор утром, в моих данных нет. Администратор поможет в салоне.',
    'A staff member can help at the studio; I don’t have the exact schedule for that class.',
    // Ревью #217: недостающий факт или запись — передача, даже с нейтральной приметой.
    'Точную цену подскажет администратор по телефону.',
    'Администратор поможет записаться по телефону.',
    'Our team can help you choose a time by phone.',
    'Цену уточнит мастер в салоне.',
    'Точную цену подскажет администратор в салоне.',
    'Our staff can help you book an appointment at the front desk.',
    // Несколько предложений: одно нейтральное, другое — передача.
    'Администратор ответит на звонок с 9 до 18. Стоимость лечения подскажет врач.',
  ]) {
    assert.equal(handsOverInText(text), true, text);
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

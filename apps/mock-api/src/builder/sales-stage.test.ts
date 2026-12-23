import assert from 'node:assert/strict';
import test from 'node:test';
import { asksNotToWrite, namesPrice, stageOfReply } from './sales-stage.js';

test('цена в ответе: число с валютой; время, даты и количество — не цена', () => {
  for (const text of [
    'Стрижка — 2000 ₸.',
    'Стоит 12 500 тенге',
    'от 1500 руб.',
    'около 15 тыс. тг',
    'Окрашивание $40',
    'It is 40 USD',
    '3000р за час',
  ])
    assert.equal(namesPrice(text), true, text);
  for (const text of [
    'Работаем с 9:00 до 20:00',
    'Запишу на 12 января',
    'Займёт 40 минут, нас 3 мастера',
    'Осталось 2 размера',
    'Цену подскажу после замера',
  ])
    assert.equal(namesPrice(text), false, text);
});

test('этап ответа: уточняем → цена; передача человеку важнее цены', () => {
  assert.equal(stageOfReply('Какая у вас длина волос?', false), 'qualify');
  assert.equal(stageOfReply('Стрижка — 2000 ₸. Записать вас?', false), 'price');
  assert.equal(stageOfReply('От 2000 ₸, точную цену уточнит мастер.', false), 'handed_over');
  assert.equal(stageOfReply('Стрижка — 2000 ₸.', true), 'handed_over');
});

test('«не пишите»: просьбы на русском, казахском и английском; обычные вопросы — нет', () => {
  for (const text of [
    'Стоп',
    'СТОП!!!',
    'stop.',
    'Не пишите мне больше',
    'Пожалуйста, больше не пишите.',
    'Спасибо. Уже не актуально',
    'Неактуально',
    'не интересно',
    'не беспокойте меня',
    'хватит писать',
    'маған жазбаңыз',
    "Please don't write to me",
    'Not interested, thanks',
    'stop messaging me',
  ])
    assert.equal(asksNotToWrite(text), true, text);
  for (const text of [
    'Стоп, а сколько стоит стрижка?',
    'Почему вы мне не пишите?',
    'Не беспокойтесь, я подожду',
    'Актуально ещё?',
    'Где остановка, автобусный stop рядом?',
    'Интересно, а на субботу есть время?',
    'Я не могу в субботу',
    'I will write you tomorrow',
  ])
    assert.equal(asksNotToWrite(text), false, text);
});

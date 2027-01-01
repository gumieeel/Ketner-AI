import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanCustomer, cleanTags, contactFields, filled, searchDigits } from './customers.js';

test('поля клиента: почта из поля телефона, мусор вместо почты — в заметку, пустого нет', () => {
  assert.deepEqual(cleanCustomer({ name: '  Марат   Ким ', phone: ' +7 700 123-45-67 ' }), {
    name: 'Марат Ким',
    phone: '+7 700 123-45-67',
    email: null,
    note: null,
    tags: [],
  });
  const mail = cleanCustomer({ phone: 'Marat@Example.test' });
  assert.equal(mail?.phone, null);
  assert.equal(mail?.email, 'Marat@Example.test');
  const odd = cleanCustomer({ name: 'Марат', email: 'нет', note: 'Звонить вечером' });
  assert.equal(odd?.email, null);
  assert.equal(odd?.note, 'Звонить вечером\nнет');
  assert.equal(cleanCustomer({ name: ' ', note: 'только заметка' }), null);
});

test('метки: без повторов и пустых', () => {
  assert.deepEqual(cleanTags(['VIP', ' vip ', '', 'опт']), ['VIP', 'опт']);
});

test('контакт из сделки: вокруг номера текст — остаётся номер', () => {
  assert.equal(contactFields('8 (700) 123-45-67', '77001234567').phone, '8 (700) 123-45-67');
  assert.equal(contactFields('Марат 87001234567', '77001234567').phone, '+77001234567');
  assert.equal(contactFields('M@example.test', 'm@example.test').email, 'm@example.test');
  assert.equal(contactFields('@Marat', '@marat').phone, '@Marat');
});

test('дописываем только пустое; нечего — null', () => {
  const old = { name: 'Марат', phone: null, email: null, note: null, tags: ['VIP'] };
  assert.equal(filled(old, { ...old, name: 'Другой', tags: ['vip'] }), null);
  assert.deepEqual(filled(old, { ...old, name: 'Другой', phone: '+77001234567', tags: ['опт'] }), {
    ...old,
    phone: '+77001234567',
    tags: ['VIP', 'опт'],
  });
});

test('поиск по номеру: «8700…» и «+7700…» — одно', () => {
  assert.equal(searchDigits('8 700 12'), '770012');
  assert.equal(searchDigits('+7 700'), '7700');
  assert.equal(searchDigits('дом 15 кв 300'), null);
  assert.equal(searchDigits('12'), null);
});

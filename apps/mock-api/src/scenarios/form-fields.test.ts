import assert from 'node:assert/strict';
import test from 'node:test';
import { formEvent, formFields, guessFieldMap, parseFieldMap } from './form-fields.js';

const tilda = {
  Name: ' Айгерим ',
  Phone: '+7 (700) 000-00-00',
  Textarea: 'Сколько стоит маникюр?',
  tranid: '1:2',
  formid: 'form1',
  formname: 'Заявка',
  COOKIES: '_ym_uid=1; TILDAUTM=x',
  utm_source: 'google',
};

test('заявка Tilda: служебное отброшено, поля узнаны', () => {
  const fields = formFields(tilda);
  assert.deepEqual(Object.keys(fields), ['Name', 'Phone', 'Textarea']);
  const map = guessFieldMap(fields);
  assert.deepEqual(map, { phone: 'Phone', question: 'Textarea', name: 'Name' });
  assert.deepEqual(formEvent(fields, map), {
    name: 'Айгерим',
    contact: '+7 (700) 000-00-00',
    question: 'Сколько стоит маникюр?',
  });
});

test('непонятные названия: контакт узнаётся по виду, остальное не теряется', () => {
  const fields = formFields({
    Input_1: 'Тимур',
    Input_2: '87000000000',
    Input_3: 'timur@example.com',
    Услуга: ['Стрижка', 'Борода'],
    Согласен: true,
  });
  const map = guessFieldMap(fields);
  assert.deepEqual(map, { email: 'Input_3', phone: 'Input_2' });
  assert.deepEqual(formEvent(fields, map), {
    contact: '87000000000, timur@example.com',
    question: 'Input_1: Тимур; Услуга: Стрижка, Борода; Согласен: true',
  });
  // Владелец показал, где имя.
  assert.equal(formEvent(fields, { ...map, name: 'Input_1' }).name, 'Тимур');
});

test('форму переделали: поле из карты пропало — контакт подбирается заново', () => {
  const fields = formFields({ Имя: 'Тимур', Телефон: '+77000000000' });
  assert.deepEqual(formEvent(fields, { name: 'Name', phone: 'Phone' }), {
    name: 'Тимур',
    contact: '+77000000000',
  });
});

test('мусор: вложенное, пустое, слишком много и слишком длинное', () => {
  for (const body of [null, 'x', [], { a: { b: 1 } }, { a: '  ' }, { tranid: '1' }]) {
    assert.deepEqual(Object.keys(formFields(body)), []);
  }
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, 'x']));
  assert.equal(Object.keys(formFields(many)).length, 40);
  assert.ok(formFields({ a: 'я'.repeat(50_000) }).a!.length <= 2_000);
  const odd = formFields(JSON.parse('{"__proto__":"x","constructor":"y"}'));
  assert.equal(formEvent(odd, {}).question, '__proto__: x; constructor: y');
});

test('карта: только известные роли, поле — на одну роль', () => {
  assert.deepEqual(parseFieldMap({ name: 'Имя' }), { name: 'Имя' });
  for (const bad of [null, [], { admin: 'x' }, { name: 1 }, { name: 'a', phone: 'a' }]) {
    assert.equal(parseFieldMap(bad), null);
  }
});

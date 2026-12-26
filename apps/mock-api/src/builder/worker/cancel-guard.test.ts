import assert from 'node:assert/strict';
import test from 'node:test';
import { keepsBooking, onlyAgrees } from './cancel-guard.js';

test('согласие на отмену: «нет» и вопросы запись не отменяют', () => {
  for (const text of [
    'Ой, нет, не надо, приду',
    'нет',
    'Не отменяйте, пожалуйста',
    'Передумала, оставьте как есть',
    'Да нет, я приду!',
    'А если отменю, будет штраф?',
    'Отменить?',
    'No, keep it',
    "Please don't cancel",
    'Жоқ',
  ]) {
    assert.equal(keepsBooking(text), true, text);
  }
  for (const text of [
    'Да',
    'да, отменяйте',
    'Да, отмените. А на пятницу есть время?',
    'Нет, не приду, отменяйте',
    'К сожалению, не смогу, времени нет',
    'Отмените, у меня нет денег',
    'Ок',
    'Иә',
    'Yes, cancel it',
    'Yes please',
  ]) {
    assert.equal(keepsBooking(text), false, text);
  }
});

test('«да, всё верно» — не просьба отменить', () => {
  for (const text of ['Да', 'Да, всё верно, спасибо!', 'ок 👍', 'Yes, thank you']) {
    assert.equal(onlyAgrees(text), true, text);
  }
  for (const text of ['Да, отменяйте', 'Отмените', 'не приду', 'Cancel please', 'Болдырма']) {
    assert.equal(onlyAgrees(text), false, text);
  }
});

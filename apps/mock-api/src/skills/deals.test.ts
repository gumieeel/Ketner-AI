import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEvents, contactKey, moved, newDeal, type Deal, type DealEvent } from './deals.js';
import { skillsEnabledFor } from './switch.js';

const at = (minute: number) => new Date(Date.UTC(2027, 0, 10, 10, minute)).toISOString();
const event = (kind: DealEvent['kind'], minute: number, extra: Partial<DealEvent> = {}) =>
  ({
    kind,
    at: at(minute),
    agentId: 'sol-a',
    conversationId: 'conv-a',
    sourceKey: null,
    source: 'telegram',
    title: 'Сколько стоит  ремонт\nванной?',
    name: null,
    contact: null,
    ...extra,
  }) satisfies DealEvent;
const only = (result: ReturnType<typeof applyEvents>): Deal => {
  const all = [...result.created, ...result.changed];
  assert.equal(all.length, 1);
  return all[0]!;
};

test('заявка, разговор, цена, запись: одна сделка идёт по этапам, даты этапов остаются', () => {
  const deal = only(
    applyEvents(
      'u-a',
      [],
      [
        event('booking', 9, { title: 'Замер' }),
        event('lead', 1, { name: 'Марат', contact: '+7 700 123-45-67' }),
        event('message', 3),
        event('price', 5),
      ],
    ),
  );
  assert.equal(deal.stage, 'agreed');
  assert.equal(deal.title, 'Сколько стоит ремонт ванной?');
  assert.equal(deal.contactKey, '77001234567');
  assert.equal(deal.createdAt, at(1));
  assert.deepEqual(deal.reached, { new: at(1), talking: at(3), offered: at(5), agreed: at(9) });
});

test('те же события второй раз ничего не меняют', () => {
  const events = [event('lead', 1), event('message', 3), event('price', 5)];
  const deal = only(applyEvents('u-a', [], events));
  assert.deepEqual(applyEvents('u-a', [deal], events), { created: [], changed: [] });
});

test('одно сообщение клиента сделки не создаёт, этап назад не едет', () => {
  assert.deepEqual(applyEvents('u-a', [], [event('message', 1), event('opt_out', 2)]), {
    created: [],
    changed: [],
  });
  const deal = only(applyEvents('u-a', [], [event('booking', 1), event('price', 2)]));
  assert.equal(deal.stage, 'agreed');
});

test('после руки владельца этап двигает только новое событие', () => {
  const offered = only(applyEvents('u-a', [], [event('price', 5)]));
  const back = moved(offered, 'talking', 'owner', at(10));
  assert.deepEqual(applyEvents('u-a', [back], [event('price', 5)]).changed, []);
  assert.equal(only(applyEvents('u-a', [back], [event('price', 12)])).stage, 'offered');
});

test('«не пишите» закрывает сделку, но не запись; новая цена потом — новая сделка', () => {
  const lost = only(applyEvents('u-a', [], [event('price', 1), event('opt_out', 2)]));
  assert.deepEqual([lost.stage, lost.lostReason, lost.closedAt], ['lost', 'opt_out', at(2)]);
  const booked = only(applyEvents('u-a', [], [event('booking', 1), event('opt_out', 2)]));
  assert.equal(booked.stage, 'agreed');
  assert.deepEqual(applyEvents('u-a', [lost], [event('price', 1)]).created, []);
  assert.equal(only(applyEvents('u-a', [lost], [event('price', 9)])).stage, 'offered');
});

test('«это не сделка»: разговор больше сделок не заводит', () => {
  const offered = only(applyEvents('u-a', [], [event('price', 1)]));
  const none = moved(offered, 'lost', 'owner', at(2), 'not_a_deal');
  assert.deepEqual(applyEvents('u-a', [none], [event('price', 9), event('lead', 10)]).created, []);
});

test('письма одного клиента — одна сделка, разные формы — разные', () => {
  const mail = (key: string, minute: number, contact = 'Anna@Example.com') =>
    event('letter', minute, {
      conversationId: null,
      sourceKey: `letter:${key}`,
      source: 'mail',
      contact,
    });
  const deal = only(applyEvents('u-a', [], [mail('1', 1), mail('2', 5, 'anna@example.com')]));
  assert.equal(deal.contactKey, 'anna@example.com');
  const form = (key: string) =>
    event('form', 1, { conversationId: null, sourceKey: key, source: 'form' });
  assert.equal(applyEvents('u-a', [], [form('form:1'), form('form:2')]).created.length, 2);
});

test('имя, которое исправил владелец, событие не трогает', () => {
  const base = newDeal('u-a', event('price', 1), 'offered');
  const lead = event('lead', 3, { name: 'Марат', contact: '87001234567' });
  assert.equal(only(applyEvents('u-a', [base], [lead])).customerName, 'Марат');
  const fixed: Deal = { ...base, ownerFields: ['customer'] };
  assert.deepEqual(applyEvents('u-a', [fixed], [lead]).changed, []);
});

test('контакт в одном виде: телефон, почта, непонятное', () => {
  assert.equal(contactKey('8 (700) 123-45-67'), '77001234567');
  assert.equal(contactKey('пишите на Ivan@Mail.KZ'), 'ivan@mail.kz');
  assert.equal(contactKey(' @Marat '), '@marat');
  assert.equal(contactKey('спросить у @marat'), null);
});

test('SKILLS: выключено без значения, пилот — только список', () => {
  assert.equal(skillsEnabledFor('u-a', 'off', ['u-a']), false);
  assert.equal(skillsEnabledFor('u-a', 'pilot', ['u-a']), true);
  assert.equal(skillsEnabledFor('u-b', 'pilot', ['u-a']), false);
  assert.equal(skillsEnabledFor('u-b', 'on', []), true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLetter } from './mime.js';

const at = '2026-12-23T10:00:00.000Z';
const parse = (lines: string[]) =>
  parseLetter({ source: Buffer.from(lines.join('\r\n')), receivedAt: at });

test('заявка с формы сайта: ответ — на Reply-To, читает модель', async () => {
  const { letter, replyTo, messageId, triage } = await parse([
    `From: =?UTF-8?B?${Buffer.from('Сайт «Лилия»').toString('base64')}?= <no-reply@site.example>`,
    'Reply-To: Daria <daria@example.com>',
    `Subject: =?UTF-8?B?${Buffer.from('Новая заявка').toString('base64')}?=`,
    'Message-ID: <a1@site.example>',
    'Date: Mon, 1 Jan 2001 00:00:00 +0000',
    'List-Unsubscribe: <https://site.example/u>',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Имя: Дарья</p><p>Сколько стоит стрижка?</p>',
  ]);
  assert.equal(letter.fromName, 'Сайт «Лилия»');
  assert.equal(letter.fromAddress, 'no-reply@site.example');
  assert.equal(letter.subject, 'Новая заявка');
  assert.match(letter.text, /Имя: Дарья\n+Сколько стоит стрижка\?/u);
  assert.equal(letter.receivedAt, at, 'время — ящика, а не отправителя');
  assert.equal(replyTo, 'daria@example.com');
  assert.equal(messageId, '<a1@site.example>');
  assert.equal(triage, null);
});

test('рассылка узнаётся без модели; кодировка windows-1251', async () => {
  const cp1251 = Buffer.from([0xd1, 0xea, 0xe8, 0xe4, 0xea, 0xe8]); // «Скидки»
  const source = Buffer.concat([
    Buffer.from(
      'From: Shop <news@shop.example>\r\nSubject: News\r\nList-Unsubscribe: <https://shop.example/u>\r\n' +
        'Content-Type: text/plain; charset=windows-1251\r\n\r\n',
    ),
    cp1251,
  ]);
  const { letter, triage, replyTo } = await parseLetter({ source, receivedAt: at });
  assert.equal(letter.text, 'Скидки');
  assert.equal(triage?.category, 'newsletter');
  assert.equal(replyTo, null);
});

test('две версии письма: простой текст, а заглушка — из HTML; обрезанное вложение не мешает', async () => {
  const both = (plain: string, html: string) =>
    parse([
      'From: a@example.com',
      'Content-Type: multipart/mixed; boundary=m',
      '',
      '--m',
      'Content-Type: multipart/alternative; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      '',
      plain,
      '--b',
      'Content-Type: text/html; charset=utf-8',
      '',
      html,
      '--b--',
      '--m',
      'Content-Type: application/pdf; name=a.pdf',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0xLjQKJ', // письмо обрезано на середине вложения
    ]);
  assert.equal(
    (await both('Добрый день', '<p>Добрый <b>день</b></p>')).letter.text.trim(),
    'Добрый день',
  );
  const long = 'Просим выставить счёт на поставку. '.repeat(20).trim();
  assert.equal((await both('Откройте в браузере', `<p>${long}</p>`)).letter.text, long);
});

test('письмо без заголовков и матрёшка из частей не роняют процесс', async () => {
  const empty = await parse(['', 'текст']);
  assert.equal(empty.letter.fromAddress, '');
  assert.equal(empty.letter.subject, null);
  const nested = Array.from({ length: 200 }, (_, index) => [
    `Content-Type: multipart/mixed; boundary=b${index}`,
    '',
    `--b${index}`,
  ]).flat();
  await assert.rejects(parse(nested));
});

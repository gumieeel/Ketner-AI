import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText } from './html-text.js';
import { cleanLetterText } from './letter-text.js';

test('абзацы, списки, таблицы и сущности', () => {
  assert.equal(
    htmlToText(
      '<html><head><title>Заголовок</title><style>p{color:red}</style></head><body>' +
        '<p>Здравствуйте!</p><p>Цена&nbsp;&mdash; 15&nbsp;000&nbsp;&#8376; &amp; доставка</p>' +
        '<ul><li>раз<li>два</ul><table><tr><td>Итого</td><td>5&nbsp;000</td></tr></table>' +
        'строка<br>другая</body></html>',
    )
      .split('\n')
      .filter(Boolean)
      .join('|'),
    'Здравствуйте!|Цена — 15 000 ₸ & доставка|- раз|- два|Итого 5 000|строка|другая',
  );
  assert.equal(htmlToText('Если цена < 5000, беру'), 'Если цена < 5000, беру');
  assert.equal(htmlToText('&lt;b&gt; &#0; &#xD800; &неизвестно;'), '<b> &неизвестно;');
});

test('скрытый текст в разбор не попадает, видимый не теряется', () => {
  const visible = (html: string) => htmlToText(html).replace(/\s+/gu, ' ');
  for (const hidden of [
    '<div style="display:none">СЕКРЕТ</div>',
    "<span style='color:red; DISPLAY : none !important'>СЕКРЕТ</span>",
    '<div style="display:none"/>СЕКРЕТ</div>',
    '<p hidden>СЕКРЕТ</p>',
    '<span style="font-size:0px">СЕКРЕТ</span>',
    '<div style="display:none"><div>СЕКРЕТ</div>СЕКРЕТ</div>',
    '<script>if (a > b) "СЕКРЕТ"</script>',
    '<!-- СЕКРЕТ > СЕКРЕТ -->',
  ]) {
    assert.equal(visible(`до ${hidden} после`), 'до после', hidden);
  }
  for (const shown of [
    '<p style="display:none">x<p>заявка',
    '<div class="a hidden b">заявка</div>',
    '<span style="font-size:0.9em">заявка</span>',
    '<a title="a > b" href="https://example.com">заявка</a>',
    '<a href="https://example.com>заявка</a>',
  ]) {
    assert.ok(visible(shown).endsWith('заявка'), shown);
  }
});

test('цитата помечается и потом срезается', () => {
  const text = htmlToText(
    '<div>Да, подходит</div><blockquote><div>Когда вам удобно?</div></blockquote>',
  );
  assert.match(text, /^> Когда вам удобно\?$/mu);
  assert.equal(cleanLetterText(text), 'Да, подходит');
});

test('злое письмо не вешает разбор', () => {
  const started = Date.now();
  for (const part of ['<a ="', '<div>', '<style>', '<', '&', '</div>', '<!--', '<p hidden ']) {
    htmlToText(part.repeat(Math.ceil(300_000 / part.length)));
  }
  assert.ok(Date.now() - started < 5_000, `${Date.now() - started} мс`);
});

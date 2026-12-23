/**
 * Текст письма для разбора (docs/PRODUCT_V2.md, 2.5): без цитат и подписи, не длиннее
 * `LETTER_TEXT_MAX`; числа письма — чтобы код проверил суммы, которые назвала модель.
 * HTML в текст переводит разбор MIME (шаг 2a, IMAP): сюда приходит уже простой текст.
 */

export const LETTER_TEXT_MAX = 8_000;

/** Начало цитаты: дальше — прошлая переписка, а не этот отправитель. */
const ORIGINAL = /^\s*-{2,}\s*(original message|исходное сообщение)\s*-{2,}/iu;
/** «On Mon, 5 Jan 2026 … wrote:», «пн, 5 янв. 2026 г. в 10:15, … пишет:» — с датой в строке. */
const WROTE = /\d.{0,200}(wrote|пишет|писала?|написала?|писал\(а\)|написал\(а\))\s*:\s*$/iu;
const FROM = /^\s*(from|от|от кого)\s*:\s*\S/iu;
const SENT = /^\s*(sent|date|to|отправлено|дата|кому)\s*:\s*\S/iu;
/** Пересланное письмо — само дело: его оставляем целиком. */
const FORWARDED =
  /^\s*-{2,}\s*(пересылаемое сообщение|пересланное сообщение|конец пересылаемого сообщения|forwarded message)\s*-{2,}/iu;

/** Письмо без цитат и подписи; пустое после чистки — исходный текст. */
export function cleanLetterText(raw: string): string {
  const lines = raw
    .replace(/\r\n?/gu, '\n')
    // Невидимые и управляющие символы — ими прячут текст от человека.
    .replace(HIDDEN, '')
    .split('\n');
  const kept: string[] = [];
  let state: 'own' | 'cut' | 'forwarded' = 'own';
  for (const [index, line] of lines.entries()) {
    if (FORWARDED.test(line)) state = 'forwarded';
    if (state === 'own') {
      const outlook =
        FROM.test(line) && lines.slice(index + 1, index + 4).some((next) => SENT.test(next));
      // Подпись — строка «-- » (RFC 3676).
      if (/^--\s?$/u.test(line) || ORIGINAL.test(line) || WROTE.test(line) || outlook) {
        state = 'cut';
      }
    }
    if (state === 'cut' || /^\s*>/u.test(line)) continue;
    kept.push(line);
  }
  const tidy = (value: string) =>
    value
      .replace(/[^\S\n]+/gu, ' ')
      .replace(/\n{3,}/gu, '\n\n')
      .trim();
  const text = tidy(kept.join('\n')) || tidy(lines.join('\n'));
  return clip(text, LETTER_TEXT_MAX);
}

// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff]/gu;

const GROUPED = /(?<![\d.,])\d{1,3}(?:[ \u00a0\u202f.,'’]\d{3})+(?:[.,]\d{1,2})?(?!\d)/gu;
const PLAIN = /\d+(?:[.,]\d+)?/gu;
const THOUSANDS = /^\s*(тыс|к(?!\p{L})|k(?!\p{L}))/iu;
const MILLIONS = /^\s*(млн|миллион|mln|million|m(?!\p{L}))/iu;

/** Не длиннее `max`; суррогатную пару не рвёт. */
export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1).replace(/[\ud800-\udbff]$/u, '')}…`;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** Числа текста: «15 000», «15.000,50», «1,5 млн», «20 тыс.» — как значения. */
export function numbersIn(text: string): Set<number> {
  const found = new Set<number>();
  const add = (value: number, end: number) => {
    if (!Number.isFinite(value)) return;
    found.add(round(value));
    const after = text.slice(end, end + 12);
    if (THOUSANDS.test(after)) found.add(round(value * 1_000));
    if (MILLIONS.test(after)) found.add(round(value * 1_000_000));
  };
  const rest = text.replace(GROUPED, (match, offset: number) => {
    const decimal = /[.,](\d{1,2})$/u.exec(match);
    const whole = decimal ? match.slice(0, decimal.index) : match;
    add(
      Number(whole.replace(/\D/gu, '')) + (decimal ? Number(`0.${decimal[1]}`) : 0),
      offset + match.length,
    );
    return ' '.repeat(match.length);
  });
  for (const match of rest.matchAll(PLAIN)) {
    add(Number(match[0].replace(',', '.')), match.index + match[0].length);
    // «10.12» — и дата: её части тоже есть в тексте.
    for (const part of match[0].split(/[.,]/u)) found.add(Number(part));
  }
  return found;
}

/** Ссылка или адрес почты. */
export const LINK = /(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w-]+\.[\w.-]+/giu;

/** Письменность текста (без ссылок): по ней видно, что ответ не на языке письма. `null` — букв нет. */
export function scriptOf(value: string): 'cyrillic' | 'latin' | null {
  const text = value.replace(LINK, ' ');
  const cyrillic = text.match(/\p{Script=Cyrillic}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (cyrillic === 0 && latin === 0) return null;
  return cyrillic >= latin ? 'cyrillic' : 'latin';
}

/** Служебные теги в данных: письмо не может закрыть блок `<letter>` и выдать себя за указания. */
export const neutralizeLetter = (value: string) =>
  value.replace(/<(\/?)\s*(letter|business_data|owner_style)\s*>/giu, '[$1$2]');

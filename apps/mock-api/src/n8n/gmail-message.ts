/**
 * Письмо клиенту по шаблону «Подтверждение клиенту из Gmail» (docs/N8N_GOOGLE_TEMPLATES.md, 4):
 * адрес из заявки, фиксированные тексты Ketner, письмо RFC 2822 для `users.messages.send`.
 *
 * Письмо целиком собирает Ketner; n8n получает только `raw` (base64url) и пересылает его в Gmail.
 * Значения из заявки и полей не могут добавить заголовок: адрес проверен строго, имя клиента — только
 * если похоже на имя (`clientNameOf`), название агента и подпись — в одну строку без управляющих
 * символов, тема — encoded-word, тело — base64.
 */

import type { TemplateLanguage } from './catalogue.js';

/** Одно подтверждение на адрес у агента за столько (скользящее окно). */
export const GMAIL_PER_RECIPIENT_WINDOW_MS = 24 * 60 * 60_000;
/** Не больше стольких подтверждений у агента за календарные сутки владельца. */
export const GMAIL_DAILY_LIMIT_PER_AGENT = 30;

export type GmailVariant = 'short' | 'detailed';
export const GMAIL_VARIANTS: readonly GmailVariant[] = ['short', 'detailed'];

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * Адрес получателя или null. Контакт заявки целиком должен быть одним адресом: без пробелов,
 * переводов строки, запятых, имени в угловых скобках; домен — с точкой. Ответ — в нижнем регистре.
 */
export function recipientOf(contact: string): string | null {
  const value = contact.trim();
  if (value.length === 0 || value.length > 254) return null;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at !== value.indexOf('@')) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !LOCAL.test(local)) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  if (!/^[A-Za-z]{2,63}$/.test(labels.at(-1)!)) return null;
  return value.toLowerCase();
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]+/g;

/** Одна строка: управляющие символы и переводы строки — пробел, лишние пробелы убраны. */
export function oneLine(value: string, max: number): string {
  return value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

export const SIGNATURE_MAX = 100;
const AGENT_MAX = 80;

/** Имя клиента в приветствии — не длиннее (символов, после нормализации). */
export const CLIENT_NAME_MAX = 40;

// Слова из букв любого алфавита (с диакритикой), между ними — один пробел, дефис или апостроф.
const CLIENT_NAME = /^(?:\p{L}\p{M}*)+(?:[ '’ʼ-](?:\p{L}\p{M}*)+)*$/u;

/**
 * Имя клиента для приветствия или null. Имя пишет посетитель сайта, а письмо уходит из Gmail владельца
 * на любой адрес: в имени не должно быть ссылки или рекламы. Поэтому имя берётся, только если похоже
 * на имя — буквы (в том числе кириллица), пробел, дефис, апостроф, не длиннее 40 символов; цифры, `@`,
 * точки, `://` и любые другие знаки — письмо без имени («Здравствуйте!»).
 */
export function clientNameOf(value: string): string | null {
  const name = value.normalize('NFC').trim().replace(/ {2,}/g, ' ');
  if (name.length === 0 || [...name].length > CLIENT_NAME_MAX) return null;
  if (/[0-9@]|:\/\//.test(name)) return null;
  return CLIENT_NAME.test(name) ? name : null;
}

export interface GmailOwnerFields {
  variant: GmailVariant;
  /** Подпись в конце письма; пустая — название агента. */
  signature: string;
}

export interface ConfirmationInput extends GmailOwnerFields {
  language: TemplateLanguage;
  clientName: string;
  agentName: string;
}

export interface Confirmation {
  subject: string;
  body: string;
}

/** Текст письма (тема и тело) с подстановкой — то, что владелец видит и одобряет. */
export function renderConfirmation(input: ConfirmationInput): Confirmation {
  const en = input.language === 'en';
  const agent = oneLine(input.agentName, AGENT_MAX) || (en ? 'Our team' : 'Наша команда');
  const name = clientNameOf(input.clientName) ?? '';
  const signature = oneLine(input.signature, SIGNATURE_MAX) || agent;
  const hello = en ? `Hello${name ? `, ${name}` : ''}!` : `Здравствуйте${name ? `, ${name}` : ''}!`;
  const lines =
    input.variant === 'detailed'
      ? en
        ? [
            'Thank you for contacting us. We have received your request and will reply shortly, usually within one business day.',
            '',
            'If you would like to add anything, just reply to this email.',
          ]
        : [
            'Спасибо, что обратились к нам. Мы получили вашу заявку и ответим в ближайшее время, обычно в течение рабочего дня.',
            '',
            'Если хотите что-то добавить, просто ответьте на это письмо.',
          ]
      : en
        ? ['We have received your request and will get back to you soon.']
        : ['Мы получили вашу заявку и скоро свяжемся с вами.'];
  return {
    subject: en ? `${agent}: we have received your request` : `${agent}: мы получили вашу заявку`,
    body: [hello, '', ...lines, '', signature].join('\n'),
  };
}

/** Имя клиента в показе владельцу: настоящее имя подставится из заявки. */
export function previewClientName(language: TemplateLanguage): string {
  return language === 'en' ? 'Anna' : 'Анна';
}

/** Текст, который владелец одобряет: тема и тело (сравнивается при включении). */
export function confirmationText(confirmation: Confirmation): string {
  return `${confirmation.subject}\n\n${confirmation.body}`;
}

function encodedWords(text: string): string {
  // Слова по 45 байт UTF-8 (не разрывая символ): каждое — не длиннее 75 символов (RFC 2047).
  const words: string[] = [];
  let chunk = '';
  for (const char of text) {
    if (Buffer.byteLength(chunk + char, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words
    .map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

/**
 * Письмо RFC 2822 в base64url для `POST gmail/v1/users/me/messages/send` (`{ raw }`). `From` не
 * задаётся: Gmail ставит адрес владельца. Адрес — только проверенный `recipientOf`.
 */
export function buildRawMessage(recipient: string, confirmation: Confirmation): string {
  if (recipientOf(recipient) !== recipient) throw new Error('recipient is not a checked address');
  const body = Buffer.from(confirmation.body.replace(/\r?\n/g, '\r\n'), 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n');
  const message = [
    `To: ${recipient}`,
    `Subject: ${encodedWords(oneLine(confirmation.subject, 200))}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
  return Buffer.from(message, 'utf8').toString('base64url');
}

// --- сутки владельца ---------------------------------------------------------------------------

function wallClock(timeZone: string, at: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

/** Смещение пояса в момент `at`, мс (местное время минус UTC). */
function offsetAt(timeZone: string, at: number): number {
  const c = wallClock(timeZone, at);
  return (
    Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second) - Math.floor(at / 1000) * 1000
  );
}

/** Начало календарных суток в часовом поясе владельца (UTC, если пояс не задан или неверен). */
export function startOfDayIn(timeZone: string | null, now: number): number {
  const utcMidnight = (at: number) => {
    const d = new Date(at);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  };
  if (!timeZone) return utcMidnight(now);
  try {
    const c = wallClock(timeZone, now);
    const midnight = Date.UTC(c.year, c.month - 1, c.day);
    const guess = midnight - offsetAt(timeZone, now);
    return midnight - offsetAt(timeZone, guess);
  } catch {
    return utcMidnight(now);
  }
}

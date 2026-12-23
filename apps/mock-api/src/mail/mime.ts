/**
 * Исходное письмо (MIME) → письмо для разбора (docs/PRODUCT_V2.md, 2.3, 2.5). Вложения не читаются.
 * Время — когда письмо принял ящик (`INTERNALDATE`): заголовок `Date` пишет отправитель.
 */

import PostalMime, { type Address } from 'postal-mime';
import { htmlToText } from './html-text.js';
import type { IncomingLetter } from './mail-store.js';
import { replyAddress, triageByHeaders, type Letter } from './triage.js';

export interface RawLetter {
  source: Uint8Array;
  /** ISO. */
  receivedAt: string;
}

/** Текстовая часть «откройте письмо в браузере» при содержательном HTML. */
const STUB_MAX = 200;

function bodyText(text: string | undefined, html: string | undefined): string {
  const plain = text?.trim() ?? '';
  if (!html || plain.length > STUB_MAX) return plain;
  const fromHtml = htmlToText(html);
  return !plain || fromHtml.length > plain.length * 3 ? fromHtml || plain : plain;
}

const firstMailbox = (address: Address | undefined) =>
  address?.group ? address.group[0] : address;

export async function parseLetter(raw: RawLetter): Promise<IncomingLetter> {
  const email = await PostalMime.parse(raw.source, {
    maxNestingDepth: 50,
    maxPartCount: 500,
    maxHeadersSize: 256 * 1024,
    maxRfc822NestingDepth: 3,
    maxForwardedAddresses: 200,
  });
  const headers: Record<string, string> = {};
  for (const { key, value } of email.headers) headers[key] ??= value;
  const from = firstMailbox(email.from) ?? firstMailbox(email.sender);
  const letter: Letter = {
    fromAddress: from?.address ?? '',
    fromName: from?.name || null,
    subject: email.subject ?? null,
    text: bodyText(email.text, email.html),
    headers,
    receivedAt: raw.receivedAt,
  };
  const reply = replyAddress(letter);
  return {
    letter,
    messageId: email.messageId ?? null,
    replyTo: reply !== letter.fromAddress ? reply : null,
    triage: triageByHeaders(letter),
  };
}

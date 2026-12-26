/**
 * Ссылки «открыть чат с клиентом, текст уже вставлен» (docs/CORE_V3.md, раздел 7). Номер берётся из
 * заявки: непонятный номер — нет ссылки, а не чат с чужим человеком.
 */

const PHONE = /\+?\d[\d\s().-]{6,}\d/u;

/** Номер с кодом страны без «+». `null` — не номер или страна не понятна. */
export function phoneDigits(contact: string): string | null {
  const found = PHONE.exec(contact)?.[0];
  if (!found) return null;
  const digits = found.replace(/\D/gu, '');
  if (found.startsWith('+')) return /^[1-9]\d{7,14}$/u.test(digits) ? digits : null;
  // Казахстан и Россия: «8 700 …», «7 700 …», «700 …».
  if (/^[78][3-9]\d{9}$/u.test(digits)) return `7${digits.slice(1)}`;
  if (/^[3-9]\d{9}$/u.test(digits)) return `7${digits}`;
  return null;
}

/** Все понятные номера в тексте: в заявке их бывает несколько. */
export function phonesIn(text: string): Set<string> {
  const phones = [...text.matchAll(new RegExp(PHONE, 'gu'))].map(([item]) => phoneDigits(item));
  return new Set(phones.filter((item) => item !== null));
}

export interface ChatLink {
  app: 'whatsapp' | 'telegram';
  url: string;
}

export function chatLinks(contact: string | null, text: string): ChatLink[] {
  const phone = contact === null ? null : phoneDigits(contact);
  if (!phone) return [];
  const query = text ? `?text=${encodeURIComponent(text)}` : '';
  return [
    { app: 'whatsapp', url: `https://wa.me/${phone}${query}` },
    { app: 'telegram', url: `https://t.me/+${phone}${query}` },
  ];
}

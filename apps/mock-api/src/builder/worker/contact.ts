/** Контакт клиента для записи (docs/AGENT_WORKER_V1.md, 5.2, пункт 2): телефон E.164 или почта. */

const EMAIL = /^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[^\s@<>]{2,24}$/;

export type Contact = { kind: 'phone' | 'email'; value: string };

export function normalizeContact(raw: string): Contact | null {
  const value = raw.trim();
  if (!value || value.length > 200) return null;
  if (value.includes('@')) {
    const email = value.toLowerCase();
    return EMAIL.test(email) ? { kind: 'email', value: email } : null;
  }
  if (!/^\+?[\d\s().-]+$/.test(value)) return null;
  const plus = value.startsWith('+');
  let digits = value.replace(/\D/g, '');
  // Российский номер с восьмёркой: 8 900 … → +7 900 …
  if (!plus && digits.length === 11 && digits.startsWith('8')) digits = `7${digits.slice(1)}`;
  if (digits.length < 10 || digits.length > 15 || digits.startsWith('0')) return null;
  return { kind: 'phone', value: `+${digits}` };
}

/** Номер WhatsApp из id посетителя `wa:<номер>`: чат и есть контакт. */
export function whatsappNumber(visitorId: string): string | null {
  const match = /^wa:(\d{10,15})$/.exec(visitorId);
  return match ? `+${match[1]}` : null;
}

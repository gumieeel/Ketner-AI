/**
 * Подпись вебхука по Standard Webhooks (docs/PAYMENTS_CORE.md, раздел 3): заголовки `webhook-id`,
 * `webhook-timestamp` (секунды Unix), `webhook-signature` — одна или несколько записей
 * `v1,<base64>` через пробел. Подписывается `{id}.{timestamp}.{сырое тело}` HMAC-SHA256; ключ —
 * секрет без `whsec_`, раскодированный из base64. Окно — 5 минут в обе стороны.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_TOLERANCE_SEC = 5 * 60;

function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
}

export function signWebhook(secret: string, id: string, timestamp: number, body: string | Buffer) {
  const payload = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.from(body)]);
  return `v1,${createHmac('sha256', secretKey(secret)).update(payload).digest('base64')}`;
}

export interface WebhookHeaders {
  id: string;
  timestamp: number;
}

type HeaderValue = string | string[] | undefined;
const first = (value: HeaderValue) => (Array.isArray(value) ? value[0] : value);

/**
 * Проверка подписи. null — подписи нет, неверна или событие вне окна. Сравнение — `timingSafeEqual`,
 * подходит любая запись `v1`.
 */
export function verifyWebhook(
  secret: string,
  rawBody: Buffer | undefined,
  headers: Record<string, HeaderValue>,
  nowMs: number = Date.now(),
): WebhookHeaders | null {
  const id = first(headers['webhook-id']);
  const stamp = first(headers['webhook-timestamp']);
  const signatures = first(headers['webhook-signature']);
  if (!rawBody || !secret || !id || !stamp || !signatures) return null;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id) || !/^\d{1,12}$/.test(stamp)) return null;
  const timestamp = Number(stamp);
  if (Math.abs(nowMs / 1000 - timestamp) > SIGNATURE_TOLERANCE_SEC) return null;
  const expected = Buffer.from(signWebhook(secret, id, timestamp, rawBody).slice(3), 'base64');
  for (const entry of signatures.split(' ')) {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) continue;
    const given = Buffer.from(value, 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return { id, timestamp };
    }
  }
  return null;
}

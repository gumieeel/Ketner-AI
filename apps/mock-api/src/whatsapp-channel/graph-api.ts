/**
 * WhatsApp Cloud API (Graph API Meta) для канала WhatsApp (docs/WHATSAPP_CHANNEL.md, разделы 2, 3, 10).
 *
 * Токен — только в заголовке `Authorization`: ни в ошибки, ни в логи он не попадает. Ошибка — только
 * код (`unauthorized`, `outside_window`, `network`, `http_<статус>`…), без текста ответа Meta и без
 * исходной ошибки fetch.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { GRAPH_API_VERSION } from './switch.js';

export class WhatsAppApiError extends Error {
  constructor(
    /**
     * `unauthorized` (190, 401: токен истёк или отозван), `number_unregistered` (133010),
     * `outside_window` (131047: окно 24 часа закрыто), `undeliverable` (131026),
     * `rate_limited` (130429, 131056), `payment_required` (131042), `restricted` (368),
     * `network` (исход неизвестен), `bad_response`, `meta_<код>`, `http_<статус>`.
     */
    readonly code: string,
  ) {
    super(`WhatsApp Cloud API: ${code}`);
    this.name = 'WhatsAppApiError';
  }
}

/** Коды ошибок Meta → код Ketner (справка Meta «Error codes», прочитана 09.12.2026). */
const META_CODES: Readonly<Record<number, string>> = {
  190: 'unauthorized',
  133010: 'number_unregistered',
  131047: 'outside_window',
  131026: 'undeliverable',
  130429: 'rate_limited',
  131056: 'rate_limited',
  131042: 'payment_required',
  368: 'restricted',
};

/** Код Ketner для кода ошибки Meta (вебхук `statuses[].errors[].code` и ответы API). */
export function metaErrorCode(code: unknown): string {
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) return 'unknown';
  return META_CODES[code] ?? `meta_${code}`;
}

const TIMEOUT_MS = 10_000;

async function call<T>(
  token: string,
  path: string,
  init: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
  fetchImpl: typeof fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`https://graph.facebook.com/${GRAPH_API_VERSION}/${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new WhatsAppApiError('network');
  }
  const data = (await response.json().catch(() => null)) as
    (T & { error?: { code?: unknown } }) | null;
  if (!response.ok) {
    const metaCode = data?.error?.code;
    if (typeof metaCode === 'number') throw new WhatsAppApiError(metaErrorCode(metaCode));
    throw new WhatsAppApiError(
      response.status === 401 ? 'unauthorized' : `http_${response.status}`,
    );
  }
  if (!data) throw new WhatsAppApiError('bad_response');
  return data;
}

export interface WhatsAppNumber {
  displayPhone: string;
  verifiedName: string | null;
}

/** Номер у Meta: как он выглядит и одобренное имя (карточка канала). */
export async function getPhoneNumber(
  token: string,
  phoneNumberId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppNumber> {
  const data = await call<{ display_phone_number?: unknown; verified_name?: unknown }>(
    token,
    `${phoneNumberId}?fields=display_phone_number,verified_name`,
    { method: 'GET' },
    fetchImpl,
  );
  const display = typeof data.display_phone_number === 'string' ? data.display_phone_number : '';
  if (display.length < 4 || display.length > 32) throw new WhatsAppApiError('bad_response');
  const name = typeof data.verified_name === 'string' ? data.verified_name.slice(0, 200) : null;
  return { displayPhone: display, verifiedName: name || null };
}

/** Подписать приложение на вебхуки аккаунта WhatsApp Business (WABA). Повтор безвреден. */
export async function subscribeApp(
  token: string,
  wabaId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await call(token, `${wabaId}/subscribed_apps`, { method: 'POST', body: {} }, fetchImpl);
}

/** Кнопка ответа: до 3 штук, подпись до 20 символов (справка Meta «Reply buttons»). */
export interface ReplyButton {
  id: string;
  title: string;
}

export const MAX_BUTTONS = 3;
export const MAX_BUTTON_TITLE = 20;
/** Текст сообщения с кнопками — до 1024 символов. */
export const MAX_INTERACTIVE_BODY = 1024;
/** Текст обычного сообщения — до 4096 символов. */
export const MAX_TEXT_BODY = 4096;

/**
 * Адрес клиента: номер (только цифры) — в `to`; BSUID (id клиента у бизнеса, если номер скрыт) —
 * в `recipient` (справка Meta «Business-scoped user IDs»).
 */
function addressee(waUser: string): Record<string, string> {
  return /^[0-9]{5,20}$/.test(waUser) ? { to: waUser } : { recipient: waUser };
}

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/**
 * Сообщение клиенту в окне 24 часа: текст, а если есть кнопки — сообщение с кнопками ответа
 * (не больше 3). Возвращает id сообщения Meta.
 */
export async function sendMessage(
  token: string,
  phoneNumberId: string,
  input: { waUser: string; text: string; buttons?: readonly ReplyButton[] },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const buttons = (input.buttons ?? []).slice(0, MAX_BUTTONS);
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    ...addressee(input.waUser),
    ...(buttons.length > 0
      ? {
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: clip(input.text, MAX_INTERACTIVE_BODY) },
            action: {
              buttons: buttons.map((button) => ({
                type: 'reply',
                reply: { id: button.id, title: clip(button.title, MAX_BUTTON_TITLE) },
              })),
            },
          },
        }
      : { type: 'text', text: { preview_url: false, body: clip(input.text, MAX_TEXT_BODY) } }),
  };
  const data = await call<{ messages?: Array<{ id?: unknown }> }>(
    token,
    `${phoneNumberId}/messages`,
    { method: 'POST', body },
    fetchImpl,
  );
  const id = data.messages?.[0]?.id;
  if (typeof id !== 'string') throw new WhatsAppApiError('bad_response');
  return id;
}

/**
 * Подпись вебхука (раздел 3): `X-Hub-Signature-256: sha256=<HMAC-SHA256 сырого тела ключом App
 * Secret>`. Сравнение за постоянное время; нет тела, подписи или секрета — `false`.
 */
export function verifyWebhookSignature(
  rawBody: Buffer | undefined,
  header: unknown,
  appSecret: string,
): boolean {
  if (!rawBody || !appSecret || typeof header !== 'string') return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(match[1]!, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

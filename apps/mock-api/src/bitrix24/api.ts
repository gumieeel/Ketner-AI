/**
 * Запросы к Bitrix24 владельца по входящему вебхуку (docs/BITRIX24.md, 2, 4 и 5).
 *
 * Секрет стоит в самом адресе запроса, поэтому адрес не попадает ни в ошибки, ни в логи: наружу
 * выходят только коды. Адрес принимается лишь из облачных зон Bitrix24 — заставить сервер обратиться
 * к чужому адресу ссылкой нельзя. Формат — по документации Bitrix24 на 26.12.2026.
 */

const TIMEOUT_MS = 15_000;

/** Части ссылки `https://<host>/rest/<userId>/<code>/`. `code` — секрет. */
export interface Bitrix24Webhook {
  host: string;
  userId: string;
  code: string;
}

const CLOUD_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.bitrix24\.(ru|kz|by|uz|com)$/;
/** После секрета Bitrix24 показывает пример метода (`profile.json`) — он отбрасывается. */
const WEBHOOK_PATH = /^\/rest\/(\d{1,10})\/([A-Za-z0-9]{8,64})(?:\/[a-z0-9.]*)?$/i;

/** `not_cloud` — ссылка на вебхук, но не облачного Bitrix24; `invalid` — это не ссылка вебхука. */
export function parseBitrix24Webhook(value: string): Bitrix24Webhook | 'invalid' | 'not_cloud' {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return 'invalid';
  }
  const path = WEBHOOK_PATH.exec(url.pathname);
  if (!path || url.protocol !== 'https:' || url.username || url.password) return 'invalid';
  // `url.host` — вместе с портом: у облака его нет.
  if (!CLOUD_HOST.test(url.host)) return 'not_cloud';
  return { host: url.host, userId: path[1]!, code: path[2]! };
}

export type Bitrix24ErrorCode =
  /** Вебхук удалён, истёк или неверен. */
  | 'unauthorized'
  /** У вебхука не отмечено право CRM. */
  | 'no_scope'
  /** Тариф Bitrix24 не даёт обращаться к нему извне. */
  | 'no_plan'
  /** У сотрудника, создавшего вебхук, нет прав. */
  | 'forbidden'
  | 'not_found'
  /** На этом Bitrix24 нет нужного метода. */
  | 'unsupported'
  | 'rate_limited'
  | 'unavailable'
  /** Данные не приняты: Bitrix24 ничего не изменил. */
  | 'rejected'
  | 'bad_response';

export class Bitrix24Error extends Error {
  constructor(readonly code: Bitrix24ErrorCode) {
    super(`Bitrix24: ${code}`);
    this.name = 'Bitrix24Error';
  }
}

/** Код и текст ошибки: `{error: {code, message, validation}}` у REST 3.0, строки — у прежнего. */
function errorOf(data: unknown): { codes: string; message: string } {
  const body = (data ?? {}) as { error?: unknown; error_description?: unknown };
  if (typeof body.error === 'object' && body.error !== null) {
    const { code, message, validation } = body.error as Record<string, unknown>;
    const inner = Array.isArray(validation)
      ? validation.map((item) => String((item as { code?: unknown } | null)?.code ?? ''))
      : [];
    return { codes: [String(code ?? ''), ...inner].join(' '), message: String(message ?? '') };
  }
  return { codes: String(body.error ?? ''), message: String(body.error_description ?? '') };
}

function classify(status: number, data: unknown): Bitrix24ErrorCode {
  const { codes, message } = errorOf(data);
  if (/insufficient_?scope/i.test(codes)) return 'no_scope';
  if (/FEATURE_NOT_AVAILABLE/i.test(codes)) return 'no_plan';
  if (/available only (on commercial plans|by subscription)/i.test(message)) return 'no_plan';
  if (status === 401) return 'unauthorized';
  if (status === 429 || /QUERY_?(TIME)?_?LIMIT|OPERATION_TIME_LIMIT/i.test(codes)) {
    return 'rate_limited';
  }
  if (status >= 500) return 'unavailable';
  if (/METHOD_?NOT_?FOUND/i.test(codes)) return 'unsupported';
  if (/ENTITYNOTFOUND|^NOT_FOUND/i.test(codes)) return 'not_found';
  if (status === 403 || /ACCESS_?DENIED/i.test(codes) || /^access denied/i.test(message)) {
    return 'forbidden';
  }
  return status >= 400 ? 'rejected' : 'bad_response';
}

export interface Bitrix24CallOptions {
  fetchImpl?: typeof fetch;
  /** Прежний REST: только для методов, которых в REST 3.0 нет. */
  classic?: boolean;
  /** Повтор с тем же ключом в течение суток вернёт прежний ответ, а не создаст второе. */
  idempotencyKey?: string;
}

/** Вызвать метод и вернуть `result`. Сбой — только `Bitrix24Error` с кодом. */
export async function callBitrix24(
  { host, userId, code }: Bitrix24Webhook,
  method: string,
  params: Record<string, unknown>,
  { fetchImpl = fetch, classic = false, idempotencyKey }: Bitrix24CallOptions = {},
): Promise<unknown> {
  let response: Response;
  let data: unknown;
  try {
    response = await fetchImpl(
      `https://${host}/rest/${classic ? '' : 'api/'}${userId}/${code}/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(params),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    data = await response.json().catch(() => undefined);
  } catch {
    // Причину не прикладываем: в ней может быть адрес с секретом.
    throw new Bitrix24Error('unavailable');
  }
  const body = data as { result?: unknown; error?: unknown } | null | undefined;
  if (response.ok && body && body.error === undefined && body.result !== undefined) {
    return body.result;
  }
  throw new Bitrix24Error(classify(response.status, data));
}

/**
 * Проверка ссылки перед сохранением: список воронок сделок. Доказывает адрес, секрет, право CRM,
 * тариф Bitrix24 и REST 3.0; право создавать сделки проверит проба сценария.
 */
export async function checkBitrix24(
  webhook: Bitrix24Webhook,
  options: Pick<Bitrix24CallOptions, 'fetchImpl'> = {},
): Promise<void> {
  const result = await callBitrix24(
    webhook,
    'crm.deal.category.list',
    { pagination: { limit: 1 } },
    options,
  );
  if (!Array.isArray((result as { items?: unknown } | null)?.items)) {
    throw new Bitrix24Error('bad_response');
  }
}

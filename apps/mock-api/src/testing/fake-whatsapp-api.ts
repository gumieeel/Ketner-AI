/**
 * Поддельный WhatsApp Cloud API (Graph API Meta) для тестов канала WhatsApp: номер, подписка
 * приложения, отправка сообщений. Отправленное — в `sent`; `failNext` — ошибка Meta на следующий
 * запрос отправки.
 */

export interface FakeSentMessage {
  phoneNumberId: string;
  to: string | null;
  recipient: string | null;
  type: 'text' | 'interactive';
  text: string;
  buttons: Array<{ id: string; title: string }>;
}

export function fakeWhatsAppApi(options: {
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhone?: string;
}) {
  const sent: FakeSentMessage[] = [];
  const subscribed: string[] = [];
  const authHeaders: string[] = [];
  let failNext: { status: number; code: number } | null = null;
  let counter = 0;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    authHeaders.push(auth);
    if (auth !== `Bearer ${options.accessToken}`) {
      return json(401, { error: { code: 190, message: 'Invalid OAuth access token.' } });
    }
    const path = url.pathname.replace(/^\/v[0-9.]+\//, '');
    if (init?.method === 'GET' && path === options.phoneNumberId) {
      return json(200, {
        display_phone_number: options.displayPhone ?? '+1 555-010-0000',
        verified_name: 'Test Number',
        id: options.phoneNumberId,
      });
    }
    if (init?.method === 'POST' && path === `${options.wabaId}/subscribed_apps`) {
      subscribed.push(options.wabaId);
      return json(200, { success: true });
    }
    if (init?.method === 'POST' && path === `${options.phoneNumberId}/messages`) {
      if (failNext) {
        const failure = failNext;
        failNext = null;
        return json(failure.status, { error: { code: failure.code, message: 'failure' } });
      }
      const body = JSON.parse(String(init.body)) as {
        to?: string;
        recipient?: string;
        type: 'text' | 'interactive';
        text?: { body: string };
        interactive?: {
          body: { text: string };
          action: { buttons: Array<{ reply: { id: string; title: string } }> };
        };
      };
      sent.push({
        phoneNumberId: options.phoneNumberId,
        to: body.to ?? null,
        recipient: body.recipient ?? null,
        type: body.type,
        text: body.type === 'text' ? body.text!.body : body.interactive!.body.text,
        buttons:
          body.type === 'interactive'
            ? body.interactive!.action.buttons.map((button) => button.reply)
            : [],
      });
      counter += 1;
      return json(200, {
        messaging_product: 'whatsapp',
        messages: [{ id: `wamid.out${counter}` }],
      });
    }
    return json(404, { error: { code: 100, message: 'Unknown path' } });
  };

  return {
    fetchImpl,
    sent,
    subscribed,
    authHeaders,
    failNext(status: number, code: number) {
      failNext = { status, code };
    },
  };
}

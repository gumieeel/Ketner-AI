import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRoute } from './test-utils';

// Отписка от писем о запуске агента (очередь J): только по нажатию кнопки, POST с id и подписью.
describe('/unsubscribe', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('открытие страницы ничего не отправляет; кнопка — POST и «Готово»', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      return Response.json({ ok: true });
    });
    renderRoute('/unsubscribe?u=user-1&t=0123456789abcdef0123456789abcdef');
    const button = await screen.findByRole('button', { name: 'Больше не присылать' });
    expect(calls.filter((call) => call.url.includes('/email/unsubscribe'))).toHaveLength(0);
    fireEvent.click(button);
    expect(await screen.findByTestId('unsubscribe-done')).toHaveTextContent(
      'Готово: писем о запуске больше не будет.',
    );
    const sent = calls.find((call) => call.url === '/api/email/unsubscribe')!;
    expect(sent.init.method).toBe('POST');
    expect(JSON.parse(String(sent.init.body))).toEqual({
      u: 'user-1',
      t: '0123456789abcdef0123456789abcdef',
    });
  });

  it('без подписи или с неверной — понятный отказ', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code: 'invalid_link' } }, { status: 400 }),
    );
    renderRoute('/unsubscribe');
    expect(await screen.findByRole('alert')).toHaveTextContent('Ссылка неверна или повреждена.');
  });
});

import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationTakeoverPanel, DeliveryNote } from '@/pages/solutions/conversation-takeover';
import { resetPreferences } from './test-utils';

// «Ответить самому» в WhatsApp (docs/OWNER_TAKEOVER.md, раздел 6a): окно 24 часа и причины недоставки.

function panel(lastCustomerAt: string | null, channel: 'whatsapp' | 'telegram' = 'whatsapp') {
  return render(
    <ConversationTakeoverPanel
      solutionId="b1"
      conversationId="c1"
      channel={channel}
      takeover={null}
      lastCustomerAt={lastCustomerAt}
      onTakeover={() => {}}
      onMessages={() => {}}
    />,
  );
}

describe('WhatsApp: «Ответить самому»', () => {
  beforeEach(() => {
    resetPreferences();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('окно открыто: кнопка активна, подсказка «ответить можно до …»', () => {
    panel('2026-12-14T10:00:00.000Z');
    expect(screen.getByRole('button', { name: 'Ответить самому' })).toBeEnabled();
    expect(screen.getByText(/WhatsApp: ответить можно до .*24 часа после/)).toBeVisible();
    expect(screen.queryByText(/больше 24 часов назад/)).toBeNull();
  });

  it('окно закрыто: кнопка активна, подсказка — ответ не уйдёт, пока клиент не напишет', () => {
    panel('2026-12-13T11:59:00.000Z');
    expect(screen.getByRole('button', { name: 'Ответить самому' })).toBeEnabled();
    expect(screen.getByText(/клиент писал больше 24 часов назад/)).toBeVisible();
  });

  it('Telegram и сайт — без подсказки про окно', () => {
    panel('2026-12-13T11:59:00.000Z', 'telegram');
    expect(screen.queryByText(/WhatsApp:/)).toBeNull();
  });

  it('причины недоставки: окно 24 часа и «стоп»', () => {
    const { rerender } = render(<DeliveryNote delivery="outside_window" />);
    expect(screen.getByText(/в WhatsApp прошло больше 24 часов/)).toBeVisible();
    rerender(<DeliveryNote delivery="stopped" />);
    expect(screen.getByText('Не доставлено: клиент отписался в WhatsApp.')).toBeVisible();
    rerender(<DeliveryNote delivery="sent" />);
    expect(screen.queryByText(/Не доставлено/)).toBeNull();
  });
});

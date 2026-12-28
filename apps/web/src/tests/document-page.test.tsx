import { screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRoute } from './test-utils';

// КП по ссылке клиента (docs/SKILLS_V4.md, 4.2): без входа, без меню сайта, текст — только текстом.
const SECRET = 'a'.repeat(43);
const offer = {
  business: { name: 'Окна Плюс', details: '+7 700 000-00-00' },
  title: 'Коммерческое предложение № 1 от 13 января 2027 г.',
  customer: '<img src=x onerror=alert(1)>',
  before: 'Здравствуйте, Марат!',
  after: '',
  lines: [{ title: 'Окно', qty: 3, unit: 'шт', price: 45_000, discount: 10, total: 121_500 }],
  total: 121_500,
  currency: 'KZT',
  footer: 'Предложение действует до 27 января 2027 г.',
};

describe('/d/:secret', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('показывает позиции, итог и файл; чужая разметка остаётся текстом', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json(offer);
    });
    const { container } = renderRoute(`/d/${SECRET}`);
    expect(await screen.findByRole('heading', { name: offer.title })).toBeInTheDocument();
    expect(calls).toContain(`/api/d/${SECRET}`);
    expect(screen.getByText(/3 шт × 45\s000/)).toHaveTextContent('скидка 10%');
    expect(screen.getAllByText(/121\s500/)).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Скачать PDF' })).toHaveAttribute(
      'href',
      `/api/d/${SECRET}/pdf`,
    );
    expect(screen.getByText(/onerror/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('ссылка отозвана — объяснение; сбой — можно повторить', async () => {
    let status = 500;
    vi.stubGlobal('fetch', async () => Response.json({ error: { code: 'x' } }, { status }));
    renderRoute(`/d/${SECRET}`);
    const again = await screen.findByRole('button', { name: 'Попробовать ещё раз' });
    status = 404;
    fireEvent.click(again);
    expect(
      await screen.findByRole('heading', { name: 'Ссылка больше не открывается' }),
    ).toBeInTheDocument();
  });
});

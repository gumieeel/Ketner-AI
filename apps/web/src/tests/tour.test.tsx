import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { tourSteps } from '@/features/tour/steps';
import { useTour } from '@/features/tour/store';
import { useWorkspace } from '@/features/workspace/store';
import { en } from '@/i18n/en';
import { ru } from '@/i18n/ru';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

/**
 * Быстрый обзор кабинета: предлагаем один раз, каждый шаг открывает настоящий раздел, о закрытых
 * разделах молчим, повторить можно из меню.
 */

const OWNER = { id: 'u1', email: 'owner@example.com', name: 'Ира', plan: 'free' };

const BOARD = {
  enabled: true,
  digest: false,
  currency: 'KZT',
  ready: true,
  deals: [],
  totals: [],
};

function server(open: { skills: boolean; scenarios: boolean }, user: object = OWNER) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const answers: Record<string, unknown> = {
      '/api/auth/me': { user },
      '/api/solutions/inbox': { items: [], counts: {} },
      '/api/solutions': { solutions: [] },
      ...(open.skills ? { '/api/deals': BOARD } : {}),
      ...(open.scenarios ? { '/api/scenarios': { scenarios: [] } } : {}),
    };
    const found = answers[pathname];
    return Response.json(found ?? { error: { code: 'not_found', message: '' } }, {
      status: found ? 200 : 404,
    });
  });
  useAuth.setState({ status: 'authenticated', token: 'owner-token', user: user as never });
}

const card = () => screen.findByRole('dialog', { name: /./ });
const next = () => fireEvent.click(screen.getByRole('button', { name: 'Дальше' }));

describe('быстрый обзор кабинета', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
    useTour.setState({ open: false, seen: {} });
    useWorkspace.setState({
      owner: null,
      skills: false,
      scenarios: false,
      waiting: null,
      askedAt: 0,
    });
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('предложение на «Сегодня», шаги открывают разделы, в конце — бот; второй раз не предлагаем', async () => {
    server({ skills: true, scenarios: true });
    const router = renderRoute('/today');
    await waitFor(() => expect(useWorkspace.getState().scenarios).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Показать' }));
    const steps = tourSteps({ skills: true, scenarios: true });
    expect(steps).toHaveLength(8);
    for (const [index, step] of steps.entries()) {
      const dialog = await screen.findByRole('dialog', { name: ru[step.title] });
      expect(dialog).toHaveTextContent(`${index + 1} из 8`);
      expect(dialog).toHaveTextContent(ru[step.text]);
      for (const say of step.says) expect(dialog).toHaveTextContent(ru[say]);
      // Раздел шага открылся за обзором: его закладка — текущая.
      await waitFor(() =>
        expect(
          [...document.querySelectorAll('[data-tour][aria-current="page"]')].map((link) =>
            link.getAttribute('href'),
          ),
        ).toContain(step.to),
      );
      if (index < steps.length - 1) next();
    }
    expect(screen.getByRole('link', { name: 'Привязать Telegram' })).toHaveAttribute(
      'href',
      '/settings#telegram',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Готово' }));
    await waitFor(() => expect(screen.queryByTestId('tour')).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Первый раз здесь?' })).toBeNull();
    router.unmount();

    // Новая вкладка того же человека: отметка в браузере осталась.
    useTour.setState({ open: false, seen: {} });
    renderRoute('/today');
    await screen.findByRole('link', { name: 'Рассказать о бизнесе' });
    expect(screen.queryByRole('heading', { name: 'Первый раз здесь?' })).toBeNull();
  });

  it('клавиатура: стрелки — вперёд и назад, Escape закрывает; отказ тоже помним', async () => {
    server({ skills: false, scenarios: false });
    const view = renderRoute('/today');
    fireEvent.click(await screen.findByRole('button', { name: 'Показать' }));
    await card();
    expect(screen.getByRole('button', { name: 'Дальше' })).toHaveFocus();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await screen.findByRole('dialog', { name: 'Входящие' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(await screen.findByRole('dialog', { name: 'Сегодня' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('tour')).toBeNull());
    view.unmount();

    // Другой человек на том же компьютере — предлагаем и ему; «Не нужно» закрывает насовсем.
    server({ skills: false, scenarios: false }, { ...OWNER, id: 'u2' });
    renderRoute('/today');
    fireEvent.click(await screen.findByRole('button', { name: 'Не нужно' }));
    expect(screen.queryByRole('heading', { name: 'Первый раз здесь?' })).toBeNull();
    expect(window.localStorage.getItem('ketner.tour.u2')).toBe('seen');
  });

  it('повтор из меню; привязан Telegram — «Открыть бота»', async () => {
    window.localStorage.setItem('ketner.tour.u1', 'seen');
    server({ skills: false, scenarios: false }, { ...OWNER, telegramChatId: 7 });
    renderRoute('/inbox');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Показать, что где' }))[0]!);
    for (let step = 1; step < 5; step += 1) {
      await waitFor(() => expect(screen.getByTestId('tour')).toHaveTextContent(`${step} из 5`));
      next();
    }
    const last = await screen.findByRole('dialog', { name: 'Telegram' });
    expect(within(last).getByRole('link', { name: 'Открыть бота' })).toHaveAttribute(
      'href',
      expect.stringContaining('https://t.me/'),
    );
  });

  it('о закрытых разделах и командах боту обзор молчит; у каждого шага есть оба языка', () => {
    const closed = tourSteps({ skills: false, scenarios: false });
    expect(closed.map(({ to }) => to)).toEqual([
      '/today',
      '/inbox',
      '/solutions',
      '/analyses',
      '/today',
    ]);
    expect(closed.flatMap(({ says }) => says)).toEqual([]);
    const noBot = tourSteps({ skills: true, scenarios: false });
    expect(noBot.flatMap(({ says }) => says)).toEqual([]);
    for (const skills of [true, false])
      for (const scenarios of [true, false])
        for (const { title, text, says } of tourSteps({ skills, scenarios }))
          for (const key of [title, text, ...says]) {
            expect(ru[key], key).toBeTruthy();
            expect(en[key], key).toBeTruthy();
          }
  });
});

import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { BotOverview, SolutionDetails, SolutionStatus } from '@/features/builder/api';
import { en } from '@/i18n/en';
import { ru } from '@/i18n/ru';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

// Пустые состояния с подсказкой, что делать дальше (очередь D2).

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function bot(status: SolutionStatus): SolutionDetails {
  return {
    solution: {
      id: 'b1',
      type: 'customer_bot',
      kind: 'assistant',
      template: 'customer_bot',
      bot: {
        slug: 'lisa-shop',
        greeting: 'Здравствуйте!',
        quickReplies: [],
        dailyCapCredits: 1000,
        corrections: [],
      },
      status,
      name: 'Лиса',
      currentVersion: 1,
      activeVersion: status === 'draft' ? null : 1,
      source: null,
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
    },
    config: {
      name: 'Лиса',
      purpose: '',
      instructions: '',
      tone: 'friendly',
      knowledge: '',
      examples: [],
      restrictions: [],
      language: 'ru',
    },
    versions: [{ number: 1, createdAt: '2026-11-01T10:00:00.000Z' }],
    cases: [],
    run: null,
    readiness: { ready: true },
    testQuote: null,
  };
}

/** Сервер кабинета: бот без разговоров, заявок и записей. */
function serve(details: SolutionDetails | null) {
  const overview: BotOverview = {
    settings: details?.solution.bot ?? (null as never),
    today: { replies: 0, credits: 0, newLeads: 0 },
    publicUrl: 'https://ketner.org/b/lisa-shop',
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace(
      /^\/api\/solutions/,
      '',
    );
    const method = (init.method ?? 'GET').toUpperCase();
    if (path === '' && method === 'GET') return json(200, { solutions: [] });
    if (path === '/templates') return json(200, { templates: [] });
    if (details && path === '/b1') return json(200, details);
    if (details && path === '/b1/bot') return json(200, overview);
    if (path === '/b1/leads') return json(200, { leads: [] });
    if (path === '/b1/conversations') return json(200, { conversations: [] });
    return json(404, { error: { code: 'not_found', message: '' } });
  });
}

describe('пустые состояния: что делать дальше', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('нет агентов: три шага и ссылки на заготовки ниш и анализ', async () => {
    serve(null);
    renderRoute('/solutions');
    const title = await screen.findByText('Агентов пока нет');
    const box = title.parentElement!;
    expect(within(box).getAllByRole('listitem')).toHaveLength(3);
    expect(within(box).getByRole('link', { name: 'Выбрать сферу' })).toHaveAttribute(
      'href',
      '/solutions/new',
    );
    expect(within(box).getByRole('link', { name: 'Начать с анализа' })).toHaveAttribute(
      'href',
      '/',
    );
  });

  it('работающий агент без разговоров и заявок: поделиться ссылкой, написать как клиент', async () => {
    serve(bot('active'));
    renderRoute('/solutions/b1');
    expect(await screen.findByText(/Поделитесь ссылкой на агента/)).toBeVisible();
    expect(screen.getByText(/Проверьте сами: напишите агенту как клиент/)).toBeVisible();
    const links = screen.getAllByRole('link', { name: 'Написать агенту как клиент' });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute('href', 'https://ketner.org/b/lisa-shop');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(screen.queryByRole('link', { name: 'Перейти к запуску' })).toBeNull();
  });

  it('черновик: разговоров и заявок не будет до запуска — ссылка на шаг «Запуск»', async () => {
    serve(bot('draft'));
    renderRoute('/solutions/b1');
    expect(await screen.findByText(/Агент ещё не запущен/)).toBeVisible();
    expect(screen.getByText(/Заявки появятся, когда агент заработает/)).toBeVisible();
    for (const link of screen.getAllByRole('link', { name: 'Перейти к запуску' }))
      expect(link).toHaveAttribute('href', '/solutions/b1/launch');
    expect(screen.queryByRole('link', { name: 'Написать агенту как клиент' })).toBeNull();
  });

  it('на паузе: «включите», без ссылки на мастер', async () => {
    serve(bot('paused'));
    renderRoute('/solutions/b1');
    expect(
      await screen.findByText(/Агент на паузе — клиенты пока не могут ему писать/),
    ).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Перейти к запуску' })).toBeNull();
  });

  it('тексты подсказок — на обоих языках и без обещаний продаж', () => {
    const keys = Object.keys(ru).filter(
      (key) =>
        key.startsWith('builder.list.empty.') ||
        key.startsWith('builder.bot.empty.') ||
        /^builder\.bot\.(conversations|leads|booking)\.empty/.test(key),
    );
    expect(keys.length).toBeGreaterThanOrEqual(15);
    for (const key of keys) {
      const value = (en as Record<string, string>)[key];
      expect(value, key).toBeTruthy();
      expect(`${(ru as Record<string, string>)[key]} ${value}`, key).not.toMatch(
        /конверси|продаж|conversion|sales|%/i,
      );
    }
  });
});

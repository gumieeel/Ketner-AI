import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from 'react-router-dom';
import { ThemeSync } from '@/app/theme-sync';
import { AuthProvider } from '@/features/auth/auth-provider';
import { RELEASES } from '@/features/content/changelog';
import { FAQ_ITEMS } from '@/features/content/faq';
import { LEGAL_PATHS, LEGAL_UPDATED, type LegalPageId } from '@/features/content/legal';
import type { Language } from '@/features/preferences/preferences-store';
import { setPrerenderLanguage } from '@/i18n';
import { setSiteFeatures, type SiteFeatures } from '@/lib/features';
import { SEO_PAGES } from '@/lib/seo-pages';
import { routes } from '@/router/routes';
import { productSwitch } from '@/lib/product-switches';

/**
 * Предварительная отрисовка открытых страниц для поисковиков (запускает scripts/prerender.mjs).
 *
 * Поисковый робот, особенно Яндекс, часто индексирует только исходный HTML. Без этого у SPA в `<body>`
 * пустой `<div id="root">`: ни текста, ни внутренних ссылок. Здесь та же страница, что видит
 * гость (русский язык, тёмная тема), рендерится в HTML при сборке; сервер вставляет её в `#root`,
 * а браузер после загрузки скриптов заменяет её живым приложением (main.tsx).
 */

/** Адреса для отрисовки — все открытые страницы из seo-pages.json. */
export const PRERENDER_PATHS: readonly string[] = SEO_PAGES.map((page) => page.path);

/**
 * Дополнительные варианты страниц: главная при включённой платформе решений (сервер отдаёт её вместо
 * обычной, когда задан DISCOVERY_ENABLED) и английские версии страниц с `en` в seo-pages.json —
 * правовые страницы по адресу `?lang=en` (apps/mock-api/src/app.ts).
 */
export const PRERENDER_VARIANTS: ReadonlyArray<{
  key: string;
  path: string;
  features: SiteFeatures;
  language?: Language;
}> = [
  { key: 'discovery:/', path: '/', features: { discovery: true } },
  ...SEO_PAGES.filter((page) => page.en).map((page) => ({
    key: `en:${page.path}`,
    path: page.path,
    features: { discovery: false },
    language: 'en' as const,
  })),
];

/**
 * Настоящие даты изменения страниц для <lastmod> в sitemap.xml: последний выпуск в журнале обновлений
 * и редакции правовых текстов. У остальных страниц даты нет, и sitemap её не пишет.
 */
export const PAGE_LASTMODS: Readonly<Record<string, string>> = {
  '/changelog': RELEASES.map((release) => release.date).reduce((a, b) => (a > b ? a : b)),
  ...Object.fromEntries(
    Object.entries(LEGAL_PATHS).map(([id, path]) => [path, LEGAL_UPDATED[id as LegalPageId]]),
  ),
};

/** JSON для <script type="application/ld+json">: `<` экранируется, чтобы строка не закрыла тег. */
function jsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** Разметка вопросов и ответов (Schema.org FAQPage) — те же вопросы, что на главной. */
function faqHead(): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: FAQ_ITEMS.map((item) => ({
      '@type': 'Question',
      name: item.q.ru,
      acceptedAnswer: { '@type': 'Answer', text: item.a.ru },
    })),
  };
  return `<script type="application/ld+json">${jsonLd(data)}</script>`;
}

export async function render(
  url: string,
  features: SiteFeatures = { discovery: false },
  language: Language = 'ru',
): Promise<{ html: string; head: string; status: number }> {
  setSiteFeatures(features);
  setPrerenderLanguage(language === 'ru' ? null : language);
  try {
    return await renderPage(url, features);
  } finally {
    setSiteFeatures(null);
    setPrerenderLanguage(null);
  }
}

async function renderPage(
  url: string,
  features: SiteFeatures,
): Promise<{ html: string; head: string; status: number }> {
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request(new URL(url, 'https://ketner.org')));
  if (context instanceof Response) {
    return { html: '', head: '', status: context.status };
  }
  const router = createStaticRouter(handler.dataRoutes, context);
  const html = renderToString(
    <StrictMode>
      <AuthProvider>
        <ThemeSync>
          <StaticRouterProvider router={router} context={context} hydrate={false} />
        </ThemeSync>
      </AuthProvider>
    </StrictMode>,
  );
  // Вопросы и ответы живут на главной агрегатора и на странице кредитов.
  // Вопросы и ответы — о чате; чат закрыт (lib/product-switches.ts) — разметки FAQ нет.
  const head =
    productSwitch('chat') && ((url === '/' && !features.discovery) || url === '/pricing')
      ? faqHead()
      : '';
  return { html, head, status: context.statusCode };
}

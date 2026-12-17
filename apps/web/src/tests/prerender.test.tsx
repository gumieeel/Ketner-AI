import { PRERENDER_PATHS, PRERENDER_VARIANTS, render } from '@/entry-prerender';
import { seoTitleFor } from '@/lib/seo-pages';
import { setProductSwitchesForTests } from '@/lib/product-switches';

// Закрытые возможности (lib/product-switches.ts): здесь проверяется их спящий код.
setProductSwitchesForTests({ chat: true });

/**
 * Открытые страницы отрисовываются в HTML при сборке (scripts/prerender.mjs). Если страница начнёт
 * обращаться к window или localStorage при отрисовке, сборка на Render упадёт — тест ловит это раньше.
 */
describe('предварительная отрисовка для поисковиков', () => {
  it('каждая открытая страница отрисовывается с заголовком h1', async () => {
    expect(PRERENDER_PATHS).toContain('/');
    expect(PRERENDER_PATHS).toContain('/pricing');
    for (const path of PRERENDER_PATHS) {
      const { html, status } = await render(path);
      expect(status, path).toBe(200);
      expect(html, path).toMatch(/<h1[\s>]/);
      expect(html, path).not.toMatch(/Страница не найдена/);
    }
  });

  it('главная получает разметку вопросов и ответов', async () => {
    const { head, html } = await render('/');
    expect(head).toContain('"@type":"FAQPage"');
    expect(html).toContain('href="/pricing"');
  });

  it('заголовок вкладки берётся из того же списка, что у сервера', () => {
    expect(seoTitleFor('/pricing/')).toMatch(/^Тарифы Ketner AI/);
    expect(seoTitleFor('/chat')).toBeUndefined();
    expect(seoTitleFor('/privacy', undefined, 'en')).toBe('Privacy Policy — Ketner AI');
    // У страниц без английской версии — русский заголовок и при английском языке.
    expect(seoTitleFor('/pricing', undefined, 'en')).toMatch(/^Тарифы Ketner AI/);
  });

  it('правовые страницы — ещё и на английском (`?lang=en`, проверка приложения Google)', async () => {
    const english = PRERENDER_VARIANTS.filter((variant) => variant.language === 'en');
    expect(english.map((variant) => variant.key).sort()).toEqual([
      'en:/data-deletion',
      'en:/payment-terms',
      'en:/privacy',
      'en:/terms',
    ]);
    const privacy = await render('/privacy', { discovery: false }, 'en');
    expect(privacy.status).toBe(200);
    expect(privacy.html).toMatch(/<h1[^>]*>Privacy Policy<\/h1>/);
    expect(privacy.html).toContain('Google API Services User Data Policy');
    expect(privacy.html).toContain('calendar.app.created');
    expect(privacy.html).not.toContain('Политика конфиденциальности</h1>');
    // После отрисовки язык возвращается к русскому — следующие страницы не задеты.
    expect((await render('/privacy')).html).toMatch(/Политика конфиденциальности<\/h1>/);
  });
});

import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { FAQ_ITEMS } from '@/features/content/faq';
import {
  CUSTOMER_TELEGRAM_CHANNEL_LIVE,
  GOOGLE_CALENDAR_TEMPLATE_LIVE,
  NOTION_TEMPLATE_LIVE,
  STARTING_PRICE,
  TIERS,
} from '@/features/billing/tiers';
import { RELEASES, ROADMAP } from '@/features/content/changelog';
import { KNOWN_ISSUES } from '@/features/content/known-issues';
import { HOME_FAQ, IMPLEMENTATION } from '@/features/discovery/home-content';
import { en } from '@/i18n/en';
import { ru } from '@/i18n/ru';
import { setSiteFeatures } from '@/lib/features';
import { installFakeApi } from './fake-api';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

/**
 * Тексты сайта о прежнем продукте (Group 2): мультимодельный чат, кредиты без подписки, звёзды.
 * Сейчас продукт — ИИ-агенты для бизнеса: бесплатно создать, тариф на аккаунт за работающие решения.
 */
const OLD_PRODUCT = /без подписки|в одном чате|звёзд|⭐|Ketner Code|кредит/i;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('тексты о продукте', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('вход: рядом с формой пример дня бизнеса, а не «все модели без подписки»', async () => {
    renderRoute('/login');
    expect(await screen.findByText(/^Пример дня: /)).toBeInTheDocument();
    expect(screen.queryByText(/Все AI-модели/)).toBeNull();
  });

  it('главная: блок цен и вопрос «Сколько это стоит?» — тариф от младшей цены, без кредитов', async () => {
    renderRoute('/');
    const pricing = (await screen.findByRole('heading', { level: 2, name: 'Цены' })).closest(
      'section',
    )!;
    expect(pricing).toHaveTextContent(`от ${STARTING_PRICE} в месяц`);
    expect(pricing.textContent).not.toMatch(OLD_PRODUCT);
    const price = HOME_FAQ.find((item) => item.id === 'price')!;
    expect(price.a.ru).toContain(`от ${STARTING_PRICE} в месяц`);
    expect(price.a.ru).not.toMatch(OLD_PRODUCT);
    expect(price.a.en).not.toMatch(/credits|no subscription/i);
    expect(STARTING_PRICE).toBe(`$${Math.min(...TIERS.map((tier) => tier.priceUsd))}`);
  });

  it('«О проекте»: платформа ИИ-агентов, без чата, кредитов и звёзд', async () => {
    renderRoute('/about');
    const article = (await screen.findByRole('heading', { level: 1, name: 'О проекте' })).closest(
      'article',
    )!;
    expect(article).toHaveTextContent(/платформа ИИ-агентов для малого и среднего бизнеса/);
    expect(article).toHaveTextContent(`тариф на аккаунт от ${STARTING_PRICE} в месяц`);
    expect(within(article).getByRole('link', { name: '«Тарифы»' })).toHaveAttribute(
      'href',
      '/pricing',
    );
    // В истории закрытие чата и Ketner Code — факт; предложения о кредитах, звёздах и чате нет.
    expect(article.textContent).not.toMatch(/без подписки|в одном чате|звёзд|⭐|кредит/i);
    // Решение владельца 25.11: «ИИ-агент для клиентов», не «бот для клиентов».
    // История на странице («стал платформой… боты для клиентов») — как было, её не переписываем.
    expect(article).toHaveTextContent(/помогает создать помощника или ИИ-агента для клиентов/);
    expect(article).toHaveTextContent(/ИИ-агент для клиентов отвечает на частые вопросы/);
  });

  it('название «ИИ-агент для клиентов» в публичных текстах (RU/EN), кроме истории изменений', () => {
    const home = HOME_FAQ.flatMap((item) => [item.q.ru, item.q.en, item.a.ru, item.a.en]).join(' ');
    const implementation = IMPLEMENTATION.map((step) => `${step.text.ru} ${step.text.en}`).join(
      ' ',
    );
    const texts = [home, implementation, ...Object.values(ru), ...Object.values(en)];
    for (const text of texts) {
      expect(text).not.toMatch(/[Бб]от[а-я]* для клиентов|customer bots?\b/);
    }
    expect(implementation).toMatch(/ИИ-агент для клиентов, личный помощник/);
    // Отчёт без служебных подписей: вместо «Готовая автоматизация: …» — честная метка.
    expect(Object.keys(ru).some((key) => key.startsWith('analysis.recipe.'))).toBe(false);
    expect(ru['analysis.launch.now']).toBe('Запускается сейчас');
    expect(ru['analysis.launch.soon']).toBe('Скоро');
    expect(en['analysis.launch.now']).toBe('Launches now');
    // Схема в кабинете: заголовок и подпись для экранных дикторов.
    expect(ru['builder.bot.diagram.title']).toBe('Как работает агент');
    expect(en['builder.bot.diagram.title']).toBe('How the agent works');
    expect(ru['builder.bot.diagram.label']).toBe('Схема работы агента');
    expect(en['builder.bot.diagram.label']).toBe('Agent process diagram');
  });

  it('отчёт анализа говорит словами покупателя: без служебных слов (RU/EN)', () => {
    // Анализ v2, B3 (docs/ANALYSIS_V2.md §3): «рецепт», «выполнимость», «каталог» и т. п. — внутренние
    // слова; человеку они ничего не говорят. Сметы и «под ключ» отчёт не показывает вовсе.
    const BANNED =
      /рецепт|выполнимост|реализуемост|capabilit|каталог|смет|под ключ|коммерческ[а-яё]* предложени|recipe|feasib|turnkey|commercial proposal/i;
    for (const dict of [ru, en]) {
      const hits = Object.entries(dict).filter(
        ([key, value]) => key.startsWith('analysis.') && BANNED.test(value),
      );
      expect(hits).toEqual([]);
    }
    expect(ru['analysis.groups.main']).toBe('Главное, что стоит автоматизировать');
    expect(ru['analysis.groups.today']).toBe('Можно запустить сегодня');
    expect(ru['analysis.groups.other']).toBe('Что ещё можно сделать');
  });

  it('«Что нового»: «Проверка агента», «Границы», оценка ответов, вопросы без ответа в сводке', () => {
    const [trial, check, boundaries, ratings, latest, summary] = RELEASES;
    expect(trial?.title).toBe('7 дней бесплатно');
    expect(trial!.items.map((item) => item.text).join(' ')).toMatch(/без карты и без списаний/);
    expect(ROADMAP.join(' ')).not.toMatch(/Пробный период/);
    expect(check?.date).toBe('2026-12-11');
    expect(check?.title).toBe('«Проверка агента» после каждого изменения');
    const checkText = check!.items.map((item) => item.text).join(' ');
    expect(checkText).toMatch(/через минуту после изменения настроек/);
    expect(checkText).toMatch(/не чаще 5 раз в сутки/);
    expect(checkText).toMatch(/до 20/);
    expect(boundaries?.title).toBe('«Границы» агента в мастере');
    expect(boundaries!.items.map((item) => item.text).join(' ')).toMatch(
      /когда передавать разговор человеку/,
    );
    expect(ratings?.date).toBe('2026-12-11');
    expect(ratings?.title).toBe('Оценка ответов агента в «Диалогах»');
    expect(ratings!.items.map((item) => item.text).join(' ')).toMatch(/После 👎 сразу открывается/);
    expect(latest?.date).toBe('2026-12-11');
    expect(latest?.title).toBe('Вопросы без ответа — в сводке за неделю');
    const added = latest!.items.map((item) => item.text).join(' ');
    expect(added).toMatch(/«Вопросы без ответа»/);
    expect(added).toMatch(/в «Диалогах» или в «Исправленных ответах»/);
    expect(added).toMatch(/Вопросы считаются с этого обновления/);

    expect(summary?.date).toBe('2026-12-09');
    expect(summary?.title).toBe('Сводка заявок за неделю на почту');
    const text = summary!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/По понедельникам/);
    expect(text).toMatch(/В неделю без заявок письма нет/);
    expect(text).toMatch(/в настройках, в разделе «Письма»/);
  });

  it('«Что нового»: заявки в Google Календарь (09.12)', () => {
    const latest = RELEASES.find((item) => item.title === 'Заявки — в ваш Google Календарь');
    expect(latest?.date).toBe('2026-12-09');
    expect(latest?.title).toBe('Заявки — в ваш Google Календарь');
    const text = latest!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/«Подключить Google»/);
    expect(text).toMatch(/«Создавать события»/);
    expect(text).toMatch(/«Заявки Ketner»/);
    expect(text).toMatch(/«Создать календарь снова»/);
    expect(text).toMatch(/«Дописать пропущенные»/);
    expect(text).toMatch(/Таблица и Календарь на одном аккаунте Google занимают одно место/);
    // Gmail ждёт проверки Google — запись его не обещает как готовый.
    expect(text).toMatch(/Gmail появится позже/);
  });

  it('«Что нового»: заявки в Notion (06.12)', () => {
    const latest = RELEASES.find((item) => item.date === '2026-12-06');
    expect(latest?.title).toBe('Заявки — в вашу базу Notion');
    const text = latest!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/«Подключить Notion»/);
    expect(text).toMatch(/«Отправлять заявки в Notion»/);
    expect(text).toMatch(/«Дописать пропущенные»/);
    expect(text).toMatch(/внешний сервис тарифа, как Google Таблица/);
  });

  it('«Что нового»: агент в вашем боте Telegram (03.12)', () => {
    const latest = RELEASES.find((item) => item.date === '2026-12-03');
    expect(latest?.title).toBe('Агент отвечает в вашем боте Telegram');
    const text = latest!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/@BotFather/);
    expect(text).toMatch(/«Ваш бот в Telegram»/);
    expect(text).toMatch(/внешним сервисом не считается/);
    expect(text).toMatch(/«Диалоги» → «Удалить разговор»/);
  });

  it('«Что нового»: внешние сервисы в тарифах (25.11)', () => {
    const latest = RELEASES.find((item) => item.date === '2026-11-25');
    expect(latest?.title).toBe('Внешние сервисы в тарифах');
    const text = latest!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/В тарифе Start теперь 1 внешний сервис/);
    expect(text).toMatch(
      /Каналы \(страница бота, кнопка на сайте, позже — ваш бот в Telegram\) сервисами не считаются/,
    );
    expect(text).toMatch(/заявки не теряются/);
    expect(text).toMatch(/после продления заявки допишутся сами/);
  });

  it('канал «ваш бот в Telegram»: пока не открыт — «позже», открыт — без «позже» (тарифы, FAQ)', () => {
    const texts = [
      ...RELEASES[0]!.items.map((item) => item.text),
      ru['pricing.terms.serviceText'],
      en['pricing.terms.serviceText'],
      ru['pricing.tiersLead'],
      en['pricing.tiersLead'],
      ru['pricing.terms.solutionText'],
      en['pricing.terms.solutionText'],
      ...FAQ_ITEMS.flatMap((item) => [item.a.ru, item.a.en]),
      ...HOME_FAQ.flatMap((item) => [item.a.ru, item.a.en]),
    ];
    for (const text of texts) {
      if (CUSTOMER_TELEGRAM_CHANNEL_LIVE) {
        // Канал включили — «позже» больше не правда.
        expect(text).not.toMatch(/позже — ваш бот в Telegram|later, your Telegram bot/);
        continue;
      }
      // Каждое упоминание бота клиента в Telegram — с «позже».
      const mentions = text.match(/(?:ваш бот в Telegram|your Telegram bot)/g) ?? [];
      const later = text.match(/(?:позже — ваш бот в Telegram|later, your Telegram bot)/g) ?? [];
      expect(later.length).toBe(mentions.length);
    }
    if (CUSTOMER_TELEGRAM_CHANNEL_LIVE) {
      expect(ru['pricing.terms.serviceText']).toMatch(
        /ваш бот в Telegram\) сервисами не считаются/,
      );
      expect(en['pricing.terms.serviceText']).toMatch(/your Telegram bot\) are not services/);
      expect(ru['pricing.tiersLead']).toMatch(/в вашем боте Telegram/);
      expect(en['pricing.tiersLead']).toMatch(/in your Telegram bot/);
      const channels = FAQ_ITEMS.find((item) => item.id === 'channels')!;
      expect(channels.a.ru).toMatch(/@BotFather.*«Ваш бот в Telegram»/);
      expect(channels.a.en).toMatch(/@BotFather.*“Your Telegram bot”/);
      expect(channels.a.ru).toMatch(/внешними сервисами не считаются/);
      const home = HOME_FAQ.find((item) => item.id === 'channels')!;
      expect(home.a.ru).toMatch(/в вашем боте Telegram.*@BotFather/);
      expect(home.a.en).toMatch(/in your Telegram bot.*@BotFather/);
    } else {
      expect(ru['pricing.terms.serviceText']).toMatch(/позже — ваш бот в Telegram/);
      expect(en['pricing.terms.serviceText']).toMatch(/later, your Telegram bot/);
    }
  });

  it('шаблон «Заявка → Notion»: открыт — Notion назван в тарифах, FAQ и кабинете (RU/EN)', () => {
    const named = [
      ru['pricing.terms.serviceText'],
      en['pricing.terms.serviceText'],
      ru['builder.bot.lead'],
      en['builder.bot.lead'],
      ru['wizard.connections.crm.description'],
      en['wizard.connections.crm.description'],
      ru['builder.bot.conversations.deleteConfirm'],
      en['builder.bot.conversations.deleteConfirm'],
    ];
    const leads = FAQ_ITEMS.find((item) => item.id === 'leads');
    if (NOTION_TEMPLATE_LIVE) {
      for (const text of named) expect(text).toMatch(/Notion/);
      expect(leads?.a.ru).toMatch(/записью в базу Notion.*в разделе «Заявки» агента/);
      expect(leads?.a.en).toMatch(/a record in a Notion database.*Requests section/);
      expect(leads?.a.ru).toMatch(/каждый — один внешний сервис тарифа/);
    } else {
      // Выключили для всех (N8N_TEMPLATES.md, раздел 12): сайт не обещает Notion.
      for (const text of named) expect(text).not.toMatch(/Notion/);
      expect(JSON.stringify(leads ?? '')).not.toMatch(/Notion/);
    }
  });

  it('шаблон «Заявка → Google Календарь»: открыт — Календарь назван в тарифах, FAQ и кабинете (RU/EN)', () => {
    const named = [
      ru['pricing.terms.serviceText'],
      en['pricing.terms.serviceText'],
      ru['builder.bot.lead'],
      en['builder.bot.lead'],
      ru['wizard.connections.crm.description'],
      en['wizard.connections.crm.description'],
      ru['builder.bot.conversations.deleteConfirm'],
      en['builder.bot.conversations.deleteConfirm'],
    ];
    const leads = FAQ_ITEMS.find((item) => item.id === 'leads');
    if (GOOGLE_CALENDAR_TEMPLATE_LIVE) {
      for (const text of named) expect(text).toMatch(/Google (Календар|Calendar)/);
      expect(leads?.a.ru).toMatch(/событием «Связаться» в Google Календаре/);
      expect(leads?.a.en).toMatch(/a “Contact” event in Google Calendar/);
      expect(leads?.a.ru).toMatch(/Таблица и Календарь на одном аккаунте Google — одно место/);
    } else {
      // Выключили для всех (N8N_GOOGLE_TEMPLATES.md, раздел 9): сайт не обещает Календарь.
      for (const text of named) expect(text).not.toMatch(/Google (Календар|Calendar)/);
      expect(JSON.stringify(leads ?? '')).not.toMatch(/Google (Календар|Calendar)/);
    }
    // Gmail открывается отдельно, после проверки Google: публичные тексты его не обещают.
    for (const text of named) expect(text).not.toMatch(/Gmail/);
    expect(JSON.stringify(leads ?? '')).not.toMatch(/Gmail/);
  });

  it('«Что нового»: заявки в Google Таблицу (шаг 5b)', () => {
    const release = RELEASES.find((item) => item.date === '2026-11-23');
    expect(release?.title).toBe('Заявки — в вашу Google Таблицу');
    const text = release!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/«Записывать заявки в Google Таблицу»/);
    expect(text).toMatch(/Дописать пропущенные/);
    expect(text).toMatch(/Resend/);
  });

  it('«Что нового»: тарифы вместо кредитов, условия возврата за пакеты сохранены', () => {
    const release = RELEASES.find((item) => item.date === '2026-11-20');
    expect(release?.title).toBe('Тарифы вместо кредитов');
    const text = release!.items.map((item) => item.text).join(' ');
    expect(text).toMatch(/Пакеты кредитов больше не продаются/);
    expect(text).toMatch(/автоматических списаний нет/);
    expect(text).toMatch(/в течение 14 дней, пока из пакета ничего не потрачено/);
  });

  it('«Что нового»: запись о переходе на ИИ-агентов с тарифами из каталога; планы — без чата', () => {
    const release = RELEASES.find((item) => item.date === '2026-11-17');
    expect(release?.title).toBe('Ketner — ИИ-агенты для бизнеса');
    const text = release!.items.map((item) => item.text).join(' ');
    for (const tier of TIERS) expect(text).toContain(`${tier.name} — $${tier.priceUsd}`);
    expect(text).toMatch(/Общий чат с моделями, Ketner Code, генерация картинок/);
    expect(text).toMatch(/Оплата звёздами Telegram больше не принимается/);
    expect(ROADMAP.join(' ')).not.toMatch(/чат|Gemini|WhatsApp/i);
  });

  it('«Статус»: компоненты без чата, Code и API; известная проблема — об оплате тарифа', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/status')
        return json(200, {
          state: 'operational',
          checkedAt: '2026-11-17T10:00:00.000Z',
          components: [
            { id: 'site', state: 'operational' },
            { id: 'database', state: 'operational' },
            { id: 'models', state: 'operational' },
            { id: 'images', state: 'unavailable', note: 'Раздел закрыт' },
            { id: 'payments', state: 'operational' },
            { id: 'telegram', state: 'operational' },
          ],
        });
      return json(404, {});
    });
    renderRoute('/status');
    expect(await screen.findByText('Модели ИИ для анализа, помощников и ботов')).toBeVisible();
    expect(screen.getByText('Аккаунты, анализы и решения')).toBeVisible();
    expect(screen.getByText('Раздел закрыт')).toBeVisible();
    expect(document.body.textContent).not.toMatch(
      /Ketner Code|чат, |API для|Оплата только криптовалютой/,
    );
    const payment = KNOWN_ISSUES.find((issue) => issue.id === 'payment-methods')!;
    expect(payment.title).toBe('Оплаты тарифа на сайте пока нет');
  });

  it('настройки: без раздела кредитов и без звёзд в описании Telegram', async () => {
    useAuth.setState({
      status: 'authenticated',
      token: 't',
      user: {
        id: 'u1',
        email: 'u1@example.com',
        name: 'Анна',
        plan: 'free',
        createdAt: '2026-11-01T10:00:00.000Z',
      } as never,
    });
    installFakeApi();
    renderRoute('/settings');
    expect(await screen.findByRole('heading', { level: 1, name: 'Настройки' })).toBeInTheDocument();
    expect(screen.getByText('Профиль, внешний вид и вход')).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Разделы настроек' });
    expect(within(nav).queryByText('Кредиты')).toBeNull();
    expect(within(nav).queryByText('GitHub')).toBeNull();
    expect(screen.queryByText(/Остаток, кредиты/)).toBeNull();
    expect(
      screen.getByText(
        'Вход без пароля, уведомления и возвраты прежних платежей — в боте Ketner в Telegram.',
      ),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Robo_kassa|оплата звёздами|Ketner Code/);
  });
});

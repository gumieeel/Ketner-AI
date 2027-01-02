import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLegalDocument,
  LEGAL_PATHS,
  REFUND_DAYS,
  type LegalPageId,
} from '@/features/content/legal';
import { KNOWN_ISSUES } from '@/features/content/known-issues';
import { TIERS } from '@/features/billing/tiers';
import { usePreferences } from '@/features/preferences/preferences-store';
import { installFakeApi } from './fake-api';
import { renderRoute, resetAuth, resetChat, resetPreferences } from './test-utils';

const IDS = Object.keys(LEGAL_PATHS) as LegalPageId[];

/** Кириллица в английском тексте — значит, что-то осталось непереведённым. */
const CYRILLIC = /[А-Яа-яЁё]/;

describe('правовые страницы: две языковые версии', () => {
  it.each(IDS)('%s: в русской и английской версиях одинаковая структура', (id) => {
    const ru = getLegalDocument(id, 'ru');
    const en = getLegalDocument(id, 'en');
    expect(en.sections).toHaveLength(ru.sections.length);
    ru.sections.forEach((section, index) => {
      const other = en.sections[index]!;
      expect(other.paragraphs?.length ?? 0, `${id} §${index + 1} абзацы`).toBe(
        section.paragraphs?.length ?? 0,
      );
      expect(other.items?.length ?? 0, `${id} §${index + 1} пункты`).toBe(
        section.items?.length ?? 0,
      );
    });
  });

  it.each(IDS)('%s: в английской версии нет русских слов', (id) => {
    const en = getLegalDocument(id, 'en');
    const text = [
      en.title,
      en.lead,
      ...en.sections.flatMap((section) => [
        section.title,
        ...(section.paragraphs ?? []),
        ...(section.items ?? []),
      ]),
    ].join('\n');
    expect(text).not.toMatch(CYRILLIC);
  });

  it('известные проблемы переведены на английский', () => {
    for (const issue of KNOWN_ISSUES) {
      expect(`${issue.en.title} ${issue.en.details} ${issue.en.workaround ?? ''}`).not.toMatch(
        CYRILLIC,
      );
      expect(Boolean(issue.en.workaround)).toBe(Boolean(issue.workaround));
    }
  });

  it('окно возврата — 14 дней, как на сервере', () => {
    expect(REFUND_DAYS).toBe(14);
  });
});

describe('правовые страницы и контакты', () => {
  beforeEach(() => {
    resetAuth();
    resetChat();
    resetPreferences();
    installFakeApi();
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['/privacy', 'Политика конфиденциальности'],
    ['/terms', 'Пользовательское соглашение и оферта'],
    ['/payment-terms', 'Оплата и возврат'],
    ['/data-deletion', 'Удаление данных'],
  ])('%s открывается, показывает заголовок и почту поддержки', (path, title) => {
    renderRoute(path);
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(
      screen.getAllByRole('link', { name: 'ketner.support@gmail.com' }).length,
    ).toBeGreaterThan(0);
  });

  it.each([
    ['/privacy', 'Privacy Policy', 'January 2, 2027'],
    ['/terms', 'Terms of Service and Public Offer', 'December 17, 2026'],
    ['/payment-terms', 'Payments and Refunds', 'January 1, 2027'],
    ['/data-deletion', 'Data Deletion', 'January 2, 2027'],
  ])('%s на английском: заголовок, дата редакции и навигация переведены', (path, title, date) => {
    usePreferences.setState({ language: 'en' });
    renderRoute(path);
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByText(`Last updated: ${date}`)).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Legal information' });
    expect(within(nav).getByRole('link', { name: 'Contacts' })).toBeInTheDocument();
    expect(screen.getByText('Questions:')).toBeInTheDocument();
  });

  it('условия возврата называют окно в 14 дней и правило про нетронутые кредиты пакета', () => {
    renderRoute('/payment-terms');
    expect(
      screen.getByText(/в течение 14 дней после оплаты, пока вы не потратили ни одного кредита/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Комиссию сети за возвратный перевод мы берём на себя/),
    ).toBeInTheDocument();
  });

  it('оплата и возврат: тарифы из каталога, подключение командой, без автосписаний, пакеты не продаются', () => {
    renderRoute('/payment-terms');
    for (const tier of TIERS) {
      expect(
        screen.getByText((text) => text.startsWith(`${tier.name} — $${tier.priceUsd} в месяц`)),
      ).toBeInTheDocument();
    }
    expect(screen.getByText(/Start — \$10 в месяц: 1 активное решение/)).toBeInTheDocument();
    expect(screen.getByText(/Growth — \$29 в месяц: 3 активных решения/)).toBeInTheDocument();
    expect(
      screen.getByText(/Оплаты тарифа на сайте пока нет\. Тариф подключает команда Ketner/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Автоматических списаний нет/)).toBeInTheDocument();
    expect(screen.getByText(/Пакеты кредитов больше не продаются/)).toBeInTheDocument();
    // Прежний способ оплаты пакета как действующий на странице не описан.
    expect(screen.queryByText(/на странице оформления пакета/)).not.toBeInTheDocument();
  });

  it('соглашение: раздел 3 — тарифы и бесплатный лимит, пакеты и подписки больше не продаются', () => {
    const terms = getLegalDocument('terms', 'ru');
    const text = (section: number) => {
      const found = terms.sections[section - 1]!;
      return [found.title, ...(found.paragraphs ?? []), ...(found.items ?? [])].join(' ');
    };
    expect(terms.lead).toMatch(/подключая тариф/);
    expect(text(1)).toMatch(/Пакеты кредитов и подписки больше не продаются/);
    expect(text(3)).toMatch(/^3\. Тарифы и бесплатный лимит/);
    expect(text(3)).toMatch(/Автоматических списаний нет/);
    expect(text(3)).toMatch(/80% объёма тарифа.*ещё 10%/);
    expect(text(3)).toMatch(/Кредиты пакетов, купленных до 20 ноября 2026 г\., действуют 365 дней/);
    expect(text(3)).not.toMatch(/странице «Кредиты»/);
    // Возврат за тариф — только по странице «Оплата и возврат» (сбои и двойные списания).
    expect(text(7)).toMatch(/возврат за тариф — по правилам страницы «Оплата и возврат»/);
    expect(text(9)).toMatch(/за тариф — как при сбое/);
    expect(getLegalDocument('terms', 'en').sections[2]!.title).toBe(
      '3. Plans and the free allowance',
    );
  });

  it('соглашение: подключённые сервисы — по своим условиям, подключает и управляет владелец (раздел 7)', () => {
    for (const [language, patterns] of [
      [
        'ru',
        [
          /Подключённые сервисы\. .*Google Таблицы, Notion или своего Telegram-бота/,
          /Подключаете их вы сами.*куда передавать заявки/,
          /работают по своим условиям и политикам/,
          /отключить сервис можно в кабинете в любой момент/,
        ],
      ],
      [
        'en',
        [
          /Connected services\. .*Google Sheets, Notion or your own Telegram bot/,
          /You connect them yourself.*where requests are sent/,
          /work under their own terms and policies/,
          /disconnect a service in your account at any time/,
        ],
      ],
    ] as const) {
      const section = getLegalDocument('terms', language).sections[6]!;
      expect(section.title).toMatch(/^7\. /);
      const text = (section.paragraphs ?? []).join(' ');
      for (const pattern of patterns) expect(text).toMatch(pattern);
    }
  });

  it('политика: Google Таблицы — по запросу владельца, drive.file; пункт действует (шаг 5b)', () => {
    for (const language of ['ru', 'en'] as const) {
      const doc = getLegalDocument('privacy', language);
      const text = doc.sections
        .flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
        .join(' ');
      expect(text).toMatch(/drive\.file/);
      expect(text).toMatch(/Limited Use/);
      expect(text).not.toMatch(
        /Without purchased credits \(the Free level\)|Без купленных кредитов \(уровень Free\) и после/,
      );
    }
    const ru = getLegalDocument('privacy', 'ru')
      .sections.flatMap((section) => section.items ?? [])
      .join(' ');
    // Таблица открыта всем: в её пункте оговорки «появится позже» нет (она есть у Календаря и Gmail).
    for (const language of ['ru', 'en'] as const) {
      const sheets = getLegalDocument('privacy', language)
        .sections.flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
        .filter((item) => item.includes('drive.file'));
      expect(sheets).toHaveLength(1);
      expect(sheets[0]).not.toMatch(/появится позже|coming later/);
    }
    expect(ru).toMatch(/тариф \(или пакет кредитов — для покупок до 20 ноября 2026 г\.\)/);
  });

  it('политика: Google Календарь и Gmail — узкие разрешения, Limited Use, не для обучения ИИ; Gmail — позже', () => {
    for (const [language, patterns] of [
      [
        'ru',
        [
          /Google Календарь и Gmail — если вы подключите их .* Ketner не читает ваши письма, другие календари и события\. Подтверждение клиенту из Gmail появится позже\./,
          /Google Календарь — только если вы сами подключите его .*«Заявки Ketner».*Участников у событий нет.*calendar\.app\.created.*в зашифрованном виде\. Если у агента включена запись клиентов.*«Записи Ketner».*событие отменяется\.$/,
          /Gmail — только если вы сами подключите его .*одно письмо с вашего адреса Gmail.*gmail\.send.*не читает, не ищет, не помечает и не удаляет ваши письма\. Эта возможность появится позже\./,
          /Данные из API Google \(Google Таблицы, Google Календарь, Gmail\).*Google API Services User Data Policy, включая требования Limited Use.*не использует для рекламы и для обучения моделей ИИ/,
          /Google Календарь и Gmail: когда вы отключаете Google в кабинете.*отзывается у Google.*не дольше 7 дней.*Подтверждение клиенту из Gmail появится позже\./,
        ],
      ],
      [
        'en',
        [
          /Google Calendar and Gmail — if you connect them .* Ketner does not read your emails, your other calendars or their events\. The confirmation from Gmail is coming later\./,
          /Google Calendar — only if you connect it yourself .*“Ketner requests”.*no attendees.*calendar\.app\.created.*keeps the access key encrypted\. If customer bookings are turned on.*“Ketner bookings”.*its event is cancelled\.$/,
          /Gmail — only if you connect it yourself .*one email to that address from your Gmail address.*gmail\.send.*does not read, search, label or delete your emails\. This feature is coming later\./,
          /data from Google APIs \(Google Sheets, Google Calendar, Gmail\).*Google API Services User Data Policy, including the Limited Use requirements.*does not use it for advertising or to train AI models/,
          /Google Calendar and Gmail: when you disconnect Google in your dashboard.*revoked at Google.*no more than 7 days.*The confirmation from Gmail is coming later\./,
        ],
      ],
    ] as const) {
      const text = getLegalDocument('privacy', language)
        .sections.flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
        .join(' ');
      // По пунктам: пункт Календаря кончается без «появится позже» (Календарь открыт всем).
      for (const pattern of patterns) {
        const items = getLegalDocument('privacy', language).sections.flatMap((section) => [
          ...(section.paragraphs ?? []),
          ...(section.items ?? []),
        ]);
        expect(
          items.some((item) => pattern.test(item)),
          String(pattern),
        ).toBe(true);
      }
      // Широкого разрешения на весь календарь в политике нет.
      expect(text).not.toMatch(/calendar\.events/);
    }
  });

  it('политика: уведомления в Telegram о заявках названы — что уходит и при каком условии', () => {
    for (const [language, pattern] of [
      ['ru', /Telegram — если вы привязали его к аккаунту: .*имя, контакт и вопрос клиента/],
      [
        'en',
        /Telegram — if you linked it to your account: .*the customer’s name, contact and question/,
      ],
    ] as const) {
      const items = getLegalDocument('privacy', language).sections.flatMap(
        (section) => section.items ?? [],
      );
      expect(items.join(' ')).toMatch(pattern);
    }
  });

  it('политика: канал Telegram бота владельца — что хранится, кто контролёр, как удаляется', () => {
    for (const [language, patterns] of [
      [
        'ru',
        [
          /Канал Telegram вашего агента — .*идентификатор чата клиента, его сообщения.*имя.*телефон.*@username/,
          /владелец бизнеса, который подключил бота \(в терминах GDPR — контролёр\); Ketner обрабатывает их по его поручению/,
          /Telegram — канал вашего бота/,
          /Разговор вы удаляете сами в кабинете агента: «Диалоги» → «Удалить разговор».*идентификатор чата клиента/,
          /за ваши данные из этой переписки отвечает этот бизнес/,
        ],
      ],
      [
        'en',
        [
          /Your agent’s Telegram channel — .*numeric chat ID, their messages.*name.*phone number.*@username/,
          /The business owner who connected the bot is responsible for this data \(under the GDPR, the controller\); Ketner processes it on their behalf/,
          /Telegram — your bot’s channel/,
          /You delete a conversation yourself in the agent’s dashboard: Conversations → Delete conversation.*chat ID/,
          /that business is responsible for your data from that conversation/,
        ],
      ],
    ] as const) {
      const text = getLegalDocument('privacy', language)
        .sections.flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
        .join(' ');
      for (const pattern of patterns) expect(text).toMatch(pattern);
      expect(text).not.toMatch(/удалить пока нельзя|cannot be deleted in the dashboard yet/);
    }
  });

  it('политика: почта и личный Telegram — что хранится, сколько, кто видит, как удаляется', () => {
    for (const [language, patterns] of [
      [
        'ru',
        [
          /Ваша почта — .*пароль приложения \(в зашифрованном виде\).*Вложения мы не разбираем и не сохраняем\. Ketner не отправляет письма/,
          /Ваш личный Telegram — .*Личный чат исключается, и его текст мы не сохраняем/,
          /личного Telegram и письма из подключённой почты получают только те поставщики моделей, которые не хранят запросы и не обучаются/,
          /текст письма хранится 30 дней .*разбор и черновик — 180 дней/,
          /отключаете ящик, пароль приложения стирается сразу.*«Удалить письма».*запись без отправителя и текста.*Адрес отключённого ящика хранится/,
        ],
      ],
      [
        'en',
        [
          /Your email — .*app password \(encrypted\).*do not process or keep attachments\. Ketner does not send emails/,
          /Your personal Telegram — .*personal chat is excluded, and we do not keep its text/,
          /personal Telegram, and emails from a connected mailbox, are sent only to model providers that do not keep requests or train/,
          /text of an email is kept for 30 days .*the draft for 180 days/,
          /disconnect the mailbox, the app password is erased at once.*“Delete emails”.*a record without the sender or text.*address of a disconnected mailbox is kept/,
        ],
      ],
    ] as const) {
      const items = getLegalDocument('privacy', language).sections.flatMap((section) => [
        ...(section.paragraphs ?? []),
        ...(section.items ?? []),
      ]);
      for (const pattern of patterns) {
        expect(
          items.some((item) => pattern.test(item)),
          String(pattern),
        ).toBe(true);
      }
    }
  });

  it('политика: Notion — что уходит, кто отправляет, шифрование, сроки и удаление; n8n больше нет', () => {
    for (const [language, patterns] of [
      [
        'ru',
        [
          // 2: что собираем
          /Подключённые сервисы автоматизаций \(Notion и amoCRM\).*ключи доступа \(в зашифрованном виде\)/,
          // 3: отправляет сам Ketner
          /в Notion\), отправляет сам сервер Ketner, без посредников/,
          // 7: основание
          /сервисы, которые вы сами подключили \(Google Таблица, Google Календарь, Gmail, Notion\).*\(исполнение договора с вами\)/,
          // 8: что уходит в Notion и при каком условии
          /Notion \(Notion Labs, Inc\.\) — только если вы сами подключите Notion.*имя, контакт и вопрос клиента, название агента и ссылка на заявку.*«ID заявки»/,
          // 9: отключение, агент, запуски с ошибкой, аккаунт
          /отключаете Notion.*ключи доступа стираются у нас, а доступ отзывается у Notion/,
          /Если отправка не удалась, в журнале остаются номер заявки и код ошибки, без текста заявки/,
          /в Google Таблицу или в Notion, остаются у вас/,
          /доступ отзывается у Google и Notion, ключи доступа стираются/,
          // 11: шифрование
          /токены внешних сервисов \(например, GitHub, Google, Notion, amoCRM\).*в зашифрованном виде/,
        ],
      ],
      [
        'en',
        [
          /Connected automation services \(Notion and amoCRM\).*access keys \(encrypted\)/,
          /Notion\) are sent by Ketner’s own server, with no one in between/,
          /services you connected yourself \(Google Sheets, Google Calendar, Gmail, Notion\).*\(performance of our contract with you\)/,
          /Notion \(Notion Labs, Inc\.\) — only if you connect Notion yourself.*the customer’s name, contact and question, the agent’s name and a link to the request.*“Lead ID”/,
          /disconnect Notion.*access keys are erased at Ketner, and access is revoked at Notion/,
          /If sending fails, the log keeps the request number and the error code, not the text/,
          /Google Sheet or Notion stay with you/,
          /access is revoked at Google and Notion, and the access keys are erased/,
          /tokens of external services \(for example, GitHub, Google, Notion, amoCRM\).*in encrypted form/,
        ],
      ],
    ] as const) {
      const text = getLegalDocument('privacy', language)
        .sections.flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
        .join(' ');
      for (const pattern of patterns) expect(text).toMatch(pattern);
      for (const id of ['privacy', 'data-deletion', 'terms'] as const) {
        expect(JSON.stringify(getLegalDocument(id, language))).not.toMatch(/n8n/);
      }
    }
  });

  it('политика: WhatsApp, amoCRM, записи клиентов и демо-агенты — что получаем, кому передаём, сроки', () => {
    for (const [language, patterns] of [
      [
        'ru',
        [
          /Канал WhatsApp вашего агента.*Имя профиля WhatsApp мы не сохраняем.*по его поручению/,
          /Meta Platforms \(WhatsApp Business Platform\).*не использует их для рекламы и обучения моделей/,
          /Сообщения из WhatsApp и из вашего личного Telegram и письма из подключённой почты получают только те поставщики моделей, которые не хранят запросы/,
          /Записи клиентов — если вы включили у агента запись/,
          /не дольше 180 дней после времени визита/,
          /amoCRM — только если вы сами подключите amoCRM.*Переписка с клиентом в amoCRM не передаётся/,
          /amoCRM: когда вы отключаете amoCRM.*«Настройки» → «Интеграции» → Ketner AI → «Отключить»/,
          /Демо-агенты на главной странице: вопросы.*не сохраняем/,
          /Демо-агенты на главной отвечают бесплатной версией модели.*не пишите демо-агентам личные данные/,
          /ketner\.org\/data-deletion/,
        ],
      ],
      [
        'en',
        [
          /Your agent’s WhatsApp channel.*We do not keep the WhatsApp profile name.*on their behalf/,
          /Meta Platforms \(WhatsApp Business Platform\).*does not use them for advertising or for training models/,
          /Messages from WhatsApp and from your personal Telegram, and emails from a connected mailbox, are sent only to model providers that do not keep requests/,
          /Customer bookings — if you turned on bookings for an agent/,
          /no more than 180 days after the visit time/,
          /amoCRM — only if you connect amoCRM yourself.*The conversation with the customer is not sent to amoCRM/,
          /amoCRM: when you disconnect amoCRM.*Settings → Integrations → Ketner AI → Disconnect/,
          /Demo agents on the home page: we do not keep/,
          /Demo agents on the home page answer with a free version of a model.*do not share personal data with demo agents/,
          /ketner\.org\/data-deletion/,
        ],
      ],
    ] as const) {
      const text = getLegalDocument('privacy', language)
        .sections.flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
        .join(' ');
      for (const pattern of patterns) expect(text).toMatch(pattern);
    }
  });

  it('соглашение: за данные клиентов агента отвечает владелец, правила канала WhatsApp названы', () => {
    for (const [language, pattern] of [
      [
        'ru',
        /Агенты для ваших клиентов\..*по вашему поручению.*что им отвечает ИИ-помощник.*WhatsApp Business Messaging Policy/,
      ],
      [
        'en',
        /Agents for your customers\..*on your behalf.*an AI assistant is answering them.*WhatsApp Business Messaging Policy/,
      ],
    ] as const) {
      const text = getLegalDocument('terms', language)
        .sections.flatMap((section) => section.paragraphs ?? [])
        .join(' ');
      expect(text).toMatch(pattern);
    }
  });

  it('удаление данных: самому в кабинете, аккаунт — по письму за 30 дней, клиент бизнеса, Facebook', () => {
    renderRoute('/data-deletion');
    expect(screen.getByRole('heading', { level: 1, name: 'Удаление данных' })).toBeInTheDocument();
    for (const heading of [
      '1. Что можно удалить самому',
      '2. Удалить аккаунт целиком',
      '3. Если вы писали агенту бизнеса',
      '4. Демо-агенты',
      '5. Facebook и Meta',
    ]) {
      expect(screen.getByRole('heading', { level: 2, name: heading })).toBeInTheDocument();
    }
    expect(screen.getByText(/«Диалоги» → «Удалить разговор»/)).toBeInTheDocument();
    expect(screen.getByText(/с темой «Удаление аккаунта»/)).toHaveTextContent(
      'ketner.support@gmail.com',
    );
    expect(screen.getByText(/удалим данные в течение 30 дней/)).toBeInTheDocument();
    expect(screen.getByText(/^Остаётся: платёжные записи/)).toBeInTheDocument();
    expect(screen.getByText(/Ketner не предлагает вход через Facebook/)).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Правовая информация' });
    expect(within(nav).getByRole('link', { name: 'Удаление данных' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('политика: почтовый сервис Resend назван — кому передаём и что (адрес и текст письма)', () => {
    for (const [language, pattern] of [
      ['ru', /Почтовый сервис Resend — адрес получателя и текст письма/],
      ['en', /The Resend email service — the recipient address and the email text/],
    ] as const) {
      const doc = getLegalDocument('privacy', language);
      expect(doc.sections.flatMap((section) => section.items ?? []).join(' ')).toMatch(pattern);
      expect(doc.sections.flatMap((section) => section.paragraphs ?? []).join(' ')).toMatch(
        /Resend/,
      );
    }
  });

  it('условия возврата на английском называют окно в 14 дней и право отказа по закону', () => {
    usePreferences.setState({ language: 'en' });
    renderRoute('/payment-terms');
    expect(
      screen.getByText(/within 14 days of paying, as long as you have not spent any credit/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Withdrawal by law\./)).toBeInTheDocument();
  });

  it('форма обратной связи отправляет обращение', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderRoute('/contacts');

    fireEvent.change(screen.getByLabelText('Имя'), { target: { value: 'Анна' } });
    fireEvent.change(screen.getByLabelText('Почта для ответа'), {
      target: { value: 'anna@example.com' },
    });
    fireEvent.change(screen.getByLabelText('Сообщение'), {
      target: { value: 'Не пришёл чек после оплаты' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('anna@example.com'));
    const call = (fetchMock.mock.calls as unknown as [string, RequestInit][]).find(([url]) =>
      url.endsWith('/contact'),
    );
    expect(JSON.parse(String(call?.[1].body))).toMatchObject({
      name: 'Анна',
      email: 'anna@example.com',
    });
  });

  it('контакты на английском: форма переведена и проверяет поля на английском', async () => {
    usePreferences.setState({ language: 'en' });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderRoute('/contacts');

    expect(screen.getByRole('heading', { level: 1, name: 'Contact us' })).toBeInTheDocument();
    expect(screen.getByText('Support email')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter your name');
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Anna' } });
    fireEvent.change(screen.getByLabelText('Email for the reply'), {
      target: { value: 'anna@example.com' },
    });
    fireEvent.change(screen.getByLabelText('Message'), {
      target: { value: 'My receipt did not arrive' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('anna@example.com'));
  });

  it('в футере есть ссылки на правовые страницы', () => {
    renderRoute('/contacts');
    for (const [name, href] of [
      ['Соглашение и оферта', '/terms'],
      ['Конфиденциальность', '/privacy'],
      ['Оплата и возврат', '/payment-terms'],
      ['Удаление данных', '/data-deletion'],
    ] as const) {
      expect(
        screen.getAllByRole('link', { name }).some((link) => link.getAttribute('href') === href),
      ).toBe(true);
    }
  });

  it('в футере на английском подписи ссылок переведены', () => {
    usePreferences.setState({ language: 'en' });
    renderRoute('/contacts');
    for (const [name, href] of [
      ['Terms and Offer', '/terms'],
      ['Privacy', '/privacy'],
      ['Payments and Refunds', '/payment-terms'],
      ['Data deletion', '/data-deletion'],
    ] as const) {
      expect(
        screen.getAllByRole('link', { name }).some((link) => link.getAttribute('href') === href),
      ).toBe(true);
    }
    expect(screen.queryByRole('link', { name: 'Соглашение и оферта' })).not.toBeInTheDocument();
  });
});

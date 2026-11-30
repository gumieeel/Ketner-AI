import type { BotOverview } from '@/features/builder/api';
import type { Language } from '@/features/preferences/preferences-store';

/**
 * Как поставить бота на сайт (docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 10, P10): короткие шаги
 * для популярных конструкторов. Конкретные пункты меню — только подтверждённые источниками,
 * остальное — общими словами; что проверено и где нужен платный тариф — в описании PR. Где конструктор не даёт вставить код на все страницы, советуем
 * кнопку-ссылку на страницу бота — она работает везде.
 */
export type SiteBuilderId =
  'tilda' | 'wordpress' | 'wix' | 'taplink' | 'shopify' | 'google-sites' | 'insales' | 'other';

export interface InstallGuide {
  id: SiteBuilderId;
  name: Record<Language, string>;
  /** `widget` — вставить код виджета; `link` — поставить кнопку со ссылкой на страницу бота. */
  method: 'widget' | 'link';
  steps: Record<Language, readonly string[]>;
}

export const INSTALL_GUIDES: readonly InstallGuide[] = [
  {
    id: 'tilda',
    name: { ru: 'Tilda', en: 'Tilda' },
    method: 'widget',
    steps: {
      ru: [
        'Откройте «Настройки сайта» → «Ещё» → «HTML-код для вставки внутрь HEAD».',
        'Вставьте код и сохраните.',
        'Нажмите «Опубликовать все страницы» — кнопка чата появится на каждой странице.',
        'Свой код на сайте Tilda — на платном тарифе (Personal или Business).',
      ],
      en: [
        'Open Site Settings → More → HTML code for the HEAD section.',
        'Paste the code and save.',
        'Click Publish all pages: the chat button appears on every page.',
        'Custom code on a Tilda site needs a paid plan (Personal or Business).',
      ],
    },
  },
  {
    id: 'wordpress',
    name: { ru: 'WordPress', en: 'WordPress' },
    method: 'widget',
    steps: {
      ru: [
        'Установите плагин для вставки кода, например WPCode («Плагины» → «Добавить новый»).',
        'В плагине откройте Code Snippets → Header & Footer.',
        'Вставьте код в поле Footer и сохраните.',
        'Сайт на WordPress.com: плагины и свой код — только на платном тарифе.',
      ],
      en: [
        'Install a code insertion plugin such as WPCode (Plugins → Add New).',
        'In the plugin, open Code Snippets → Header & Footer.',
        'Paste the code into the Footer field and save.',
        'A site on WordPress.com: plugins and custom code need a paid plan.',
      ],
    },
  },
  {
    id: 'wix',
    name: { ru: 'Wix', en: 'Wix' },
    method: 'widget',
    steps: {
      ru: [
        'Откройте «Настройки» → «Расширенные» → «Пользовательский код» и нажмите «Добавить код».',
        'Вставьте код, выберите «Все страницы» и место «Body — конец».',
        'Нажмите «Применить». Пользовательский код в Wix работает на премиум-плане с подключённым доменом.',
      ],
      en: [
        'Open Settings → Advanced → Custom Code and click Add Custom Code.',
        'Paste the code, choose All pages and place it in Body - end.',
        'Click Apply. Wix runs custom code on a premium plan with a connected domain.',
      ],
    },
  },
  {
    id: 'taplink',
    name: { ru: 'Taplink', en: 'Taplink' },
    method: 'link',
    steps: {
      ru: [
        'Добавьте на страницу блок «Ссылка».',
        'Вставьте в него ссылку на страницу агента и подпишите кнопку, например «Задать вопрос».',
        'Сохраните: по кнопке клиенты попадут в чат с агентом.',
        'Кнопку чата в углу можно поставить кодом: «Настройки» → «Общие» → «HTML-код», на тарифе Business.',
      ],
      en: [
        'Add a Link block to your page.',
        'Paste the agent page link into it and name the button, for example “Ask a question”.',
        'Save: the button takes customers to the chat with the agent.',
        'A chat button in the corner needs code: Settings → General → HTML code, on the Business plan.',
      ],
    },
  },
  {
    id: 'shopify',
    name: { ru: 'Shopify', en: 'Shopify' },
    method: 'widget',
    steps: {
      ru: [
        'Откройте «Интернет-магазин» → «Темы», у текущей темы «…» → «Редактировать код».',
        'Откройте файл layout/theme.liquid.',
        'Вставьте код прямо перед </body> и сохраните.',
      ],
      en: [
        'Open Online Store → Themes, then … → Edit code on the current theme.',
        'Open layout/theme.liquid.',
        'Paste the code right before </body> and save.',
      ],
    },
  },
  {
    id: 'google-sites',
    name: { ru: 'Google Sites', en: 'Google Sites' },
    method: 'link',
    steps: {
      ru: [
        'Google Sites показывает встроенный код только внутри своей рамки, поэтому лучше кнопка.',
        'Добавьте на страницу кнопку (панель «Вставка») со ссылкой на страницу агента и подпишите её.',
        'Опубликуйте сайт.',
      ],
      en: [
        'Google Sites shows embedded code only inside its own frame, so a button works better.',
        'Add a button to the page (Insert panel) with the agent page link and name it.',
        'Publish the site.',
      ],
    },
  },
  {
    id: 'insales',
    name: { ru: 'InSales', en: 'InSales' },
    method: 'widget',
    steps: {
      ru: [
        'Код вставляется в шаблон темы сайта, перед </body>, чтобы он был на всех страницах.',
        'Если не знаете, где это в вашей теме, отправьте инструкцию разработчику (кнопка ниже).',
        'Или спросите поддержку InSales, куда вставить скрипт на все страницы.',
      ],
      en: [
        'The code goes into the site theme template, before </body>, so it is on every page.',
        'If you do not know where that is in your theme, send the instructions to your developer (button below).',
        'Or ask InSales support where to add a script to every page.',
      ],
    },
  },
  {
    id: 'other',
    name: { ru: 'Другой сайт', en: 'Another site' },
    method: 'widget',
    steps: {
      ru: [
        'Вставьте код перед </body> в общем шаблоне сайта (например, в подвале), чтобы он был на всех страницах.',
        'Сохраните и обновите сайт.',
        'Если сайт делал разработчик — отправьте ему инструкцию (кнопка ниже).',
      ],
      en: [
        'Paste the code before </body> in the shared site template (for example, the footer) so it is on every page.',
        'Save and update the site.',
        'If a developer built your site, send them the instructions (button below).',
      ],
    },
  },
];

/** Письмо или сообщение разработчику: что вставить, куда и как проверить. Без данных аккаунта. */
export function developerMessage(
  language: Language,
  embed: string,
  publicUrl: string,
): { subject: string; body: string } {
  if (language === 'en') {
    return {
      subject: 'Adding the Ketner AI agent chat to the site',
      body: [
        'Hello! Please add the Ketner AI agent chat to our site.',
        '',
        '1. Paste this code before </body> on every page (for example, in the shared footer template):',
        embed,
        '',
        '2. Optional attributes: data-label="Ask a question" (button text), data-color="#0a6a4f" (button color), data-theme="dark" (dark chat window).',
        '',
        '3. Check: a chat button appears in the bottom right corner of the site. The script sets no cookies and does not read page data.',
        '',
        `Agent page: ${publicUrl}`,
      ].join('\n'),
    };
  }
  return {
    subject: 'Чат с ИИ-агентом Ketner на сайт',
    body: [
      'Здравствуйте! Нужно добавить на наш сайт чат с ИИ-агентом Ketner.',
      '',
      '1. Вставьте этот код перед </body> на всех страницах (например, в общий подвал шаблона):',
      embed,
      '',
      '2. Необязательные атрибуты: data-label="Задать вопрос" — текст кнопки, data-color="#0a6a4f" — цвет кнопки, data-theme="dark" — тёмное окно чата.',
      '',
      '3. Проверка: в правом нижнем углу сайта появится кнопка чата. Скрипт не ставит cookie и не читает данные страницы.',
      '',
      `Страница агента: ${publicUrl}`,
    ].join('\n'),
  };
}

/** Ссылка mailto: получателя владелец впишет сам. */
export function developerMailto(message: { subject: string; body: string }): string {
  return `mailto:?subject=${encodeURIComponent(message.subject)}&body=${encodeURIComponent(message.body)}`;
}

/** Код виджета для сайта: адрес скрипта — с того же сервера, что и страница бота. */
export function embedCode(overview: BotOverview): string {
  let origin = 'https://ketner.org';
  try {
    origin = new URL(overview.publicUrl).origin;
  } catch {
    // адрес страницы бота всегда полный; запасной — основной сайт
  }
  return `<script src="${origin}/widget.js" data-bot="${overview.settings.slug}" async></script>`;
}

/**
 * Разделы Ketner в анализе (решение владельца 01.01.2027: «именно наши услуги довольно часто в нужных
 * ситуациях предлагались: учёт, CRM, работа с документами»). Два пути, один список:
 *
 * 1. Модель видит разделы в рецептах и каталоге и предлагает их словами человека, с местом по ценности.
 * 2. Чего модель не предложила, а по словам человека раздел подходит, сервер показывает отдельным
 *    списком с причиной. Без вызова модели: считается при показе отчёта, работает и у старых анализов.
 *
 * Честность: причина берётся только из того, что сказал человек. CRM, 1С или складская программа уже есть —
 * замену не предлагаем. «Запускается сейчас» — только если раздел открыт этому аккаунту (`SKILLS`,
 * skills/switch.ts); иначе «скоро». Цену показывает сайт: самый дешёвый тариф из services/tiers.ts.
 */

import type { Language } from '../types.js';
import type { Feasibility, FeasibilityStatus } from './feasibility.js';
import type { Analysis, Opportunity } from './types.js';

export const OWN_SERVICE_IDS = [
  'own_crm',
  'own_money',
  'own_documents',
  'own_stock',
  'own_staff',
] as const;
export type OwnServiceId = (typeof OWN_SERVICE_IDS)[number];

type Text = Readonly<Record<Language, string>>;

export interface OwnService {
  id: OwnServiceId;
  /** Страница раздела на сайте. */
  path: string;
  name: Text;
  /** Что раздел делает — человеку, в отчёте. */
  does: Text;
  /** То же для модели: что входит и чего нет. */
  forPrompt: Text;
  /** Что нужно от владельца. */
  needs: readonly Text[];
}

export const OWN_SERVICES: Readonly<Record<OwnServiceId, OwnService>> = {
  own_crm: {
    id: 'own_crm',
    path: '/customers',
    name: { ru: 'Клиенты и продажи', en: 'Customers and sales' },
    does: {
      ru: 'Загрузите клиентов из Excel, CSV или контактов телефона. У каждого видно покупки, долг и договорённости. Утром бот подскажет, кому написать, и подготовит текст, а отправляете вы.',
      en: 'Import customers from Excel, CSV or phone contacts. Each one shows purchases, debt and agreements. In the morning the bot tells you who to write to and drafts the text; you send it.',
    },
    forPrompt: {
      ru: 'своя CRM: клиенты из Excel, CSV или телефона, история и долг каждого, сделки по этапам, утром — кому написать, с готовым текстом (отправляет владелец)',
      en: "Ketner's own CRM for a business without one: customers from Excel, CSV or phone contacts, each one's history and debt, deals by stage, a morning list of who to write to with a drafted text (the owner sends it)",
    },
    needs: [
      {
        ru: 'Список клиентов: Excel, CSV или контакты телефона',
        en: 'Your customer list: Excel, CSV or phone contacts',
      },
    ],
  },
  own_money: {
    id: 'own_money',
    path: '/money',
    name: { ru: 'Деньги', en: 'Money' },
    does: {
      ru: 'Напишите боту «потратил 15 000 на материалы» или пришлите фото чека, и он запишет. Видно приход, расход и кто вам должен. Налоги Ketner не считает.',
      en: 'Write to the bot “spent 15,000 on materials” or send a photo of a receipt, and it is recorded. You see income, expenses and who owes you. Ketner does not calculate taxes.',
    },
    forPrompt: {
      ru: 'доходы и расходы фразой, голосом или фото чека боту в Telegram; итоги и долги. Без налогов, банка и кассы',
      en: 'income and expenses by a phrase, voice or receipt photo to the Telegram bot; totals and who owes you. No taxes, no bank or cash register connection',
    },
    needs: [
      {
        ru: 'Telegram: записи можно делать сообщением боту',
        en: 'Telegram: you can record entries by messaging the bot',
      },
    ],
  },
  own_documents: {
    id: 'own_documents',
    path: '/documents',
    name: { ru: 'Документы', en: 'Documents' },
    does: {
      ru: 'КП, счёт и акт из сделки, договор по вашему образцу: цены из прайса, готовый PDF и ссылка для клиента. Входящие счета и накладные бот читает с фото или из PDF.',
      en: 'Quotes, invoices and acceptance certificates from a deal, contracts from your own sample: prices from your price list, a ready PDF and a link for the customer. The bot reads incoming invoices from a photo or PDF.',
    },
    forPrompt: {
      ru: 'КП, счёт и акт из прайса и сделки, договор по своему образцу, PDF и ссылка клиенту; читает счета и накладные с фото и PDF. Не подписывает, не проверяет юридически',
      en: "quotes, invoices and certificates from the price list and the deal, contracts from the owner's sample, a PDF and a link for the customer; reads incoming invoices from photos and PDF. No signing, no legal review",
    },
    needs: [
      { ru: 'Прайс и реквизиты компании', en: 'Your price list and company details' },
      { ru: 'Образец договора, если он нужен', en: 'A sample contract, if you need one' },
    ],
  },
  own_stock: {
    id: 'own_stock',
    path: '/stock',
    name: { ru: 'Остатки', en: 'Stock' },
    does: {
      ru: 'Напишите боту «пришло 20 шампуней» или «продали 3», и остаток посчитается сам. Когда товара станет мало, бот предупредит.',
      en: 'Write to the bot “20 shampoos arrived” or “sold 3”, and the balance updates itself. When an item runs low, the bot warns you.',
    },
    forPrompt: {
      ru: 'остатки товара или материалов: приход и расход фразой боту, предупреждение, когда мало; до 300 позиций',
      en: 'stock of goods or materials: in and out by a phrase to the bot, a warning when low; up to 300 items, no batches or barcodes',
    },
    needs: [
      {
        ru: 'Список товаров или материалов и сколько их сейчас',
        en: 'A list of goods or materials and how many you have now',
      },
    ],
  },
  own_staff: {
    id: 'own_staff',
    path: '/staff',
    name: { ru: 'Сотрудники', en: 'Staff' },
    does: {
      ru: 'Напишите боту «Асель, перезвони Марату до 15:00». Сотрудник получит поручение в Telegram, а вечером вы увидите, что сделано и что просрочено.',
      en: 'Write to the bot “Asel, call Marat back by 3 pm”. The employee gets the task in Telegram, and in the evening you see what is done and what is overdue.',
    },
    forPrompt: {
      ru: 'поручения сотрудникам через бота в Telegram: срок, напоминание, вечером итог',
      en: 'staff tasks through the Telegram bot: deadline, reminder, evening summary',
    },
    needs: [{ ru: 'Telegram у сотрудников', en: 'Telegram on your employees’ phones' }],
  },
};

export function isOwnService(id: unknown): id is OwnServiceId {
  return typeof id === 'string' && (OWN_SERVICE_IDS as readonly string[]).includes(id);
}

// ─── Когда раздел подходит ────────────────────────────────────────────────────

/** Слово целиком: `\b` с кириллицей не работает. */
const word = (source: string) => new RegExp(`(?<!\\p{L})(?:${source})(?!\\p{L})`, 'iu');
const starts = (source: string) => new RegExp(`(?<!\\p{L})(?:${source})`, 'iu');

/** Человек говорит о клиентах: без этого (учёба, личные дела) разделы не предлагаем. */
const CUSTOMERS = starts(
  'клиент|заказчик|покупател|заказ|заяв(?:к|ок)|продаж|прода[её]м|пациент|гост(?:и|ей|ям)|customer|client|buyer|order|request|leads?(?!\\p{L})|sale|sell|patient|guest',
);

/** Чужие программы по имени: своя CRM их не заменяет в тексте, где они названы. */
const CRM_PRODUCTS =
  'amo\\s?crm|амо\\s?(?:crm|срм)|битрикс\\p{L}*|bitrix\\p{L}*|hubspot|salesforce|pipedrive|retailcrm|kommo|zoho|мегаплан\\p{L}*|planfix|yclients|altegio|dikidi';
const CRM_IN_USE = `crm|срм|црм|${CRM_PRODUCTS}`;
const ACCOUNTING_IN_USE =
  '1\\s?[сc]|мой\\s?склад\\p{L}*|moysklad|quickbooks|xero|финтабло|планфакт|adesk|контур\\p{L}*|iiko|айко|r-?keeper|poster|umag';
const STOCK_IN_USE = '1\\s?[сc]|мой\\s?склад\\p{L}*|moysklad|iiko|айко|r-?keeper|poster|umag';

const NO_BEFORE =
  /(?<!\p{L})(?:нет|без|никак(?:ой|их)|не\s+(?:использу\p{L}*|пользу\p{L}*|вед\p{L}*|подключ\p{L}*)|no|not|without|don't\s+(?:use|have)|do\s+not\s+(?:use|have))\s+(?:\p{L}+\s+){0,2}$/iu;
const NO_AFTER =
  /^[\s:,—–-]*(?:систем\p{L}*\s+|у\s+нас\s+|пока\s+|ещё\s+|еще\s+)*(?:нет(?!\p{L})|не\s+(?:использ|польз|вед|подключ|внедр)|отсутств)/iu;

/** Программа названа и не сказано, что её нет. */
function uses(text: string, names: string): boolean {
  // Варианты ответов самого Ketner: «Записываю в таблицу или CRM» не значит, что CRM есть.
  const source = text.replace(/(?:таблиц\p{L}*\s+или|spreadsheet\s+or(?:\s+a)?)\s+crm/giu, '');
  for (const match of source.matchAll(new RegExp(word(names).source, 'giu'))) {
    const at = match.index;
    if (NO_BEFORE.test(source.slice(Math.max(0, at - 40), at))) continue;
    if (NO_AFTER.test(source.slice(at + match[0].length, at + match[0].length + 40))) continue;
    return true;
  }
  return false;
}

/** Где сейчас записи — словами человека. */
export type RecordsPlace = 'nowhere' | 'notebook' | 'sheet' | 'chat';

const PLACES: ReadonlyArray<readonly [RecordsPlace, RegExp]> = [
  [
    'nowhere',
    starts(
      "нигде\\s+не\\s+(?:запис|вед|хран|фикс)|ничего\\s+не\\s+(?:запис|вед|фикс)|(?:держ\\p{L}*|помн\\p{L}*)\\s+в\\s+голове|в\\s+голове|по\\s+памяти|we\\s+do\\s+not\\s+record|don't\\s+(?:record|write)|in\\s+my\\s+head|from\\s+memory",
    ),
  ],
  [
    'notebook',
    starts('тетрад|блокнот|ежедневник|в\\s+журнал|на\\s+бумаг|на\\s+листоч|notebook|on\\s+paper'),
  ],
  ['sheet', starts('excel|эксел|таблиц|google\\s+sheet|spreadsheet')],
  [
    'chat',
    starts(
      '(?:хран|оста|теря|ищ)\\p{L}*\\s+(?:\\p{L}+\\s+){0,4}(?:переписк|чат)|(?:keep|stay|lost|search)\\p{L}*\\s+(?:\\p{L}+\\s+){0,4}chat',
    ),
  ],
];

const DEBTS = starts(
  'долг(?:а|у|и|ов|ам|ами)?(?!\\p{L})|должник|предоплат|рассрочк|не\\s+(?:оплатил|платят)|кто\\s+(?:мне\\s+)?(?:и\\s+)?(?:сколько\\s+)?(?:мне\\s+)?долж|debt|owe(?:s|d)?(?!\\p{L})|unpaid|instal',
);
const FLOWS = starts(
  'расход(?!ник|н)|доход(?!ит|ят|ил)|прибыл(?:ь|и|ью)(?!\\p{L})|выручк|касс(?:а|у|е|ы|ой)(?!\\p{L})|финанс|бухгалт|уч[её]т(?:а|у|ом)?(?!\\p{L})(?!\\s+(?:клиент|заяв|заказ|остат|товар|склад|врем|рабоч))|expense|income|profit|revenue|cash\\s?flow|bookkeep|accounting|finances',
);
const PAPERS = starts(
  'договор(?:а|у|ы|ов|ом|ам|ами)?(?!\\p{L})|коммерческ\\p{L}*\\s+предложен|кп(?!\\p{L})|смет|накладн|акт(?:а|ы|ов)?(?!\\p{L})|документ|реквизит|тендер|contract|quote|quotation|invoice|paperwork|document|estimate(?:s)?(?!\\p{L})',
);
/** Цену считают под каждого клиента: это КП, даже если слова «документ» нет. */
const PRICING = starts(
  '(?:счита|рассчит|просчит)\\p{L}*\\s+(?:\\p{L}+\\s+){0,2}(?:цен|стоимост|заказ)|расч[её]т(?:ы|а|ов)?\\s+(?:цен|стоимост|заказ)|(?:calculate|price)\\s+(?:each|every)\\s+(?:order|job)',
);
/** «Счёт» как документ: «выставляем счета», но не «за счёт» и не «в счёт». */
const BILLS = /(?<!\p{L})(?<!(?:за|в)\s)сч[её]т(?:а|ов|ам|ами)?(?!\p{L})/iu;
const GOODS = starts(
  'остат(?:ок|ки|ков|кам|ках)(?!\\p{L})|склад(?!ыва)|закупк|закупа|поставщик|расходник|расходн\\p{L}*\\s+материал|ингредиент|инвентаризац|запас(?:ы|ов|ам)(?!\\p{L})|заканчиваются|stock|inventory|warehouse|supplier|ingredient',
);
const TASKS = starts(
  'поручен|контрол\\p{L}*\\s+(?:сотрудник|менеджер|команд|мастер|персонал)|(?:сотрудник|менеджер|мастер)\\p{L}*\\s+(?:\\p{L}+\\s+){0,2}забыва|раздаю?\\s+задач|задач\\p{L}*\\s+(?:сотрудник|команд|мастер)|delegate|staff\\s+tasks|tasks\\s+for\\s+(?:staff|employees)|employees?\\s+forget',
);

const GOODS_INDUSTRIES: readonly string[] = ['online_store', 'retail', 'food', 'manufacturing'];
const TEAMS: readonly string[] = ['6_20', '21_100'];

const PLACE_TEXT: Readonly<Record<RecordsPlace, { crm: Text; money: Text }>> = {
  nowhere: {
    crm: {
      ru: 'Записей вы не ведёте: забытую заявку потом не найти.',
      en: 'You keep no records, so a forgotten request cannot be found later.',
    },
    money: {
      ru: 'Записей вы не ведёте, поэтому итог месяца посчитать не из чего.',
      en: 'You keep no records, so there is nothing to total at the end of the month.',
    },
  },
  notebook: {
    crm: {
      ru: 'Записи у вас на бумаге: по ним не видно, кому ответить и кто давно не покупал.',
      en: 'Your records are on paper: they do not show who to answer or who has not bought for a while.',
    },
    money: {
      ru: 'На бумаге итог месяца приходится считать вручную.',
      en: 'On paper the month has to be totalled by hand.',
    },
  },
  sheet: {
    crm: {
      ru: 'Записи у вас в таблице: она не подскажет, кому пора написать.',
      en: 'Your records are in a spreadsheet: it will not tell you who to write to.',
    },
    money: {
      ru: 'В таблицу приход и расход приходится вносить вручную.',
      en: 'In a spreadsheet income and expenses have to be typed in by hand.',
    },
  },
  chat: {
    crm: {
      ru: 'Заявки остаются в переписке: на чём остановились с клиентом, приходится искать.',
      en: 'Requests stay in the chats, so you have to search for where you left off with a customer.',
    },
    money: {
      ru: 'Договорённости остаются в переписке: кто и сколько заплатил, приходится искать.',
      en: 'Agreements stay in the chats, so you have to search for who paid and how much.',
    },
  },
};

const REASON = {
  noCrm: {
    ru: 'CRM вы не назвали. Если её нет, клиентов и сделки можно вести прямо в Ketner.',
    en: 'You did not mention a CRM. If you have none, customers and deals can live in Ketner.',
  },
  debts: {
    ru: 'Вы писали об оплатах и долгах: здесь видно, кто и сколько должен.',
    en: 'You wrote about payments and debts: here you see who owes you and how much.',
  },
  flows: {
    ru: 'Вы писали об учёте денег: здесь он ведётся без отдельной программы.',
    en: 'You wrote about tracking money: here it works without separate software.',
  },
  papers: {
    ru: 'Вы писали о документах: здесь они собираются из прайса и сделки.',
    en: 'You wrote about documents: here they are put together from the price list and the deal.',
  },
  pricing: {
    ru: 'Вы считаете цену под каждый заказ: здесь КП собирается из прайса, а итог считает Ketner.',
    en: 'You price every order separately: here the quote comes from your price list and Ketner adds it up.',
  },
  b2b: {
    ru: 'Вы работаете с компаниями, а им нужны КП, счета и акты.',
    en: 'You work with companies, and they need quotes, invoices and certificates.',
  },
  goods: {
    ru: 'Вы писали о запасах: здесь видно, сколько осталось и что заканчивается.',
    en: 'You wrote about stock: here you see how much is left and what is running out.',
  },
  goodsIndustry: {
    ru: 'У вас есть товар, а складскую программу вы не назвали.',
    en: 'You have goods, and you did not mention any stock software.',
  },
  tasks: {
    ru: 'Вы писали о задачах сотрудников: здесь видно, что сделано и что просрочено.',
    en: 'You wrote about staff tasks: here you see what is done and what is overdue.',
  },
  team: {
    ru: 'У вас команда: поручения и сроки видны в одном месте.',
    en: 'You have a team: tasks and deadlines are visible in one place.',
  },
} as const satisfies Record<string, Text>;

export interface OwnServiceFit {
  id: OwnServiceId;
  reason: Text;
  /** Насколько ясно, что раздел нужен: 3 — человек сам об этом сказал, 2 — следует из его данных. */
  weight: number;
}

type Facts = Pick<Analysis, 'inputText' | 'context' | 'answers'>;

function wordsOf(analysis: Facts): { all: string; answers: string[] } {
  const answers = Object.values(analysis.answers).flatMap((answer) =>
    'value' in answer ? [answer.value] : [],
  );
  const context = analysis.context;
  return {
    answers,
    all: [
      analysis.inputText,
      ...answers,
      ...(context?.tools ?? []).map((tool) => tool.text),
      ...(context?.profile?.existingTools ?? []),
      ...(context?.tasks ?? []).map((task) => task.title),
      ...(context?.recurringProcesses ?? []).flatMap((process) => [
        process.title,
        ...process.steps,
      ]),
    ]
      // Каждая строка — отдельная фраза: «нет» в одном ответе не относится к соседнему.
      .join('\n'),
  };
}

/** Какие разделы подходят этому бизнесу, самые нужные сначала. Без модели, только по словам человека. */
export function fittingOwnServices(analysis: Facts): OwnServiceFit[] {
  const { all, answers } = wordsOf(analysis);
  const profile = analysis.context?.profile;
  const business =
    CUSTOMERS.test(all) ||
    (profile?.customerChannels.length ?? 0) > 0 ||
    profile?.monthlyRequests != null ||
    profile?.monthlyOrders != null ||
    // Отрасль названа, но «образование» бывает и у того, кто учится сам.
    (profile?.industry != null && profile.industry !== 'education' && profile.industry !== 'other');
  if (!business) return [];

  const place =
    PLACES.find(([, pattern]) => pattern.test(all))?.[0] ??
    (answers.some((answer) => /^(?:в переписке|in the chats)\.?$/i.test(answer.trim()))
      ? 'chat'
      : null);
  const accounting = uses(all, ACCOUNTING_IN_USE);
  const fits: OwnServiceFit[] = [];
  const add = (id: OwnServiceId, weight: number, reason: Text) => fits.push({ id, weight, reason });

  if (!uses(all, CRM_IN_USE)) {
    if (place) add('own_crm', 3, PLACE_TEXT[place].crm);
    // В 1С или кассовой программе клиенты уже могут быть: без слов о записях вторую базу не советуем.
    else if (!accounting) add('own_crm', 2, REASON.noCrm);
  }
  if (!accounting) {
    if (DEBTS.test(all)) add('own_money', 3, REASON.debts);
    else if (FLOWS.test(all)) add('own_money', 3, REASON.flows);
    else if (place) add('own_money', 2, PLACE_TEXT[place].money);
  }
  if (PAPERS.test(all) || BILLS.test(all)) add('own_documents', 3, REASON.papers);
  else if (PRICING.test(all)) add('own_documents', 3, REASON.pricing);
  else if (profile?.businessModel === 'b2b' || profile?.businessModel === 'mixed')
    add('own_documents', 2, REASON.b2b);
  if (!uses(all, STOCK_IN_USE)) {
    if (GOODS.test(all)) add('own_stock', 3, REASON.goods);
    else if (GOODS_INDUSTRIES.includes(profile?.industry ?? ''))
      add('own_stock', 2, REASON.goodsIndustry);
  }
  if (TASKS.test(all)) add('own_staff', 3, REASON.tasks);
  else if (TEAMS.includes(profile?.teamSize ?? '')) add('own_staff', 2, REASON.team);

  // Сначала то, о чём человек сказал сам; при равенстве — порядок списка: CRM, деньги, документы.
  return fits.sort(
    (a, b) => b.weight - a.weight || OWN_SERVICE_IDS.indexOf(a.id) - OWN_SERVICE_IDS.indexOf(b.id),
  );
}

/** Разделов Ketner в отчёте: вместе с теми, что предложила модель. */
export const OWN_SERVICES_IN_REPORT = 3;

export interface OwnServiceOffer {
  id: OwnServiceId;
  path: string;
  name: string;
  does: string;
  reason: string;
  launch: 'now' | 'soon';
}

/** Список «Учёт, клиенты и документы в Ketner»: подходящие разделы, которых нет среди возможностей. */
export function ownServiceOffers(
  analysis: Facts & Pick<Analysis, 'status' | 'language'>,
  opportunities: ReadonlyArray<Pick<Opportunity, 'recipe'>>,
  open: boolean,
): OwnServiceOffer[] {
  if (analysis.status !== 'ready') return [];
  const covered = new Set(opportunities.map((item) => item.recipe).filter(isOwnService));
  return fittingOwnServices(analysis)
    .filter((fit) => !covered.has(fit.id))
    .slice(0, Math.max(0, OWN_SERVICES_IN_REPORT - covered.size))
    .map((fit) => {
      const service = OWN_SERVICES[fit.id];
      return {
        id: fit.id,
        path: service.path,
        name: service.name[analysis.language],
        does: service.does[analysis.language],
        reason: fit.reason[analysis.language],
        launch: open ? ('now' as const) : ('soon' as const),
      };
    });
}

// ─── Возможности от модели ────────────────────────────────────────────────────

/**
 * Возможность от модели про раздел Ketner:
 * - «нужна CRM» у бизнеса, у которого её нет, — это своя CRM, а не подключение к чужой;
 * - рецепт раздела назван, а требования нет — добавляем; назван раздел в требованиях без рецепта, и
 *   больше ничего, кроме текстов ИИ, не нужно — ставим рецепт;
 * - черновики в разделе не требуют личного помощника.
 */
export function withOwnService<
  T extends Pick<Opportunity, 'requires' | 'title' | 'solution'> & {
    recipe: Opportunity['recipe'] | undefined;
  },
>(item: T, analysis: Facts): T {
  let requires = item.requires;
  if (
    requires.includes('crm') &&
    !word(CRM_PRODUCTS).test(`${item.title} ${item.solution}`) &&
    !uses(wordsOf(analysis).all, CRM_IN_USE)
  ) {
    requires = requires.filter((id) => id !== 'crm' && id !== 'own_crm');
    requires = [...requires, 'own_crm'];
  }
  let recipe = item.recipe;
  if (isOwnService(recipe) && !requires.includes(recipe)) requires = [...requires, recipe];
  // Черновики для владельца делает сам раздел: помощник в чате ему не нужен.
  if (requires.some(isOwnService) && requires.includes('personal_assistant')) {
    requires = requires.filter((id) => id !== 'personal_assistant');
  }
  if (!recipe) {
    const own = requires.filter(isOwnService);
    const rest = requires.filter((id) => !isOwnService(id) && id !== 'text_generation');
    if (own.length > 0 && rest.length === 0) recipe = own[0]!;
  }
  return requires === item.requires && recipe === item.recipe
    ? item
    : { ...item, requires, recipe };
}

const CLOSED: Text = {
  ru: 'Раздел готов и скоро откроется всем.',
  en: 'This section is built and opens to everyone soon.',
};

/**
 * Возможность в том виде, в каком она доступна аккаунту сейчас. В базе разделы Ketner записаны как
 * готовые: открыт ли раздел, зависит от аккаунта и меняется без нового анализа.
 */
export function withOwnAccess<
  T extends Pick<Opportunity, 'requires' | 'feasibility' | 'feasibilityStatus'>,
>(item: T, open: boolean, language: Language): T {
  // Нужно и то, чего Ketner не умеет, — дело не в закрытом разделе, причина остаётся прежней.
  if (open || !item.requires.some(isOwnService) || item.feasibilityStatus === 'not_supported')
    return item;
  const closed = item.feasibility.available
    .filter((need) => isOwnService(need.capability))
    .map((need) => ({ ...need, status: 'not_supported' as const, hint: CLOSED[language] }));
  const status: FeasibilityStatus = 'not_supported';
  const feasibility: Feasibility = {
    status,
    blockers: [...closed, ...item.feasibility.blockers],
    available: item.feasibility.available.filter((need) => !isOwnService(need.capability)),
  };
  return { ...item, feasibility, feasibilityStatus: status };
}

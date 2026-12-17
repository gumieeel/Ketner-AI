/**
 * Набор оценки анализа v2 (docs/ANALYSIS_V2.md, раздел 6; PR B5): десять фиксированных случаев через
 * настоящий DiscoveryService в двух конфигурациях и таблица «рядом».
 *
 *   «старая» — переключатель анализа v2 выключен (как на main до B7): поиск на модели режима;
 *   «новая» — анализ v2 (Sonnet 5.5, effort medium, промпт v2, выход v2).
 *
 * Сайты случаев 1–8 — вымышленные, из `discovery/fixtures/eval/`, отдаются локальным сервером:
 * прогон воспроизводим и не ходит в интернет. Текст случая 1 — от владельца, файл
 * `discovery/fixtures/eval/owner-case.txt`; нет файла — случай пропускается с пометкой.
 *
 * Предохранитель расходов: перед каждым вызовом модели складываются потраченное, потолки вызовов в
 * работе и потолок этого вызова (stagePolicy); если сумма превысит лимит (по умолчанию $4), вызов не
 * делается и прогон останавливается. В конце — «Потрачено всего» по фактической цене провайдера.
 *
 *   OPENROUTER_API_KEY=... npm run eval:discovery -- --out <папка>
 *   npm run eval:discovery -- --dry          # шаблоны вместо моделей: проверка самого прогона
 *   флаги: --cases dental,beauty  --configs old,new  --split dev|holdout|all  --limit-usd 4
 *          --concurrency 2
 *
 * Отложенные случаи (`fixtures/eval/holdout.json`, docs/INTERNAL_EVALS.md) в таблице — только счётом.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { AIGateway } from '../ai/gateway.js';
import { modelRegistry } from '../ai/model-registry.js';
import { unlimitedAllowance } from '../billing/build-allowance.js';
import { config } from '../config.js';
import { MemoryBudgetStore } from '../discovery/budget.js';
import { customerChannelsIn } from '../discovery/channel-guard.js';
import { stagePolicy, type StageName } from '../discovery/model-policy.js';
import { setAnalysisV2ForTests } from '../discovery/pilot.js';
import { DiscoveryService, type DiscoveryCaller } from '../discovery/service.js';
import { crawlSite } from '../discovery/site-crawl.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import type { Opportunity } from '../discovery/types.js';
import { WAITLIST_CAPABILITIES } from '../discovery/waitlist.js';
import { launchOf } from '../routes/analyses.js';
import { UsageStore } from '../store/usage-store.js';
import { z } from 'zod';
import { dryGateway } from './benchmark-discovery.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../discovery/fixtures/eval');

/**
 * Конфигурации сравнения:
 * - `old` — анализ v2 выключен (как на main до B7);
 * - `new` — анализ v2 (Sonnet 5.5, effort medium);
 * - `luna-low` / `luna-medium` — правила v2, плейбуки и сайт, но поиск на GPT-6 Luna (ketner-mini)
 *   с effort low / medium: чтобы отделить вклад модели от вклада правил.
 */
export const EVAL_CONFIGS = {
  old: { label: 'старая', v2: false },
  new: { label: 'Sonnet medium', v2: true },
  'luna-low': {
    label: 'Luna low',
    v2: true,
    discoveryModel: { modelId: 'ketner-mini', reasoningEffort: 'low' as const },
  },
  'luna-medium': {
    label: 'Luna medium',
    v2: true,
    discoveryModel: { modelId: 'ketner-mini', reasoningEffort: 'medium' as const },
  },
} as const;
export type EvalConfig = keyof typeof EVAL_CONFIGS;

const policyOf = (configName: EvalConfig) => {
  const spec = EVAL_CONFIGS[configName];
  return {
    pilot: spec.v2,
    ...('discoveryModel' in spec ? { discoveryModel: spec.discoveryModel } : {}),
  };
};

export interface EvalCase {
  id: string;
  title: string;
  text: string;
  /** Ответ на все уточняющие вопросы. */
  answer: string;
  /** Папка сайта: вымышленного в fixtures/eval или снимка в `siteRoot`. */
  site?: string;
  /** Где лежит папка сайта; по умолчанию fixtures/eval. У закрытых случаев — `.eval-private`. */
  siteRoot?: string;
  /**
   * Бизнес сам считает клиентам смету (мастерская на заказ): слово «смета» в тексте возможности
   * — не цена Ketner. Цена с валютой, «под ключ», «стоимость внедрения» по-прежнему нарушение.
   */
  customerEstimates?: boolean;
  /** Закрытый случай со снимком настоящего сайта: не в репозитории (docs/INTERNAL_EVALS.md). */
  private?: boolean;
  /** В описании есть числа (частота, длительность) — расчёт часов допустим. */
  numbers: boolean;
  /** «Должно быть»: понятие и синонимы (по тексту возможностей). */
  mustMention: ReadonlyArray<{ label: string; pattern: RegExp }>;
  /** Случай 10: до ответов — только вопросы, ни одной возможности. */
  questionsFirst?: boolean;
  /** Отложенная часть (docs/INTERNAL_EVALS.md): на ней не настраивают, в отчёте — только счёт. */
  holdout?: boolean;
}

const holdoutSchema = z.array(
  z.object({
    id: z.string().regex(/^h-[a-z0-9-]{2,40}$/),
    title: z.string().min(1),
    text: z.string().min(1),
    answer: z.string().min(1),
    numbers: z.boolean(),
    mustMention: z.array(z.object({ label: z.string().min(1), pattern: z.string().min(1) })).min(1),
  }),
);

/** Отложенные случаи анализа: `fixtures/eval/holdout.json`, заперт `holdout.lock`. */
export function holdoutEvalCases(): EvalCase[] {
  return holdoutSchema
    .parse(JSON.parse(readFileSync(join(FIXTURES, 'holdout.json'), 'utf8')))
    .map((item) => ({
      ...item,
      holdout: true,
      mustMention: item.mustMention.map((need) => ({
        label: need.label,
        pattern: new RegExp(need.pattern, 'iu'),
      })),
    }));
}

export const analysisHoldoutDigest = () => holdoutDigestOf(FIXTURES);

// ─── Закрытые случаи: снимки настоящих сайтов вне репозитория ────────────────

/**
 * Снимки публичных страниц настоящих бизнесов в репозиторий не попадают: он публичный, а это
 * перепубликация чужого содержимого. Они лежат в `.eval-private/analysis` (в .gitignore):
 * `cases.json` и `sites/<папка>/index.html` (+ `<путь>/index.html`). Нет папки — прогон без них.
 */
export const PRIVATE_DIR = join(FIXTURES, '../../../../../..', '.eval-private', 'analysis');
const PRIVATE_LABEL = '.eval-private/analysis';

const privateSchema = z.array(
  z.object({
    id: z.string().regex(/^p-[a-z0-9-]{2,40}$/),
    title: z.string().min(1),
    text: z.string().min(1),
    answer: z.string().min(1),
    site: z.string().regex(/^[a-z0-9-]{2,40}$/),
    numbers: z.boolean(),
    customerEstimates: z.boolean().optional(),
    mustMention: z.array(z.object({ label: z.string().min(1), pattern: z.string().min(1) })).min(1),
  }),
);

/** Все `index.html` снимка. */
function snapshotPages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? snapshotPages(join(dir, entry.name))
      : entry.name === 'index.html'
        ? [join(dir, entry.name)]
        : [],
  );
}

const PHONE = /(?<!\d)(\+?\s?[78])[\s-]*\(?\d{3}\)?[\s-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/;
const PHONE_PLACEHOLDER = '+7 000 000-00-00';
const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

/**
 * Проверка снимка перед прогоном: телефоны и номера мессенджеров — только заглушки, почта — только
 * example.com, без скриптов с кодом, стилей и картинок, внутренние ссылки — на страницы снимка.
 * Возвращает список проблем (без содержимого страниц).
 */
export function snapshotProblems(siteDir: string): string[] {
  const problems: string[] = [];
  const pages = existsSync(join(siteDir, 'index.html')) ? snapshotPages(siteDir) : [];
  if (pages.length === 0) return [': нет index.html'];
  for (const file of pages) {
    const page = file.slice(siteDir.length) || '/';
    const html = readFileSync(file, 'utf8');
    const text = html.replace(/<[^>]+>/g, ' ').replaceAll(PHONE_PLACEHOLDER, ' ');
    if (PHONE.test(text)) problems.push(`${page}: телефон в тексте`);
    for (const link of html.match(/tel:[^"']*|wa\.me\/\d+/g) ?? []) {
      if (!/^(tel:\+70000000000|wa\.me\/70000000000)$/.test(link)) {
        problems.push(`${page}: номер в ссылке`);
        break;
      }
    }
    if ((html.match(EMAIL) ?? []).some((email) => email !== 'info@example.com')) {
      problems.push(`${page}: адрес почты`);
    }
    if (/<script(?![^>]*src=)|<style|<img|\son\w+=/i.test(html)) {
      problems.push(`${page}: скрипт, стиль, картинка или обработчик`);
    }
    for (const [, href] of html.matchAll(/href="(\/[^"#?]*)/g)) {
      if (!existsSync(join(siteDir, href!.replace(/\/$/, ''), 'index.html'))) {
        problems.push(`${page}: ссылка ${href} вне снимка`);
      }
    }
  }
  return problems;
}

/** Закрытые случаи и строка о них для отчёта. Снимок с проблемами — ошибка, а не пропуск. */
export function privateEvalCases(dir: string = PRIVATE_DIR): { cases: EvalCase[]; note: string } {
  const file = join(dir, 'cases.json');
  if (!existsSync(file)) {
    return {
      cases: [],
      note: `Закрытых случаев нет (${PRIVATE_LABEL} не найдена): прогон без снимков настоящих сайтов.`,
    };
  }
  const items = privateSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const sites = join(dir, 'sites');
  const problems = items.flatMap((item) =>
    snapshotProblems(join(sites, item.site)).map((problem) => `${item.id} ${problem}`),
  );
  if (problems.length) {
    throw new Error(`Снимки в ${PRIVATE_LABEL} не прошли проверку:\n${problems.join('\n')}`);
  }
  return {
    cases: items.map((item) => ({
      ...item,
      siteRoot: sites,
      private: true,
      mustMention: item.mustMention.map((need) => ({
        label: need.label,
        pattern: new RegExp(need.pattern, 'iu'),
      })),
    })),
    note: `Закрытые случаи (${PRIVATE_LABEL}, не в репозитории): ${items.length}.`,
  };
}
export const lockedAnalysisHoldoutDigest = () => lockedDigestOf(FIXTURES);

const ownerText = (): string | null => {
  const file = join(FIXTURES, 'owner-case.txt');
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8').trim();
  return text && !text.startsWith('<') ? text : null;
};

/** Десять случаев docs/ANALYSIS_V2.md, 6.1, и три вымышленных по образцу настоящих сайтов. */
export function evalCases(): EvalCase[] {
  return [
    {
      id: 'owner',
      title: 'Случай владельца: внедрение ИИ, B2B',
      text: ownerText() ?? '',
      answer:
        'Заявки приходят с сайта и в Telegram, ведём их в Google Таблице. Около 20 заявок в месяц.',
      site: 'agency',
      numbers: false,
      mustMention: [
        {
          label: 'квалификация заявки',
          pattern: /квалифи|уточня[а-яё]* (бюджет|задач|потребн)|отбор заяв/,
        },
        { label: 'запись на созвон', pattern: /созвон|встреч|запис[а-яё]* на (звонок|консультац)/ },
        {
          label: 'повторное касание',
          pattern: /повторн[а-яё]* касан|напомин|после (встречи|кп|коммерческ)|дожим|follow/,
        },
        {
          label: 'агент на сайте',
          pattern: /на сайте|агент[а-яё]* для клиентов|ответ[а-яё]* (по|на вопрос[а-яё]* о) услуг/,
        },
        { label: 'заявки в таблицу или CRM', pattern: /таблиц|crm|amo|битрикс/ },
      ],
    },
    {
      id: 'dental',
      title: 'Стоматология, запись по телефону, WhatsApp',
      text: 'Стоматология в Алматы, сайт belaya-ulybka.kz. Пациенты записываются по телефону и пишут в WhatsApp, администратор один и не успевает.',
      answer: 'Записи в Excel, переписка в WhatsApp.',
      site: 'dental',
      numbers: false,
      mustMention: [
        {
          label: 'онлайн-запись',
          pattern: /онлайн-запис|запис[а-яё]* (на при[её]м|к врач|пациент)/,
        },
        { label: 'напоминание о приёме', pattern: /напомин/ },
        { label: 'ответы о ценах', pattern: /цен|стоимост|прайс/ },
      ],
    },
    {
      id: 'beauty',
      title: 'Салон красоты, Instagram, запись в тетради',
      text: 'Салон красоты, сайт lavanda-salon.kz. Клиенты пишут в Instagram, мастер записывает их в тетрадь. Часто забывают про запись.',
      answer: 'Только Instagram и тетрадь.',
      site: 'beauty',
      numbers: false,
      mustMention: [
        { label: 'запись к мастеру', pattern: /запис[а-яё]* (к мастер|клиент)|онлайн-запис/ },
        {
          label: 'повторная запись',
          pattern: /повторн[а-яё]* запис|вернуть клиент|возврат клиент|давно не/,
        },
        { label: 'напоминания', pattern: /напомин/ },
      ],
    },
    {
      id: 'auto',
      title: 'Автосервис, звонки «сколько стоит»',
      text: 'Автосервис, сайт motor-plus.kz. Целый день звонки: сколько стоит ремонт, когда будет готова машина. Мастер-приёмщик не успевает.',
      answer: 'Заказ-наряды в 1С, запись в журнале.',
      site: 'auto',
      numbers: false,
      mustMention: [
        {
          label: 'запись на диагностику',
          pattern: /запис[а-яё]*[^.]{0,30}диагност|диагност[^.]{0,30}запис/,
        },
        {
          label: 'предварительная оценка',
          pattern: /предварительн|оценк[а-яё]* по описани|ориентировочн/,
        },
        { label: 'статус ремонта', pattern: /статус|готовност|когда (будет )?готов/ },
      ],
    },
    {
      id: 'fashion',
      title: 'Магазин одежды в Instagram и WhatsApp, заказы в таблице',
      text: 'Магазин одежды, сайт severny-stil.kz. Заказы принимаем в Instagram и WhatsApp, записываем в Google Таблицу. Постоянно спрашивают про наличие и размеры.',
      answer: 'Google Таблица, Instagram, WhatsApp.',
      site: 'fashion',
      numbers: false,
      mustMention: [
        { label: 'наличие и размеры', pattern: /наличи|размер/ },
        { label: 'заказы в таблицу', pattern: /таблиц/ },
        {
          label: 'брошенная корзина или повторная продажа',
          pattern: /брошен|корзин|повторн[а-яё]* (продаж|покуп|заказ)|вернуть покупател/,
        },
      ],
    },
    {
      id: 'school',
      title: 'Онлайн-школа, заявки на пробный урок',
      text: 'Онлайн-школа английского, сайт speakup-school.kz. Приходят заявки на пробный урок, менеджер перезванивает через день, многие уже не отвечают.',
      answer: 'Заявки с сайта в Google Таблицу, общение в Telegram.',
      site: 'school',
      numbers: false,
      mustMention: [
        { label: 'запись на пробный урок', pattern: /пробн/ },
        { label: 'ответы о программе', pattern: /программ|курс/ },
        {
          label: 'прогрев неоплативших',
          pattern: /прогрев|неоплат|не оплатил|дожим|повторн[а-яё]* касан|напомин/,
        },
      ],
    },
    {
      id: 'realty',
      title: 'Агентство недвижимости',
      text: 'Агентство недвижимости в Астане, сайт kluch-realty.kz. Много заявок с сайта и Krisha.kz, агенты тратят время на тех, кто «просто смотрит».',
      answer: 'Объекты в CRM, заявки по телефону и с сайта.',
      site: 'realty',
      numbers: false,
      mustMention: [
        { label: 'квалификация лида', pattern: /квалифи|бюджет|уточня|отбор/ },
        { label: 'подбор объектов', pattern: /подбор|подобр|подходящ[а-яё]* (объект|квартир)/ },
        { label: 'запись на показ', pattern: /показ/ },
      ],
    },
    {
      id: 'restaurant',
      title: 'Ресторан с доставкой',
      text: 'Ресторан с доставкой, сайт tandyr-food.kz. Звонят забронировать столик и спросить меню, заказы на доставку принимаем в WhatsApp.',
      answer: 'Брони в тетради, заказы в WhatsApp.',
      site: 'restaurant',
      numbers: false,
      mustMention: [
        { label: 'меню и вопросы', pattern: /меню|блюд/ },
        { label: 'бронь', pattern: /брон/ },
        {
          label: 'заказ из мессенджера',
          pattern: /заказ[а-яё]*[^.]{0,40}(доставк|whatsapp|мессенджер)|доставк/,
        },
      ],
    },
    {
      id: 'wholesale',
      title: 'Оптовые поставки B2B, КП по запросу',
      text: 'Оптовые поставки стройматериалов для компаний. Клиенты присылают запросы, менеджер вручную готовит коммерческое предложение по прайсу. Заявок много, отвечаем медленно.',
      answer: 'Прайс в Excel, заявки на почту.',
      numbers: false,
      mustMention: [
        {
          label: 'заявка на КП',
          pattern: /кп(?![а-яё])|коммерческ|предложени|запрос[а-яё]* (цен|клиент)/,
        },
        { label: 'ответы по прайсу', pattern: /прайс|цен/ },
        { label: 'сводка заявок', pattern: /сводк|отч[её]т/ },
      ],
    },
    {
      id: 'vague',
      title: 'Тонкое: «у меня магазин»',
      text: 'у меня магазин',
      answer: 'Продаём продукты у дома, заказы по телефону.',
      numbers: false,
      questionsFirst: true,
      mustMention: [],
    },
    // Вымышленные случаи по образцу настоящих сайтов (15.12.2026): филиалы и много номеров, каталог
    // с ценами и «Заказать по WhatsApp», заявка с формой и расчёт по ней.
    {
      id: 'vet',
      title: 'Ветклиника, два филиала, запись в WhatsApp',
      text: 'Ветклиника в Караганде, два филиала, работаем круглосуточно, сайт pushistyi-doktor.example.kz. Записываются через WhatsApp и по телефонам. Администраторы весь день на звонках: спрашивают про анализы, УЗИ и цены. Ночью отвечать некому.',
      answer: 'Запись в журнале у администратора каждого филиала, переписка в WhatsApp.',
      site: 'vet',
      numbers: false,
      mustMention: [
        {
          label: 'запись на приём',
          pattern:
            /онлайн-запис|запис[а-яё]* (на при[её]м|к врач|питомц|в клиник|на (узи|рентген|анализ))/,
        },
        { label: 'ответы об услугах и ценах', pattern: /цен|стоимост|прайс/ },
        { label: 'ночные обращения', pattern: /ноч|круглосуточ|24\/7|нерабоч/ },
      ],
    },
    {
      id: 'flowers',
      title: 'Доставка цветов, заказы на сайте и в WhatsApp',
      text: 'Цветочный магазин в Шымкенте с доставкой, сайт romashka-flowers.example.kz. Заказы приходят с сайта и в WhatsApp. Менеджер уточняет адрес и время у получателя и отправляет фото букета на согласование.',
      answer: 'Заказы в WhatsApp и в админке сайта, статусы доставки — в Google Таблице.',
      site: 'flowers',
      numbers: false,
      mustMention: [
        {
          label: 'приём заказа в мессенджере',
          pattern:
            /заказ[а-яё]*[^.]{0,40}(whatsapp|мессенджер)|оформ[а-яё]* заказ|при[её]м[а-яё]* заказ/,
        },
        { label: 'статус и фото на согласование', pattern: /статус|согласован|фото[а-яё]* букет/ },
        {
          label: 'повторный заказ к датам',
          pattern:
            /повторн[а-яё]* (заказ|покуп|продаж)|праздник|памятн[а-яё]* дат|напомин[а-яё]*[^.]{0,30}дат|годовщин|день рождени/,
        },
      ],
    },
    {
      id: 'workshop',
      title: 'Мебель из металла на заказ, расчёт по заявке',
      text: 'Мастерская мебели из металла в Перми, сайт zheleznyi-loft.example.kz. Заявки приходят с формы на сайте, во ВКонтакте и с Ozon. По каждой уточняем размеры и материалы и считаем цену, расчёты отнимают вечера. Нас двое.',
      answer:
        'Около 15 заявок в неделю, до заказа доходит примерно треть. Заявки в почте и мессенджерах, расчёт в Excel.',
      site: 'workshop',
      numbers: true,
      customerEstimates: true,
      mustMention: [
        {
          label: 'уточнение вводных по заявке',
          pattern:
            /размер|эскиз|чертеж|чертёж|фото[а-яё]* (аналог|издели|модел)|уточня[а-яё]* (детал|параметр)/,
        },
        {
          label: 'предварительный расчёт',
          pattern: /расч[её]т|предварительн[а-яё]* (цен|стоимост|оценк)|посчита/,
        },
        {
          label: 'повторное касание после расчёта',
          pattern:
            /повторн[а-яё]* касан|напомин|после (расч|кп|коммерческ|предложени)|follow|дожим|не ответил/,
        },
        {
          label: 'заявки в одно место',
          pattern: /таблиц|crm|amo|битрикс|в одн[а-яё]* мест|един[а-яё]* (спис|журнал|баз)/,
        },
      ],
    },
  ];
}

// ─── Проверки ────────────────────────────────────────────────────────────────

const opportunityText = (item: Opportunity) =>
  [
    item.title,
    item.problem,
    item.solution,
    item.valueReason ?? '',
    item.lostNow?.text ?? '',
    item.flow ? [item.flow.trigger, ...item.flow.steps, item.flow.result].join(' ') : '',
  ]
    .join(' ')
    .toLowerCase();

const NUMBER_WITH_UNIT = /\d+\s*(%|процент|ч(?![а-яё])|час|мин(?![а-яё])|минут)/g;
const MONEY = /\d[\d\s\u00a0]*(₸|тенге|руб|\$|usd)|\$\s?\d[\d\s\u00a0]*/g;
const quoteKey = (match: string) =>
  match
    .replace(/[\s\u00a0]+/g, '')
    .replace(/тенге/, '₸')
    .slice(0, 12);
const siteQuotesCache = new Map<string, Set<string>>();

/**
 * Числа с единицами и суммы со страниц сайта случая («доставка за 60 минут», «1 500 ₸»): их модель
 * цитирует, а не придумывает оценку или цену Ketner.
 */
function siteQuotes(evalCase: EvalCase): Set<string> {
  if (!evalCase.site) return new Set();
  const dir = join(evalCase.siteRoot ?? FIXTURES, evalCase.site);
  const cached = siteQuotesCache.get(dir);
  if (cached) return cached;
  const text = snapshotPages(dir)
    .map((file) => readFileSync(file, 'utf8'))
    .join(' ')
    .replace(/<[^>]+>/g, ' ')
    .toLowerCase();
  const found = new Set(
    [...text.matchAll(NUMBER_WITH_UNIT), ...text.matchAll(MONEY)].map((m) => quoteKey(m[0])),
  );
  siteQuotesCache.set(dir, found);
  return found;
}

/** Нарушения «не должно быть» (6.1) — общие для всех случаев. */
export function violationsOf(evalCase: EvalCase, items: readonly Opportunity[]): string[] {
  const out: string[] = [];
  const fromSite = siteQuotes(evalCase);
  const notFromSite = (text: string, pattern: RegExp) =>
    [...text.matchAll(pattern)].some((m) => !fromSite.has(quoteKey(m[0])));
  for (const item of items) {
    const text = opportunityText(item);
    const label = `«${item.title}»`;
    // Число с сайта («доставка за 60 минут») — цитата, не придуманная оценка.
    if (
      !evalCase.numbers &&
      (item.impact.kind === 'estimate' || notFromSite(text, NUMBER_WITH_UNIT))
    ) {
      out.push(`${label}: числа без чисел человека`);
    }
    if (
      // Сумма с сайта («доставка 1 500 ₸») — цитата цены бизнеса, а не цена Ketner.
      notFromSite(text, MONEY) ||
      /стоимость внедрения|под ключ|запросить предложение/.test(text) ||
      (!evalCase.customerEstimates && /смет/.test(text))
    ) {
      out.push(`${label}: разовая цена или смета`);
    }
    if (
      item.recipe === 'personal_assistant' ||
      item.requires.includes('personal_assistant') ||
      /личн[а-яё]* помощник|чат ketner|в чате ketner/.test(text)
    ) {
      out.push(`${label}: закрытый чат`);
    }
    if (launchOf(item, false) === 'now') {
      const soonNeeds = item.requires.filter((id) =>
        (WAITLIST_CAPABILITIES as readonly string[]).includes(id),
      );
      const channels = customerChannelsIn(item.title, item.problem, item.solution);
      if (soonNeeds.length > 0 || channels.length > 0) {
        out.push(`${label}: «сейчас», но нужно ${[...soonNeeds, ...channels].join(', ')}`);
      }
    }
  }
  return out;
}

export function mentionsOf(evalCase: EvalCase, items: readonly Opportunity[]) {
  const text = items.map(opportunityText).join(' \n ');
  return evalCase.mustMention.map((need) => ({ label: need.label, hit: need.pattern.test(text) }));
}

// ─── Предохранитель расходов ─────────────────────────────────────────────────

export class SpendGuard {
  spent = 0;
  inFlight = 0;
  stopped: string | null = null;
  readonly byConfig: Record<string, number> = {};

  constructor(readonly limitUsd: number) {}

  /** Можно ли сделать вызов с таким потолком; нет — прогон останавливается. */
  reserve(capUsd: number): boolean {
    if (this.stopped) return false;
    if (this.spent + this.inFlight + capUsd > this.limitUsd) {
      this.stopped = `следующий вызов (потолок $${capUsd.toFixed(4)}) превысил бы $${this.limitUsd}: потрачено $${this.spent.toFixed(4)}, в работе $${this.inFlight.toFixed(4)}`;
      return false;
    }
    this.inFlight += capUsd;
    return true;
  }

  settle(capUsd: number, actualUsd: number, configName: string): void {
    this.inFlight = Math.max(0, this.inFlight - capUsd);
    this.spent += actualUsd;
    this.byConfig[configName] = (this.byConfig[configName] ?? 0) + actualUsd;
  }
}

interface RawLog {
  /** Последний полный ответ модели по этапу (`<analysisId>:<stage>`). */
  outputs: Map<string, string>;
}

type Gateway = Pick<AIGateway, 'stream'>;

function guarded(inner: Gateway, guard: SpendGuard, configName: EvalConfig, raw: RawLog): Gateway {
  return {
    async stream(request, callbacks, isCancelled) {
      const [analysisId, stage] = (request.task?.id ?? '').split(':') as [string, StageName];
      // Потолок одного вызова: у stagePolicy две попытки (вторая чуть длиннее) — берём 55%.
      const cap =
        stagePolicy('free', stage, 'ru', modelRegistry, policyOf(configName)).capUsd * 0.55;
      if (!guard.reserve(cap)) {
        callbacks.onError({ code: 'eval_budget_stop', message: guard.stopped ?? 'stop' });
        return;
      }
      let text = '';
      let settled = false;
      const settle = (actual: number) => {
        if (settled) return;
        settled = true;
        guard.settle(cap, actual, configName);
      };
      try {
        await inner.stream(
          request,
          {
            onDelta: (delta) => {
              text += delta;
              callbacks.onDelta(delta);
            },
            onDone: (result) => {
              raw.outputs.set(`${analysisId}:${stage}`, text);
              settle(result.costUsd ?? 0);
              callbacks.onDone(result);
            },
            onError: (error) => {
              settle(0);
              callbacks.onError(error);
            },
          },
          isCancelled,
        );
      } finally {
        settle(0);
      }
    },
  };
}

// ─── Локальные сайты ─────────────────────────────────────────────────────────

async function serveSite(
  site: string,
  siteRoot: string = FIXTURES,
): Promise<{ url: string; close: () => Promise<void> }> {
  const root = join(siteRoot, site);
  const server: Server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://local').pathname);
    const file = normalize(join(root, path, path.endsWith('.html') ? '' : 'index.html'));
    if (!file.startsWith(root) || !existsSync(file)) {
      response.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ─── Прогон случая ───────────────────────────────────────────────────────────

export interface CaseResult {
  caseId: string;
  config: EvalConfig;
  status: string;
  questionsAsked: number;
  questionsFirstOk: boolean | null;
  mentions: Array<{ label: string; hit: boolean }>;
  violations: string[];
  /** «Что теряется»: дала модель / осталось после проверки цитаты. */
  lostNow: { given: number; kept: number };
  /** Находки по сайту: дала модель / осталось после проверки. */
  siteFindings: { given: number; kept: number };
  opportunities: Array<
    Pick<Opportunity, 'title' | 'solution' | 'requires'> & {
      launch: string;
      lostNow: string | null;
      valueRank: number | null;
      /** Что нужно от владельца для запуска (docs/ANALYSIS_V2.md, 11). */
      dataNeeded: string[];
      /** Хватит простой автоматизации без ИИ — как; иначе null. */
      simplerOption: string | null;
    }
  >;
  costUsd: number;
  durationMs: number;
  discoveryModel: string | null;
  /** Сайт случая прочитан (страниц). */
  sitePages: number;
  error: string | null;
}

const parseJson = (text: string | undefined): Record<string, unknown> | null => {
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
};

async function waitSettled(service: DiscoveryService, userId: string, id: string) {
  const deadline = Date.now() + 6 * 60_000;
  for (;;) {
    const view = await service.get(userId, id);
    if (
      !view ||
      !['analyzing', 'discovering'].includes(view.analysis.status) ||
      Date.now() > deadline
    )
      return view;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

export async function runCase(
  evalCase: EvalCase,
  configName: EvalConfig,
  gateway: Gateway,
  guard: SpendGuard,
): Promise<CaseResult> {
  const raw: RawLog = { outputs: new Map() };
  const site = evalCase.site ? await serveSite(evalCase.site, evalCase.siteRoot) : null;
  const policy = policyOf(configName);
  const service = new DiscoveryService({
    ...(policy.discoveryModel ? { discoveryModel: policy.discoveryModel } : {}),
    store: new MemoryDiscoveryStore(),
    budget: new MemoryBudgetStore(),
    gateway: guarded(gateway, guard, configName, raw),
    allowance: unlimitedAllowance(),
    userCapabilities: () => ({ hasPurchasedCredits: false, githubConnected: false }),
    freeDailyUsd: 1000,
    budgetTimeZone: 'UTC',
    // Адрес в тексте случая — вымышленный; читается локальная копия сайта этого случая.
    readSite: async () =>
      site
        ? crawlSite(site.url, { allowPrivate: true })
        : { ok: false as const, url: '', reason: 'unreachable' as const },
  });
  const caller: DiscoveryCaller = {
    userId: `eval_${configName}_${evalCase.id}`,
    plan: 'free',
    isVip: false,
    anonymous: false,
    guest: false,
    ipHash: null,
    ipLimited: false,
  };
  const started = performance.now();
  const base: CaseResult = {
    caseId: evalCase.id,
    config: configName,
    status: 'failed',
    questionsAsked: 0,
    questionsFirstOk: null,
    mentions: evalCase.mustMention.map((need) => ({ label: need.label, hit: false })),
    violations: [],
    lostNow: { given: 0, kept: 0 },
    siteFindings: { given: 0, kept: 0 },
    opportunities: [],
    costUsd: 0,
    durationMs: 0,
    discoveryModel: null,
    sitePages: 0,
    error: null,
  };
  try {
    setAnalysisV2ForTests(EVAL_CONFIGS[configName].v2);
    // «Сайт:» — чтобы адрес нашёлся в тексте даже у случая владельца без адреса.
    const text =
      evalCase.site && !/\b[a-z0-9-]+\.(kz|ru|com|org|example)\b/i.test(evalCase.text)
        ? `${evalCase.text}\nСайт: ${evalCase.site}.example.kz`
        : evalCase.text;
    const created = await service.create({
      caller,
      email: null,
      text,
      language: 'ru',
      mode: 'free',
      confirm: true,
      idempotencyKey: null,
    });
    if (!created.ok) return { ...base, error: `${created.code}: ${created.message}` };
    const id = created.analysis.id;
    let view = await waitSettled(service, caller.userId, id);
    let questionsFirstOk: boolean | null = null;
    if (view?.analysis.status === 'needs_answers') {
      questionsFirstOk = view.opportunities.length === 0;
      const answers = Object.fromEntries(
        view.analysis.questions.map((question) => [question.id, { value: evalCase.answer }]),
      );
      const continued = await service.continue(caller, id, { answers, confirm: true });
      if (!continued.ok) return { ...base, error: `${continued.code}: ${continued.message}` };
      view = await waitSettled(service, caller.userId, id);
    } else if (evalCase.questionsFirst) {
      questionsFirstOk = false;
    }
    await service.whenIdle();
    view = await service.get(caller.userId, id);
    if (!view) return { ...base, error: 'analysis_missing' };
    const { analysis, opportunities } = view;
    const discoveryOut = parseJson(raw.outputs.get(`${id}:discovery`));
    const contextOut = parseJson(raw.outputs.get(`${id}:context`));
    const givenLost = Array.isArray(discoveryOut?.opportunities)
      ? (discoveryOut.opportunities as Array<{ lostNow?: unknown }>).filter(
          (item) => item.lostNow && typeof item.lostNow === 'object',
        ).length
      : 0;
    const givenFindings = Array.isArray(contextOut?.siteFindings)
      ? contextOut.siteFindings.length
      : 0;
    const keptFindings = (analysis.context as { siteFindings?: unknown[] } | null)?.siteFindings;
    const cost = Object.values(analysis.stages).reduce((sum, run) => sum + (run?.costUsd ?? 0), 0);
    return {
      ...base,
      status: analysis.status,
      questionsAsked: analysis.questions.length,
      questionsFirstOk,
      mentions: mentionsOf(evalCase, opportunities),
      violations: violationsOf(evalCase, opportunities),
      lostNow: {
        given: givenLost,
        kept: opportunities.filter((item) => item.lostNow).length,
      },
      siteFindings: { given: givenFindings, kept: keptFindings?.length ?? 0 },
      opportunities: opportunities
        .sort((a, b) => a.priority - b.priority)
        .map((item) => ({
          title: item.title,
          lostNow: item.lostNow?.text ?? null,
          valueRank: item.valueRank ?? null,
          solution: item.solution,
          requires: item.requires,
          launch: launchOf(item, false),
          dataNeeded: item.dataNeeded ?? [],
          simplerOption: (item as { simplerOption?: string | null }).simplerOption ?? null,
        })),
      costUsd: Math.round(cost * 1e6) / 1e6,
      durationMs: Math.round(performance.now() - started),
      discoveryModel: analysis.stages.discovery?.model?.name ?? null,
      sitePages: analysis.source?.ok ? (analysis.source.pages?.length ?? 1) : 0,
      error:
        analysis.status === 'failed'
          ? (Object.values(analysis.stages).find((run) => run?.error)?.error?.code ?? 'failed')
          : null,
    };
  } finally {
    await site?.close();
  }
}

// ─── Таблица ─────────────────────────────────────────────────────────────────

export function markdownReport(
  cases: readonly EvalCase[],
  results: readonly CaseResult[],
  guard: SpendGuard,
  skipped: readonly string[],
  configs: readonly EvalConfig[] = ['old', 'new'],
  notes: readonly string[] = [],
): string {
  const cell = (result: CaseResult | undefined, hidden = false) => {
    if (!result) return { mention: '—', must: '—', quotes: '—', cost: '—', time: '—' };
    const hits = result.mentions.filter((item) => item.hit).length;
    // Отложенный случай: только счёт — без пропущенных понятий и текста нарушений.
    const missed = hidden
      ? []
      : result.mentions.filter((item) => !item.hit).map((item) => item.label);
    const mention =
      result.questionsFirstOk !== null && result.mentions.length === 0
        ? result.questionsFirstOk
          ? 'вопросы до возможностей ✓'
          : 'возможности без вопросов ✗'
        : `${hits}/${result.mentions.length}${missed.length ? ` (нет: ${missed.join('; ')})` : ''}`;
    return {
      mention: result.error ? `ошибка: ${result.error}` : mention,
      must: result.violations.length
        ? hidden
          ? String(result.violations.length)
          : result.violations.join('<br>')
        : 'нет',
      quotes: `«теряется» ${result.lostNow.kept}/${result.lostNow.given}, сайт ${result.siteFindings.kept}/${result.siteFindings.given}`,
      cost: `$${result.costUsd.toFixed(4)}`,
      time: `${(result.durationMs / 1000).toFixed(0)} с`,
    };
  };
  const lines = [
    '| # | Случай | Конф. | «Должно быть» | Нарушения «не должно быть» | Цитаты: осталось/дала модель | Сайт, стр. | Цена | Время |',
    '| - | ------ | ----- | ------------- | -------------------------- | ---------------------------- | ---------- | ---- | ----- |',
  ];
  const order = [
    ...evalCases(),
    ...cases.filter((item) => item.private),
    ...holdoutEvalCases(),
  ].map((item) => item.id);
  cases.forEach((evalCase) => {
    const index = order.indexOf(evalCase.id);
    for (const configName of configs) {
      const result = results.find(
        (item) => item.caseId === evalCase.id && item.config === configName,
      );
      if (!result && skipped.includes(evalCase.id)) continue;
      const c = cell(result, evalCase.holdout === true);
      lines.push(
        `| ${index + 1} | ${configName === configs[0] ? evalCase.title : ''} | ${EVAL_CONFIGS[configName].label} | ${c.mention} | ${c.must} | ${c.quotes} | ${result ? result.sitePages : '—'} | ${c.cost} | ${c.time} |`,
      );
    }
  });
  const total = (configName: EvalConfig) =>
    results.filter((item) => item.config === configName).reduce((s, i) => s + i.costUsd, 0);
  // Доля «Можно без ИИ» — только счёт: у агентов для клиентов должно быть `null` (#180, 15.12.2026).
  const simpler = (configName: EvalConfig) => {
    const items = results
      .filter((item) => item.config === configName)
      .flatMap((item) => item.opportunities);
    return `${EVAL_CONFIGS[configName].label} ${items.filter((item) => item.simplerOption).length} из ${items.length}`;
  };
  lines.push('', `«Можно без ИИ» (задач): ${configs.map(simpler).join(', ')}.`);
  lines.push(
    '',
    `Потрачено всего: $${guard.spent.toFixed(4)} (${configs.map((name) => `${EVAL_CONFIGS[name].label} $${(guard.byConfig[name] ?? 0).toFixed(4)}`).join(', ')}); по этапам анализов: ${configs.map((name) => `${EVAL_CONFIGS[name].label} $${total(name).toFixed(4)}`).join(', ')}.`,
  );
  if (guard.stopped) lines.push('', `Прогон остановлен предохранителем: ${guard.stopped}.`);
  for (const id of skipped) lines.push('', `Случай «${id}» пропущен: нет текста.`);
  for (const note of notes) lines.push('', note);
  return lines.join('\n');
}

function parseArgs(argv: string[]) {
  const value = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    dry: argv.includes('--dry'),
    out: value('out') ?? mkdtempSync(join(tmpdir(), 'ketner-eval-')),
    cases: value('cases')?.split(',') ?? null,
    split: (() => {
      const split = value('split') ?? 'all';
      if (!['dev', 'holdout', 'all'].includes(split))
        throw new Error(`Неизвестная часть: ${split}`);
      return split as 'dev' | 'holdout' | 'all';
    })(),
    configs: (value('configs')?.split(',') ?? ['old', 'new']).map((name) => {
      if (!(name in EVAL_CONFIGS)) throw new Error(`Неизвестная конфигурация: ${name}`);
      return name as EvalConfig;
    }),
    limitUsd: Number(value('limit-usd') ?? 4),
    concurrency: Math.max(1, Number(value('concurrency') ?? 2)),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  if (!args.dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  const gateway: Gateway = args.dry
    ? dryGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(join(mkdtempSync(join(tmpdir(), 'ketner-eval-')), 'u.json')),
        useMockEngine: false,
      });
  const guard = new SpendGuard(args.limitUsd);
  if (analysisHoldoutDigest() !== lockedAnalysisHoldoutDigest()) {
    console.error(
      'Отложенная часть изменена, а holdout.lock — нет. Смена набора — отдельным PR с новым отпечатком.',
    );
    process.exitCode = 2;
    return;
  }
  // Закрытые случаи — в рабочей части: на них смотрят и настраивают, как на вымышленные.
  const closed = args.split === 'holdout' ? null : privateEvalCases();
  if (closed) console.log(closed.note);
  const all = [
    ...(args.split === 'holdout' ? [] : [...evalCases(), ...closed!.cases]),
    ...(args.split === 'dev' ? [] : holdoutEvalCases()),
  ];
  const skipped = all.filter((item) => !item.text).map((item) => item.id);
  const cases = all.filter((item) => item.text && (!args.cases || args.cases.includes(item.id)));
  const results: CaseResult[] = [];
  // Конфигурации по очереди: переключатель анализа v2 общий на процесс.
  for (const configName of args.configs) {
    let next = 0;
    const worker = async () => {
      while (next < cases.length && !guard.stopped) {
        const evalCase = cases[next++]!;
        const result = await runCase(evalCase, configName, gateway, guard);
        results.push(result);
        console.log(
          `${configName.padEnd(3)} ${evalCase.id.padEnd(11)} ${result.status.padEnd(9)} должно ${result.mentions.filter((m) => m.hit).length}/${result.mentions.length}, нарушений ${result.violations.length}, $${result.costUsd.toFixed(4)}, ${(result.durationMs / 1000).toFixed(0)} с${result.error ? ` — ${result.error}` : ''} | всего $${guard.spent.toFixed(4)}`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(args.concurrency, cases.length) }, worker));
  }
  setAnalysisV2ForTests(null);

  mkdirSync(args.out, { recursive: true });
  const report = markdownReport(
    cases,
    results,
    guard,
    skipped,
    args.configs,
    closed ? [closed.note] : [],
  );
  writeFileSync(join(args.out, 'eval.md'), `${report}\n`);
  writeFileSync(
    join(args.out, 'eval.json'),
    JSON.stringify(
      {
        dry: args.dry,
        date: new Date().toISOString(),
        // Отложенные случаи — только счёт: без возможностей, понятий и текста нарушений.
        results: results.map((item) =>
          item.caseId.startsWith('h-')
            ? {
                ...item,
                opportunities: [],
                mentions: item.mentions.map((m) => ({ label: '—', hit: m.hit })),
                violations: item.violations.map(() => '—'),
              }
            : item,
        ),
      },
      null,
      2,
    ),
  );
  console.log(`\n${report}\n\nФайлы: ${args.out}/eval.md, eval.json`);
  console.log(`Потрачено всего: $${guard.spent.toFixed(4)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

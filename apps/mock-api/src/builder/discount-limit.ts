/**
 * Предел скидки (docs/SKILLS_V4.md, 2.3). Владелец говорит, до какого процента агент скидывает сам;
 * ответ со скидкой больше или без разрешения код клиенту не отправляет, а отдаёт владельцу черновиком.
 *
 * Проверка — по тексту ответа, поэтому строгая: лишний раз спросит владельца, но чужую скидку не
 * пропустит. Скидки, о которых владелец написал сам («пенсионерам 5%»), — его слова, их не задерживаем.
 */

import { z } from 'zod';
import type { Language } from '../types.js';

export const discountRuleSchema = z.strictObject({
  percent: z.number().int().min(1).max(90),
  /** Заказ не меньше этой суммы. */
  from: z.number().positive().max(1_000_000_000).optional(),
  /** Только на эти услуги или товары. */
  services: z.array(z.string().trim().min(2).max(60)).min(1).max(10).optional(),
});
export type DiscountRule = z.infer<typeof discountRuleSchema>;

const DISCOUNT =
  /скид(?:к\p{L}*|ок|ыва\p{L}*|н\p{L}*)|(?<!\p{L})скин(?:у|ем|ут|уть)|уступ(?:им|лю|ить|аем|к\p{L}*)|дисконт|дешевле на|жеңілдік|discount|(?<!\p{L})\d+ ?% off/iu;
const INSTEAD = /(?<!\p{L})(?:вместо|instead of)(?!\p{L})/iu;
const ORDER = /(?<!\p{L})(?:при|for) (?:заказ|покупк|сумм|чек|an order|orders)\p{L}*/iu;
/** «Скидок нет», «20% дать не можем», «про скидку уточню» — не обещание. */
const DENIED =
  /(?<!\p{L})(?:нет|не(?! (?:больше|более|менее|только))|без|нельзя|невозможн\p{L}*|уточн\p{L}*|спро(?:шу|сим)|узна(?:ю|ем)|передам|жоқ|no|not|cannot|can['’]?t|unable|check with|ask|confirm)(?!\p{L})/iu;
const PERCENT = /(\d{1,3}(?:[.,]\d+)?)\s{0,2}(?:%|процент\p{L}*|пайыз\p{L}*|percent)/giu;
const MONEY =
  /(\d[\d\s\u00a0\u202f]*(?:[.,]\d{1,2})?)\s?(тыс(?:яч\p{L}*|\.)?|k(?!\p{L}))?\s?(?:₸|₽|\$|€|тг(?!\p{L})|тенге|теңге|руб\p{L}*|р(?!\p{L})|сом\p{L}*|kzt|rub|usd|доллар\p{L}*|тыс\p{L}*)/giu;

const numeric = (raw: string) => {
  const text = raw.replace(/[\s\u00a0\u202f]/gu, '');
  // «45.000» — тысячи, «4,5» — дробь.
  return Number(/[.,]\d{3}$/.test(text) ? text.replace(/[.,]/g, '') : text.replace(',', '.'));
};
const WORDS: ReadonlyArray<readonly [RegExp, string]> = (
  [
    ['пятнадцат', 15],
    ['двадцат', 20],
    ['тридцат', 30],
    ['сорок', 40],
    ['пятьдесят|пятидесят', 50],
    ['семьдесят|семидесят', 70],
    ['десят', 10],
    ['пят', 5],
    ['сем', 7],
    ['тр[её]х|три', 3],
  ] as const
).map(([word, value]) => [
  new RegExp(`(?<!\\p{L})(?:${word})\\p{L}*(?=[\\s-]?процент)`, 'giu'),
  `${value} `,
]);
/** Клиент просил скидку, и агент согласился: «хорошо, отдадим за 30 000». */
const AGREED =
  /(?<!\p{L})(?:отда(?:м|дим)|договорились|сделаем за|пойд[её]т|deal|agreed)(?!\p{L})/iu;
/** «пятнадцать процентов» → «15 процентов», «за полцены» → «скидка 50%». */
const withDigits = (text: string) =>
  WORDS.reduce((value, [word, digits]) => value.replace(word, digits), text).replace(
    /(?<!\p{L})(?:за )?(?:полцены|половину цены|half price)(?!\p{L})/giu,
    'скидка 50%',
  );
const percents = (text: string) => [...text.matchAll(PERCENT)].map((found) => numeric(found[1]!));
const sums = (text: string) =>
  [...text.matchAll(MONEY)].map((found) => numeric(found[1]!) * (found[2] ? 1_000 : 1));
/** Любые числа владельца: в прайсе цена часто без валюты. */
const numbers = (text: string) =>
  [...text.matchAll(/\d[\d\s\u00a0\u202f]*(?:[.,]\d+)?/gu)].map((found) => numeric(found[0]));

/** «20% не можем, но сделаем 10%» — две разные мысли. */
const clauses = (text: string) =>
  text
    .split(/[!?;\n]+|\.(?!\d)|,?\s+(?:но|зато|однако|а|but|however|бірақ)\s+/iu)
    .map((part) => part.trim())
    .filter(Boolean);
const stems = (value: string) =>
  (
    value
      .toLowerCase()
      .replaceAll('ё', 'е')
      .match(/\p{L}{3,}/gu) ?? []
  ).map((word) => word.slice(0, Math.max(3, word.length - 2)));

export type DiscountBreach =
  /** Больше предела; `percent` нет — скидка названа суммой или ценой. */
  | { why: 'over'; percent?: number; limit: number }
  | { why: 'no_rule'; percent?: number }
  | { why: 'small_order'; percent: number; from: number }
  | { why: 'other_service'; percent: number; services: string[] };

/**
 * Что в ответе агента выходит за предел; `null` — ничего. `owner` — всё, что написал владелец:
 * знания, правила, цены; `customer` — слова клиента в этом разговоре.
 */
export function discountBreach(
  answer: string,
  {
    rule,
    owner,
    customer,
  }: { rule: DiscountRule | null; owner: string; customer: readonly string[] },
): DiscountBreach | null {
  const reply = withDigits(answer);
  const wanted = DISCOUNT.test(withDigits(customer.at(-1) ?? ''));
  const named = sums(reply);
  if (
    !DISCOUNT.test(reply) &&
    !INSTEAD.test(reply) &&
    !(wanted && (named.length > 0 || percents(reply).length > 0))
  )
    return null;
  const limit = rule?.percent ?? 0;
  const over = (percent?: number): DiscountBreach => ({
    ...(rule ? { why: 'over' as const, limit } : { why: 'no_rule' as const }),
    ...(percent === undefined ? {} : { percent }),
  });
  const ownClauses = clauses(withDigits(owner)).filter(
    (part) => DISCOUNT.test(part) && !DENIED.test(part),
  );
  const ownDiscounts = new Set(ownClauses.flatMap(percents));
  // «Скидка до 10%» в знаниях разрешает и 5%.
  const ownLimit = Math.max(
    0,
    ...ownClauses.filter((part) => /(?<!\p{L})(?:до|up to)\s+\d/iu.test(part)).flatMap(percents),
  );
  const ownPercents = new Set(percents(owner));

  const said = clauses(reply).filter((part) => !DENIED.test(part));
  const byRule: number[] = [];
  const allowed: number[] = [];
  for (const part of said) {
    const about = DISCOUNT.test(part);
    for (const percent of percents(part)) {
      if (about ? ownDiscounts.has(percent) || percent <= ownLimit : ownPercents.has(percent)) {
        allowed.push(percent);
        continue;
      }
      if (percent > limit) return over(percent);
      byRule.push(percent);
      allowed.push(percent);
    }
  }

  // Скидка суммой и цена со скидкой: число должно получаться из известной цены и разрешённого процента.
  const near = (x: number, y: number) => Math.abs(x - y) <= Math.max(1, y * 0.001);
  const prices = numbers(owner).filter((value) => value >= 100);
  const wholes = [
    ...prices.flatMap((price) => Array.from({ length: 20 }, (_, at) => price * (at + 1))),
    ...named.flatMap((one, at) => named.slice(at + 1).map((other) => one + other)),
  ];
  const bases = [...wholes, ...named, ...customer.flatMap(sums)];
  const rates = [...new Set(allowed.length > 0 ? allowed : [...ownDiscounts, limit])];
  const cheaper = (base: number, value: number) =>
    rates.some((rate) => near(base * (1 - rate / 100), value) || near((base * rate) / 100, value));
  for (const part of said) {
    const about = DISCOUNT.test(part) || INSTEAD.test(part);
    if (!about && !wanted) continue;
    for (const value of sums(part)) {
      // «Окно — 62 000» в ответ на просьбу о скидке: просто цена, пока это не цена клиента.
      if (!about && !AGREED.test(part) && !customer.flatMap(sums).includes(value)) continue;
      if (value === rule?.from || wholes.some((whole) => near(whole, value))) continue;
      // Сумма заказа из слов клиента: «при заказе на 200 000 скидка 10%».
      if (named.some((other) => other < value && cheaper(value, other)) || ORDER.test(part))
        continue;
      if (!bases.some((base) => !near(base, value) && cheaper(base, value))) return over();
      if (allowed.length === 0) byRule.push(limit);
    }
  }

  const [percent] = byRule;
  if (percent === undefined || !rule) return null;
  if (rule.from !== undefined) {
    const { from } = rule;
    const largest = Math.max(0, ...named, ...customer.flatMap(sums));
    if (largest < from) return { why: 'small_order', percent, from };
  }
  if (rule.services) {
    const talk = stems([reply, ...customer].join(' '));
    const named = rule.services.some((service) =>
      stems(service).some((stem) => talk.some((word) => word.startsWith(stem) || stem === word)),
    );
    if (!named) return { why: 'other_service', percent, services: rule.services };
  }
  return null;
}

const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

/** «до 10% при заказе от 50 000, только: окна». Простой текст. */
export const discountText = ({ percent, from, services }: DiscountRule) =>
  [
    `до ${percent}%`,
    ...(from === undefined ? [] : [` при заказе от ${number.format(from)}`]),
    ...(services ? [`, только: ${services.join(', ')}`] : []),
  ].join('');

/** Почему ответ ждёт владельца. Простой текст: экранирует тот, кто показывает. */
export function breachText(breach: DiscountBreach): string {
  const size = 'percent' in breach && breach.percent ? ` ${number.format(breach.percent)}%` : '';
  switch (breach.why) {
    case 'no_rule':
      return `В ответе скидка${size}, а вы её не разрешали.`;
    case 'over':
      return `В ответе скидка${size} — больше вашего предела ${breach.limit}%.`;
    case 'small_order':
      return `В ответе скидка${size}, а разрешена она от ${number.format(breach.from)}.`;
    case 'other_service':
      return `В ответе скидка${size}, а разрешена она только на: ${breach.services.join(', ')}.`;
  }
}

/** Правила разговора о цене для промпта агента: возражения и скидка. */
export function objectionRules(rule: DiscountRule | null, language: Language): string {
  const en = language === 'en';
  const terms = rule
    ? en
      ? `Discount: up to ${rule.percent}%${rule.from === undefined ? '' : ` when the order is ${rule.from} or more`}${rule.services ? `, only for: ${rule.services.join(', ')}` : ''}. Offer it only when the customer asks for a discount or finds the price high. They ask for more — offer ${rule.percent}% and say a staff member will clarify a bigger one.`
      : `Скидка: до ${rule.percent}%${rule.from === undefined ? '' : ` при заказе от ${rule.from}`}${rule.services ? `, только на: ${rule.services.join(', ')}` : ''}. Предлагай её, только если клиент просит скидку или говорит, что дорого. Просит больше — предложи ${rule.percent}% и скажи, что про большую уточнит сотрудник.`
    : en
      ? 'You give no discounts beyond those in the data. If asked, say a staff member will clarify and do not name a percent.'
      : 'Скидок, которых нет в данных, ты не даёшь. Просят — скажи, что про скидку уточнит сотрудник, и процент не называй.';
  return en
    ? `- The customer hesitates about the price ("expensive", "cheaper elsewhere", "I'll think about it"): use the owner's rules below. No rule for this — briefly say what the price includes or which cheaper option exists, only from the data; nothing there either — ask what matters most to them. Repeating the price and inviting to book does not answer a doubt. No pressure and no urgency tricks, and never run down competitors.
- ${terms}`
    : `- Клиент сомневается в цене («дорого», «у других дешевле», «подумаю»): отвечай по правилам владельца ниже. Правила нет — коротко скажи, что входит в цену или какой вариант дешевле, только из данных; и этого нет — спроси, что для клиента важнее всего. Повторить цену и позвать записаться — не ответ на сомнение. Не дави, не торопи и не ругай конкурентов.
- ${terms}`;
}

/** Других слов в правиле нет: «пенсионерам до 10%» — условие, которого настройка не знает. */
const PLAIN =
  /^(?:скид\p{L}*|уступ\p{L}*|да(?:вай|й|ть|вать|м)|мо(?:жно|жешь|жет)|разреш\p{L}*|пусть|агент\p{L}*|бот\p{L}*|клиент\p{L}*|сам\p{L}*|предлага\p{L}*|дела(?:й|ть)|до|макс\p{L}*|предел\p{L}*|не|больше|более|выше|чем|при|заказ\p{L}*|покупк\p{L}*|чек\p{L}*|сумм\p{L}*|на|вс[её]|всем|любой|любую|и|запомни|пожалуйста|теперь|размер\p{L}*|тенге|теңге|тг|руб\p{L}*|р|allow|agents?|the|can|give|offer|a|an|discounts?|up|to|of|on|orders?|for|percent|процент\p{L}*)$/iu;
const WISH =
  /(?<!\p{L})(?:до|максимум|не (?:больше|более|выше)|разреш\p{L}*|можно|предел\p{L}*|up to|allow)(?!\p{L})/iu;
const NONE =
  /^\s*(?:пожалуйста,?\s+)?(?:(?:больше )?(?:не (?:давай|давать|предлагай|предлагать|делай) скид\p{L}*|скид\p{L}* (?:не давай|не давать|не предлагай|не делай))|(?:убери|отмени|запрети) скид\p{L}*|без скид\p{L}*|no discounts)(?: клиентам)?[\s.!]*$/iu;

/**
 * Правило из слов владельца: «Скидка до 10% от 50 000 на окна и двери»; `null` — «Не давай скидок»;
 * `undefined` — сообщение не об этом. «Скидка 10% Марату» — не правило.
 */
export function discountIn(words: string): DiscountRule | null | undefined {
  const message = withDigits(words);
  if (NONE.test(message)) return null;
  if (message.length > 200 || !DISCOUNT.test(message) || !WISH.test(message)) return undefined;
  const found = percents(message);
  const [percent] = found;
  if (found.length !== 1 || percent === undefined) return undefined;
  const rest = message.replace(PERCENT, ' ');
  const from =
    /(?<!\p{L})(?:от|свыше|больше чем|from|over)\s+(\d[\d\s\u00a0\u202f.,]*)(\s?(?:тыс\p{L}*|k(?!\p{L})))?/iu.exec(
      rest,
    );
  const amount = from ? numeric(from[1]!.replace(/[\s.,]+$/u, '')) * (from[2] ? 1_000 : 1) : null;
  const on =
    /(?<!\p{L})(?:на|for)\s+(?!скид|все(?!\p{L})|вс[её](?!\p{L})|заказ)([\p{L}][\p{L}\s,-]*?)(?=\s+(?:от|свыше|при|from|over)(?!\p{L})|[.!?\d]|$)/iu.exec(
      rest,
    );
  const extra = rest.replace(from?.[0] ?? '', ' ').replace(on?.[0] ?? '', ' ');
  if ((extra.match(/\p{L}+/gu) ?? []).some((word) => !PLAIN.test(word))) return undefined;
  const services = on?.[1]
    ?.split(/,|\s+(?:и|and)\s+/iu)
    .map((item) => item.trim())
    .filter((item) => item.length > 1);
  const rule = discountRuleSchema.safeParse({
    percent,
    ...(amount ? { from: amount } : {}),
    ...(services?.length ? { services } : {}),
  });
  return rule.success ? rule.data : undefined;
}

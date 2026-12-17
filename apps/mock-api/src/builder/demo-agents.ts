/**
 * Демо-агенты на лендинге (очередь E, docs/DEMO_AGENTS.md): по одному на нишу, из тех же заготовок
 * (builder/starters.ts), с вымышленным бизнесом вместо меток `[ЗАПОЛНИТЕ: …]`. Записей в базе нет:
 * настройки собираются здесь, в коде, и отвечают по обычному промпту агента для клиентов
 * (`buildBotInstructions`, строго по теме) плюс правила демо — не собирать контакты и не говорить,
 * что запись или заказ созданы.
 *
 * Названия, адреса и цены выдуманы. Адрес везде «ул. Примерная» / «Sample St», телефонов и ссылок
 * нет — чтобы демо нельзя было принять за настоящий бизнес.
 */

import type { Language } from '../types.js';
import { buildBotInstructions } from './bot-prompt.js';
import {
  PLACEHOLDER,
  STARTER_IDS,
  starterCatalog,
  starterDraft,
  type StarterId,
} from './starters.js';
import type { AssistantConfig, BotSettings } from './types.js';

export const DEMO_IDS = STARTER_IDS;
export type DemoId = StarterId;

export function isDemoId(value: unknown): value is DemoId {
  return typeof value === 'string' && (DEMO_IDS as readonly string[]).includes(value);
}

interface DemoBusiness {
  name: string;
  /** Значения меток знаний заготовки — по порядку их появления. */
  fills: string[];
}

const DEMO: Record<DemoId, Record<Language, DemoBusiness>> = {
  beauty: {
    ru: {
      name: 'Салон «Лаванда» (демо)',
      fills: [
        '«Лаванда», вымышленный салон для демонстрации; вход со двора, вывеска с цветком',
        'ул. Примерная, 1, рядом с остановкой «Парк»',
        'ежедневно с 10:00 до 20:00',
        '9 000',
        '5 000',
        'от 18 000 ₸',
        '7 000',
        'Алия — стрижки и окрашивание, Дана — маникюр',
        'наличные, карта, Kaspi',
        'предупредите за 3 часа',
      ],
    },
    en: {
      name: 'Lavender Salon (demo)',
      fills: [
        'Lavender, a fictional salon for this demo; entrance from the courtyard, sign with a flower',
        '1 Sample St, next to the Park bus stop',
        'daily 10:00–20:00',
        '9,000 KZT',
        '5,000 KZT',
        'from 18,000 KZT',
        '7,000 KZT',
        'Aliya — haircuts and colouring, Dana — manicure',
        'cash, card',
        'let us know 3 hours ahead',
      ],
    },
  },
  clinic: {
    ru: {
      name: 'Клиника «Здоровье+» (демо)',
      fills: [
        '«Здоровье+», вымышленная семейная клиника для демонстрации: терапевт и педиатр',
        'ул. Примерная, 2, 3 этаж',
        'пн–пт 09:00–18:00, сб 09:00–14:00',
        'Терапевт, доктор Ахметова',
        '8 000',
        '5 000',
        'кровь сдают натощак с 08:00 до 11:00',
        'удостоверение личности; направление не нужно',
        'наличные, карта',
      ],
    },
    en: {
      name: 'Health+ Clinic (demo)',
      fills: [
        'Health+, a fictional family clinic for this demo: GP and paediatrician',
        '2 Sample St, 3rd floor',
        'Mon–Fri 09:00–18:00, Sat 09:00–14:00',
        'GP, Dr Akhmetova',
        '8,000 KZT',
        '5,000 KZT',
        'blood tests on an empty stomach, 08:00–11:00',
        'ID; no referral needed',
        'cash, card',
      ],
    },
  },
  fitness: {
    ru: {
      name: 'Студия «Пульс» (демо)',
      fills: [
        '«Пульс», вымышленная студия для демонстрации: йога, силовые, растяжка',
        'ул. Примерная, 3, парковка во дворе',
        'ежедневно 07:00–22:00',
        'бесплатно',
        '25 000',
        '12 занятий',
        '10 000',
        'йога — пн, ср, пт в 19:00; силовые — вт, чт в 20:00; растяжка — сб в 11:00',
        'удобная форма, полотенце, сменная обувь',
        'одна заморозка до 14 дней за абонемент',
      ],
    },
    en: {
      name: 'Pulse Studio (demo)',
      fills: [
        'Pulse, a fictional studio for this demo: yoga, strength, stretching',
        '3 Sample St, parking in the courtyard',
        'daily 07:00–22:00',
        'free',
        '25,000 KZT',
        '12 classes',
        '10,000 KZT',
        'yoga — Mon, Wed, Fri at 19:00; strength — Tue, Thu at 20:00; stretching — Sat at 11:00',
        'comfortable sportswear, towel, indoor shoes',
        'one freeze of up to 14 days per pass',
      ],
    },
  },
  repair: {
    ru: {
      name: 'Сервис «Мастер на час» (демо)',
      fills: [
        'вымышленный сервис для демонстрации: ремонт телефонов и бытовой техники',
        'ул. Примерная, 4; выезд по городу',
        'пн–сб 09:00–19:00',
        'бесплатно при ремонте',
        '3 000',
        'Замена экрана телефона',
        '15 000',
        'большинство ремонтов — 1–3 дня',
        '3 месяца на работу и детали',
        'наличные, карта, Kaspi',
      ],
    },
    en: {
      name: 'FixIt Service (demo)',
      fills: [
        'a fictional service for this demo: phone and home appliance repair',
        '4 Sample St; call-outs across the city',
        'Mon–Sat 09:00–19:00',
        'free with the repair',
        '3,000 KZT',
        'Phone screen replacement',
        '15,000 KZT',
        'most repairs take 1–3 days',
        '3 months on work and parts',
        'cash, card',
      ],
    },
  },
  education: {
    ru: {
      name: 'Центр «Знайка» (демо)',
      fills: [
        '«Знайка», вымышленный учебный центр для демонстрации: английский для детей и взрослых',
        'ул. Примерная, 5; онлайн — в Zoom',
        'пн–сб 10:00–20:00',
        'Английский, 7–12 лет',
        '30 000',
        '2 занятия в неделю',
        'бесплатно',
        'группы до 8 человек, есть индивидуальные занятия',
        'пропущенное по болезни занятие можно отработать в другой группе',
      ],
    },
    en: {
      name: 'BrightMind Centre (demo)',
      fills: [
        'BrightMind, a fictional learning centre for this demo: English for children and adults',
        '5 Sample St; online lessons in Zoom',
        'Mon–Sat 10:00–20:00',
        'English, ages 7–12',
        '30,000 KZT',
        '2 lessons per week',
        'free',
        'groups of up to 8, one-to-one lessons available',
        'a lesson missed through illness can be made up with another group',
      ],
    },
  },
  shop: {
    ru: {
      name: 'Магазин «Цветочная лавка» (демо)',
      fills: [
        '«Цветочная лавка», вымышленный магазин для демонстрации: букеты и комнатные растения',
        'ул. Примерная, 6, с 09:00 до 21:00',
        'ежедневно 09:00–21:00',
        'Букет из 15 роз',
        '18 000',
        'Монстера в горшке',
        '9 000',
        'по городу — 1 500 ₸, в день заказа при заказе до 16:00; от 20 000 ₸ бесплатно',
        'наличные курьеру, карта, Kaspi',
        'растение можно вернуть в течение 7 дней, если оно не повреждено',
      ],
    },
    en: {
      name: 'Flower Corner (demo)',
      fills: [
        'Flower Corner, a fictional shop for this demo: bouquets and houseplants',
        '6 Sample St, 09:00–21:00',
        'daily 09:00–21:00',
        'Bouquet of 15 roses',
        '18,000 KZT',
        'Monstera in a pot',
        '9,000 KZT',
        'across the city — 1,500 KZT, same day if ordered by 16:00; free from 20,000 KZT',
        'cash on delivery, card',
        'a plant can be returned within 7 days if undamaged',
      ],
    },
  },
};

/** Метки по порядку заменяются вымышленными значениями; лишних и недостающих быть не должно. */
function fillPlaceholders(text: string, fills: readonly string[]): string {
  let index = 0;
  const filled = text.replace(PLACEHOLDER, () => {
    const value = fills[index];
    index += 1;
    if (value === undefined) throw new Error('demo: меток больше, чем значений');
    return value;
  });
  if (index !== fills.length) throw new Error('demo: значений больше, чем меток');
  return filled;
}

export interface DemoAgent {
  id: DemoId;
  /** Ниша из каталога заготовок: «Салон красоты или барбершоп». */
  label: string;
  name: string;
  greeting: string;
  quickReplies: string[];
  config: AssistantConfig;
}

export function demoAgent(id: DemoId, language: Language): DemoAgent {
  const business = DEMO[id][language];
  const draft = starterDraft(id, language, { name: business.name });
  const label = starterCatalog(language).find((item) => item.id === id)!.label;
  return {
    id,
    label,
    name: business.name,
    greeting: draft.greeting,
    quickReplies: draft.quickReplies,
    config: {
      ...draft.config,
      knowledge: fillPlaceholders(draft.config.knowledge, business.fills),
    },
  };
}

/** Каталог для лендинга: без настроек, только то, что видит посетитель. */
export function demoCatalog(language: Language) {
  return DEMO_IDS.map((id) => {
    const agent = demoAgent(id, language);
    return {
      id,
      label: agent.label,
      name: agent.name,
      greeting: agent.greeting,
      quickReplies: agent.quickReplies,
    };
  });
}

const DEMO_RULES: Record<Language, string> = {
  ru: `Это демонстрация на сайте Ketner AI, бизнес вымышленный. Правила демо сильнее правил выше:
- Не проси и не принимай телефон, почту, имя или другие контакты. Если посетитель хочет записаться, заказать или оставить контакт — скажи, что это демо и данные здесь не сохраняются, и коротко опиши, как это работает у настоящего бизнеса: агент записал бы клиента или передал заявку владельцу.
- Никогда не говори, что запись, заказ или заявка созданы. Не предлагай записать или оформить заказ и не спрашивай удобное время — в демо этого нет; можно рассказать, как проходит запись.
- Если посетитель прислал контакт — не повторяй его в ответе.`,
  en: `This is a demo on the Ketner AI website; the business is fictional. Demo rules override the rules above:
- Do not ask for or accept a phone number, email, name or any other contact. If the visitor wants to book, order or leave a contact, say this is a demo and nothing is saved here, and briefly describe how it works for a real business: the agent would book the customer or pass the request to the owner.
- Never say that a booking, order or request has been created. Do not offer to book or place an order and do not ask for a convenient time — the demo cannot do that; you may explain how booking works.
- If the visitor sent a contact, do not repeat it in your reply.`,
};

/** Промпт демо: обычный промпт агента для клиентов (строго по теме) и правила демо. */
export function demoInstructions(agent: DemoAgent): string {
  const bot: BotSettings = {
    slug: `demo-${agent.id}`,
    greeting: agent.greeting,
    quickReplies: agent.quickReplies,
    dailyCapCredits: 0,
    corrections: [],
  };
  return [
    buildBotInstructions(agent.config, bot, undefined, { strictTopic: true }),
    DEMO_RULES[agent.config.language],
  ].join('\n');
}

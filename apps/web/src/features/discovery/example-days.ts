import type { Language } from '@/features/preferences/preferences-store';
import type { Industry } from './industries';

/**
 * «Пример дня» на первом экране: что ИИ-агент сделал бы за обычный день у такого бизнеса. Бизнесы и
 * имена вымышлены, раздел подписан как пример. Здесь только то, что агент умеет у всех: отвечает по
 * знаниям владельца, записывает и переносит запись, принимает заявку, заносит её в Google Таблицу,
 * а сложное передаёт владельцу.
 */

/** Чем кончилась строка: сделал сам или решает владелец (синей ручкой). */
export type DayMark = 'answered' | 'booked' | 'moved' | 'lead' | 'saved' | 'you';

export interface DayLine {
  time: string;
  text: Record<Language, string>;
  mark: DayMark;
}

export interface ExampleDay {
  business: Record<Language, string>;
  lines: readonly DayLine[];
  /** Итог словами — считается по строкам примера вручную. */
  total: Record<Language, string>;
}

const line = (time: string, mark: DayMark, ru: string, en: string): DayLine => ({
  time,
  mark,
  text: { ru, en },
});

/** Отрасли с главной и ниши заготовок (`/for/…`), которых среди них нет. */
export type DayId = Industry['id'] | 'clinic' | 'fitness' | 'repair';

export const EXAMPLE_DAYS: Record<DayId, ExampleDay> = {
  services: {
    business: { ru: 'барбершоп', en: 'a barbershop' },
    lines: [
      line(
        '09:04',
        'answered',
        'Айгерим: сколько стоит детская стрижка?',
        'Aigerim: how much is a kids’ cut?',
      ),
      line('09:06', 'booked', 'Айгерим, суббота, 12:00', 'Aigerim, Saturday, 12:00'),
      line(
        '10:31',
        'lead',
        'Марат: стрижки на выезде, 12 человек',
        'Marat: on-site cuts for 12 people',
      ),
      line(
        '10:31',
        'saved',
        'Заявка Марата в Google Таблице',
        'Marat’s request is in Google Sheets',
      ),
      line('13:48', 'moved', 'Данияр, с 15:00 на 17:30', 'Daniyar, from 15:00 to 17:30'),
      line('16:20', 'you', 'Марат просит скидку', 'Marat asks for a discount'),
      line(
        '19:15',
        'booked',
        'Ерлан, пятница, 18:00, стрижка и борода',
        'Yerlan, Friday, 18:00, cut and beard',
      ),
      line(
        '22:40',
        'answered',
        'Тимур: работаете ли в воскресенье?',
        'Timur: are you open on Sunday?',
      ),
    ],
    total: {
      ru: '2 записи, 1 перенос, 1 заявка, 1 решение за вами',
      en: '2 bookings, 1 reschedule, 1 request, 1 decision for you',
    },
  },
  ecommerce: {
    business: { ru: 'магазин одежды', en: 'a clothing store' },
    lines: [
      line(
        '08:52',
        'answered',
        'Алия: есть ли пальто в размере M?',
        'Aliya: is the coat available in M?',
      ),
      line(
        '08:55',
        'lead',
        'Алия, пальто, M, доставка в Астану',
        'Aliya, coat, M, delivery to Astana',
      ),
      line('08:55', 'saved', 'Заказ Алии в Google Таблице', 'Aliya’s order is in Google Sheets'),
      line(
        '11:20',
        'answered',
        'Сауле: сколько идёт доставка?',
        'Saule: how long does delivery take?',
      ),
      line('14:07', 'you', 'Руслан хочет вернуть куртку', 'Ruslan wants to return a jacket'),
      line('17:33', 'lead', 'Игорь, два свитера, самовывоз', 'Igor, two sweaters, pickup'),
      line('17:33', 'saved', 'Заказ Игоря в Google Таблице', 'Igor’s order is in Google Sheets'),
      line('23:12', 'answered', 'Дина: как подобрать размер?', 'Dina: how do I choose a size?'),
    ],
    total: {
      ru: '2 заказа, 3 ответа, 1 решение за вами',
      en: '2 orders, 3 answers, 1 decision for you',
    },
  },
  education: {
    business: { ru: 'языковая школа', en: 'a language school' },
    lines: [
      line(
        '09:40',
        'answered',
        'Мама Арсена: с какого возраста берёте?',
        'Arsen’s mom: from what age?',
      ),
      line(
        '09:44',
        'booked',
        'Арсен, пробный урок, среда, 16:00',
        'Arsen, trial lesson, Wednesday, 16:00',
      ),
      line(
        '12:15',
        'answered',
        'Камила: что входит в курс B1?',
        'Kamila: what does the B1 course include?',
      ),
      line('12:18', 'lead', 'Камила, курс B1, вечерняя группа', 'Kamila, B1 course, evening group'),
      line(
        '12:18',
        'saved',
        'Заявка Камилы в Google Таблице',
        'Kamila’s request is in Google Sheets',
      ),
      line('15:02', 'moved', 'Тимур, с четверга на пятницу', 'Timur, from Thursday to Friday'),
      line('18:30', 'you', 'Просят рассрочку на полгода', 'Asked for a six-month instalment plan'),
      line(
        '21:55',
        'answered',
        'Лаура: есть ли занятия онлайн?',
        'Laura: are there online classes?',
      ),
    ],
    total: {
      ru: '1 пробный урок, 1 заявка, 1 решение за вами',
      en: '1 trial lesson, 1 request, 1 decision for you',
    },
  },
  auto: {
    business: { ru: 'автосервис', en: 'a car service' },
    lines: [
      line(
        '08:10',
        'answered',
        'Бауыржан: сколько стоит замена масла?',
        'Bauyrzhan: how much is an oil change?',
      ),
      line(
        '08:13',
        'booked',
        'Бауыржан, Camry, вторник, 10:00',
        'Bauyrzhan, Camry, Tuesday, 10:00',
      ),
      line('11:26', 'lead', 'Олег, стук в подвеске, Octavia', 'Oleg, suspension knock, Octavia'),
      line('11:26', 'saved', 'Заявка Олега в Google Таблице', 'Oleg’s request is in Google Sheets'),
      line(
        '13:05',
        'you',
        'Олег спрашивает точную цену ремонта',
        'Oleg asks for an exact repair price',
      ),
      line('16:48', 'moved', 'Бауыржан, с 10:00 на 14:00', 'Bauyrzhan, from 10:00 to 14:00'),
      line(
        '20:31',
        'answered',
        'Жанна: делаете ли сход-развал?',
        'Zhanna: do you do wheel alignment?',
      ),
      line('20:35', 'booked', 'Жанна, Tucson, суббота, 11:00', 'Zhanna, Tucson, Saturday, 11:00'),
    ],
    total: {
      ru: '2 записи, 1 перенос, 1 заявка, 1 решение за вами',
      en: '2 bookings, 1 reschedule, 1 request, 1 decision for you',
    },
  },
  agro: {
    business: { ru: 'тепличное хозяйство', en: 'a greenhouse farm' },
    lines: [
      line(
        '07:20',
        'answered',
        'Кафе «Дастархан»: почём томаты сегодня?',
        'A café: what’s the tomato price today?',
      ),
      line('07:24', 'lead', 'Кафе «Дастархан», томаты, 40 кг', 'The café, tomatoes, 40 kg'),
      line('07:24', 'saved', 'Заказ кафе в Google Таблице', 'The café’s order is in Google Sheets'),
      line(
        '10:02',
        'answered',
        'Нурлан: какой минимальный заказ?',
        'Nurlan: what is the minimum order?',
      ),
      line(
        '12:45',
        'you',
        'Сеть магазинов просит отсрочку',
        'A store chain asks for deferred payment',
      ),
      line(
        '15:10',
        'lead',
        'Нурлан, огурцы, 100 кг, четверг',
        'Nurlan, cucumbers, 100 kg, Thursday',
      ),
      line(
        '15:10',
        'saved',
        'Заказ Нурлана в Google Таблице',
        'Nurlan’s order is in Google Sheets',
      ),
      line(
        '19:38',
        'answered',
        'Салтанат: возите ли в Талгар?',
        'Saltanat: do you deliver to Talgar?',
      ),
    ],
    total: {
      ru: '2 заказа, 3 ответа, 1 решение за вами',
      en: '2 orders, 3 answers, 1 decision for you',
    },
  },
  manufacturing: {
    business: { ru: 'мебельный цех', en: 'a furniture workshop' },
    lines: [
      line(
        '09:15',
        'answered',
        'Асем: из чего делаете фасады?',
        'Asem: what are the fronts made of?',
      ),
      line(
        '09:21',
        'lead',
        'Асем, кухня, 3,2 метра, новостройка',
        'Asem, kitchen, 3.2 metres, new flat',
      ),
      line('09:21', 'saved', 'Заявка Асем в Google Таблице', 'Asem’s request is in Google Sheets'),
      line(
        '11:50',
        'booked',
        'Замер у Асем, четверг, 18:00',
        'Measuring at Asem’s, Thursday, 18:00',
      ),
      line(
        '14:32',
        'you',
        'Вадим просит чертёж до договора',
        'Vadim wants a drawing before the contract',
      ),
      line(
        '16:05',
        'answered',
        'Гульнара: сколько ждать шкаф?',
        'Gulnara: how long for a wardrobe?',
      ),
      line(
        '16:09',
        'lead',
        'Гульнара, шкаф-купе, 2,4 метра',
        'Gulnara, sliding wardrobe, 2.4 metres',
      ),
      line('21:17', 'answered', 'Вадим: есть ли рассрочка?', 'Vadim: do you offer instalments?'),
    ],
    total: {
      ru: '2 заявки, 1 замер, 1 решение за вами',
      en: '2 requests, 1 measuring visit, 1 decision for you',
    },
  },
  clinic: {
    business: { ru: 'стоматология', en: 'a dental clinic' },
    lines: [
      line(
        '08:35',
        'answered',
        'Гульмира: сколько стоит консультация?',
        'Gulmira: how much is a consultation?',
      ),
      line(
        '08:39',
        'booked',
        'Гульмира, терапевт, среда, 11:30',
        'Gulmira, dentist, Wednesday, 11:30',
      ),
      line(
        '11:02',
        'answered',
        'Антон: принимаете ли в субботу?',
        'Anton: are you open on Saturday?',
      ),
      line('12:47', 'moved', 'Сергей, с 14:00 на 16:30', 'Sergey, from 14:00 to 16:30'),
      line(
        '15:20',
        'you',
        'Айша спрашивает, можно ли обезболивающее',
        'Aisha asks whether she can take a painkiller',
      ),
      line(
        '17:58',
        'lead',
        'Мадина, брекеты, просит перезвонить',
        'Madina, braces, asks for a call back',
      ),
      line(
        '17:58',
        'saved',
        'Заявка Мадины в Google Таблице',
        'Madina’s request is in Google Sheets',
      ),
      line(
        '21:10',
        'booked',
        'Антон, гигиенист, суббота, 10:00',
        'Anton, hygienist, Saturday, 10:00',
      ),
    ],
    total: {
      ru: '2 записи, 1 перенос, 1 заявка, 1 вопрос врачу',
      en: '2 bookings, 1 reschedule, 1 request, 1 question for the doctor',
    },
  },
  fitness: {
    business: { ru: 'фитнес-студия', en: 'a fitness studio' },
    lines: [
      line(
        '07:12',
        'answered',
        'Дана: сколько стоит абонемент?',
        'Dana: how much is a membership?',
      ),
      line(
        '07:15',
        'booked',
        'Дана, пробное занятие, вторник, 19:00',
        'Dana, trial class, Tuesday, 19:00',
      ),
      line(
        '10:40',
        'answered',
        'Руслан: есть ли душ и шкафчики?',
        'Ruslan: are there showers and lockers?',
      ),
      line(
        '13:25',
        'moved',
        'Камила, с утренней на вечернюю группу',
        'Kamila, from the morning to the evening group',
      ),
      line(
        '16:08',
        'you',
        'Олжас просит заморозить абонемент',
        'Olzhas asks to freeze his membership',
      ),
      line('18:30', 'lead', 'Руслан, абонемент на 3 месяца', 'Ruslan, three-month membership'),
      line(
        '18:30',
        'saved',
        'Заявка Руслана в Google Таблице',
        'Ruslan’s request is in Google Sheets',
      ),
      line(
        '22:05',
        'answered',
        'Инна: можно ли прийти без записи?',
        'Inna: can I come without booking?',
      ),
    ],
    total: {
      ru: '1 пробное, 1 заявка, 1 решение за вами',
      en: '1 trial, 1 request, 1 decision for you',
    },
  },
  repair: {
    business: { ru: 'ремонт техники', en: 'appliance repair' },
    lines: [
      line('08:48', 'answered', 'Сауле: чините ли посудомойки?', 'Saule: do you fix dishwashers?'),
      line(
        '08:53',
        'booked',
        'Мастер к Сауле, сегодня, 17:00',
        'Technician to Saule, today, 17:00',
      ),
      line(
        '11:15',
        'lead',
        'Виктор, стиральная машина не сливает',
        'Viktor, washing machine does not drain',
      ),
      line(
        '11:15',
        'saved',
        'Заявка Виктора в Google Таблице',
        'Viktor’s request is in Google Sheets',
      ),
      line(
        '13:30',
        'you',
        'Виктор просит точную цену до осмотра',
        'Viktor wants an exact price before the visit',
      ),
      line('15:44', 'moved', 'Сауле, с 17:00 на 18:30', 'Saule, from 17:00 to 18:30'),
      line('19:20', 'answered', 'Ержан: сколько стоит выезд?', 'Yerzhan: how much is a call-out?'),
      line(
        '19:26',
        'booked',
        'Мастер к Ержану, завтра, 12:00',
        'Technician to Yerzhan, tomorrow, 12:00',
      ),
    ],
    total: {
      ru: '2 выезда, 1 перенос, 1 заявка, 1 решение за вами',
      en: '2 visits, 1 reschedule, 1 request, 1 decision for you',
    },
  },
};

/** Пример дня для страницы ниши (`/for/<id>`). */
export function dayForNiche(niche: string): DayId {
  if (niche === 'beauty') return 'services';
  if (niche === 'shop') return 'ecommerce';
  return niche in EXAMPLE_DAYS ? (niche as DayId) : DEFAULT_DAY;
}

/** До выбора отрасли показываем сферу услуг: её узнаёт любой. */
export const DEFAULT_DAY: DayId = 'services';

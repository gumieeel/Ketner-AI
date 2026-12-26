/**
 * Готовые сценарии (docs/CORE_V3.md, раздел 3.4): тот же формат, что у собранных по описанию. С них
 * начинает владелец, у которого нет своих слов, и они же — запасной путь, если сборка не удалась.
 */

import type { Language } from '../types.js';
import type { ScenarioSpec } from './format.js';

export const STARTER_IDS = [
  'site_leads',
  'new_booking',
  'mail_leads',
  'day_summary',
  'visit_reminder',
] as const;
export type StarterId = (typeof STARTER_IDS)[number];

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

export function starterScenario(id: StarterId, language: Language = 'ru'): ScenarioSpec {
  const t = (ru: string, en: string) => (language === 'en' ? en : ru);
  const spec = (
    name: string,
    event: ScenarioSpec['event'],
    steps: ScenarioSpec['steps'],
  ): ScenarioSpec => ({ schemaVersion: 1, name, event, steps });

  switch (id) {
    case 'site_leads':
      return spec(t('Заявки с сайта', 'Site requests'), { type: 'form.submitted' }, [
        {
          key: 'hello',
          do: 'message.send',
          write: t(
            'Поблагодари за заявку и ответь на вопрос по знаниям о бизнесе',
            'Thank them for the request and answer the question from the business knowledge',
          ),
          approval: 'owner',
        },
        {
          key: 'ask',
          do: 'ask',
          fields: [
            { key: 'need', label: t('Что нужно', 'What they need'), type: 'text' },
            { key: 'budget', label: t('Бюджет', 'Budget'), type: 'money' },
          ],
          giveUpAfterHours: 24,
        },
        {
          key: 'row',
          do: 'sheet.append_row',
          values: [
            { column: t('Имя', 'Name'), value: '{event.name}' },
            { column: t('Контакт', 'Contact'), value: '{event.contact}' },
            { column: t('Вопрос', 'Question'), value: '{event.question}' },
            { column: t('Что нужно', 'What they need'), value: '{ask.need}' },
            { column: t('Бюджет', 'Budget'), value: '{ask.budget}' },
          ],
          approval: 'auto',
        },
        {
          key: 'tell',
          do: 'owner.notify',
          include: ['event.name', 'event.contact', 'ask.need', 'ask.budget'],
        },
      ]);
    case 'new_booking':
      // Отвечает на вопросы и записывает сам агент; сценарий — то, что происходит после записи.
      return spec(
        t('Новая запись — в таблицу', 'New booking to a spreadsheet'),
        { type: 'booking.created' },
        [
          {
            key: 'row',
            do: 'sheet.append_row',
            values: [
              { column: t('Имя', 'Name'), value: '{event.name}' },
              { column: t('Контакт', 'Contact'), value: '{event.contact}' },
              { column: t('Услуга', 'Service'), value: '{event.service}' },
              { column: t('Время', 'Time'), value: '{event.starts_at}' },
            ],
            approval: 'auto',
          },
        ],
      );
    case 'mail_leads':
      return spec(t('Заявки из почты', 'Requests from email'), { type: 'letter.received' }, [
        {
          key: 'row',
          do: 'sheet.append_row',
          values: [
            { column: t('Имя', 'Name'), value: '{event.name}' },
            { column: t('Почта', 'Email'), value: '{event.contact}' },
            { column: t('Суть', 'Summary'), value: '{event.summary}' },
          ],
          approval: 'auto',
        },
        { key: 'tell', do: 'owner.notify', include: ['event.name', 'event.summary'] },
      ]);
    case 'day_summary':
      return spec(
        t('Итог дня', 'Day summary'),
        { type: 'time.scheduled', at: '19:00', days: EVERY_DAY },
        [
          {
            key: 'tell',
            do: 'owner.notify',
            include: ['event.conversations', 'event.leads', 'event.bookings', 'event.waiting'],
          },
        ],
      );
    case 'visit_reminder':
      return spec(
        // Клиенту о визите напоминает сама запись (builder/worker/reminders.ts); это — владельцу.
        t('Скоро визит — напомнить мне', 'Remind me about a visit'),
        { type: 'booking.upcoming', hoursBefore: 2 },
        [
          {
            key: 'tell',
            do: 'owner.notify',
            include: ['event.starts_at', 'event.service', 'event.name', 'event.contact'],
          },
        ],
      );
  }
}

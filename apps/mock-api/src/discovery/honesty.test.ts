/**
 * Честность анализа (пункт 7): у каждой рекомендации — что нужно от владельца для запуска; простая
 * автоматизация без ИИ, если её хватает, названа прямо.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { LAUNCH_NEEDS_MAX, launchNeeds, simplerOption } from './honesty.js';
import { discoverySystemPrompt, planSystemPrompt } from './prompts.js';
import { opportunityOutputSchema } from './schemas.js';

test('что нужно от вас: список модели без повторов; пустой — по рецепту или возможностям; не пустой никогда', () => {
  assert.deepEqual(
    launchNeeds(
      {
        dataNeeded: ['Прайс-лист', ' прайс-лист. ', 'Часы работы'],
        recipe: 'customer_bot',
        requires: ['customer_bot_page'],
      },
      'ru',
    ),
    ['Прайс-лист', 'Часы работы'],
  );
  // Модель не написала — для бота клиентам: частые вопросы, цены, часы работы.
  assert.deepEqual(
    launchNeeds({ dataNeeded: [], recipe: 'customer_bot', requires: ['customer_bot_page'] }, 'ru'),
    [
      'Частые вопросы клиентов и ответы на них',
      'Цены или прайс-лист',
      'Адрес, часы работы и условия',
    ],
  );
  assert.deepEqual(
    launchNeeds({ dataNeeded: [], recipe: null, requires: ['calendar_booking', 'crm'] }, 'en'),
    [
      'List of services with duration and price',
      'Opening hours and days off',
      'Access to your CRM',
    ],
  );
  // «other» — её описание.
  assert.deepEqual(
    launchNeeds(
      { dataNeeded: [], recipe: null, requires: ['other'], otherRequirement: 'Доступ к 1С' },
      'ru',
    ),
    ['Доступ к 1С'],
  );
  // Совсем ничего — общий пункт, но не пусто.
  assert.deepEqual(launchNeeds({ dataNeeded: ['  '], recipe: null, requires: [] }, 'ru'), [
    'Примеры того, как вы делаете это сейчас: тексты, файлы, таблицы',
  ]);
  // Рецепт точнее возможностей: у бота клиентам нет общего «примеры удачных текстов».
  assert.ok(
    !launchNeeds(
      {
        dataNeeded: [],
        recipe: 'customer_bot',
        requires: ['customer_bot_page', 'text_generation'],
      },
      'ru',
    ).includes('Примеры удачных текстов'),
  );
  assert.deepEqual(
    launchNeeds({ dataNeeded: [], recipe: null, requires: ['text_generation'] }, 'ru'),
    ['Примеры удачных текстов'],
  );
  // Не больше LAUNCH_NEEDS_MAX.
  const many = launchNeeds(
    {
      dataNeeded: [],
      recipe: null,
      requires: ['customer_bot_page', 'calendar_booking', 'crm', 'email'],
    },
    'ru',
  );
  assert.equal(many.length, LAUNCH_NEEDS_MAX);
});

test('простая автоматизация: отписки вместо ответа — null; схема принимает поле и терпит мусор', () => {
  assert.equal(simplerOption(null), null);
  assert.equal(simplerOption('  '), null);
  for (const empty of ['нет', 'Нет.', '—', 'none', 'N/A', 'не требуется']) {
    assert.equal(simplerOption(empty), null, empty);
  }
  assert.equal(
    simplerOption(' Хватит формы заявки на сайте с уведомлением на почту. '),
    'Хватит формы заявки на сайте с уведомлением на почту.',
  );
  // Частичная замена — null (реальные ответы модели из прогона 14.12.2026).
  for (const partial of [
    'Пока можно настроить в WhatsApp Business автоответ с часами работы и ссылкой на страницу агента.',
    'Цены в меню и номер телефона можно просто добавить на сайт, это снимет часть звонков без ИИ.',
    'Минимум можно сделать без ИИ: автоответ на сайте, но он не соберёт данные для квалификации.',
    'Минимальный вариант без ИИ: автоответ после отправки формы.',
    'Частично поможет кнопка со ссылкой на WhatsApp.',
    'An auto-reply works for now.',
    'A form helps, but it will not qualify the lead.',
    // Ручная работа (прогон 15.12.2026).
    'Мастер может ставить напоминания в телефоне и писать клиентам накануне вручную, но так это остаётся ручной работой.',
    'Напоминание о брони можно отправлять звонком накануне по списку из таблицы.',
    'The manager can manually send reminders the day before.',
  ]) {
    assert.equal(simplerOption(partial), null, partial);
  }
  // Тот же результат без ИИ — остаётся; слова-соседи («показ», «участник», «часто») не мешают.
  for (const whole of [
    'Для учёта заявок хватит общей Google Таблицы и уведомления администратору без ИИ.',
    'Напоминание о показе за день — по расписанию в календаре, участникам приходит уведомление.',
    'Клиенты часто спрашивают часы работы: хватит автоответа с ними.',
    'Форма заявки пишет строки в таблицу без ручного переноса.',
    'A shared spreadsheet with a status column is enough; no AI needed.',
  ]) {
    assert.equal(simplerOption(whole), whole, whole);
  }
  const base = {
    title: 'Часы работы',
    problem: 'Спрашивают часы работы',
    solution: 'Автоответ',
    impact: { taskId: null, automationShare: 'low', benefit: 'Меньше вопросов' },
  };
  assert.equal(opportunityOutputSchema.parse(base).simplerOption, null);
  assert.equal(opportunityOutputSchema.parse({ ...base, simplerOption: 42 }).simplerOption, null);
  assert.equal(
    opportunityOutputSchema.parse({ ...base, simplerOption: 'Автоответ с часами работы' })
      .simplerOption,
    'Автоответ с часами работы',
  );
});

test('промпты: правила «что нужно от вас» и «хватит простой автоматизации» — в обоих языках и в пилоте', () => {
  for (const language of ['ru', 'en'] as const) {
    for (const variant of ['current', 'pilot'] as const) {
      const prompt = discoverySystemPrompt(language, 'catalog', variant);
      assert.match(prompt, /- "dataNeeded": /, `${language} ${variant}`);
      assert.match(prompt, /- "simplerOption": /, `${language} ${variant}`);
      assert.match(prompt, /null(: |\. )|— null/, `${language} ${variant}`);
      assert.match(
        prompt,
        language === 'ru' ? /Частичная замена — null/ : /A partial substitute is null/,
        `${language} ${variant}`,
      );
      assert.ok(prompt.includes('"simplerOption": null'), 'в образце формата');
    }
    assert.match(planSystemPrompt(language, 'full'), /"simplerOption"/);
  }
});

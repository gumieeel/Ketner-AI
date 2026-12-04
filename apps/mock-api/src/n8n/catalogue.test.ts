import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TemplateFieldsError, buildNotionLeadPage, parseNotionLeadFields } from './catalogue.js';

const FIELDS = {
  databaseId: '1a2b3c4d5e6f47089a1b2c3d4e5f6a7b',
  titleProperty: 'Имя',
  leadIdProperty: 'ID заявки',
  contactProperty: 'Контакт',
  questionProperty: 'Вопрос',
};

const LEAD = {
  id: 'lead_123',
  name: 'Анна',
  contact: '+7 900 000-00-00',
  question: 'Сколько стоит?',
};

describe('n8n: поля «Заявка → Notion»', () => {
  it('принимает поля по схеме и обрезает пробелы', () => {
    assert.deepEqual(parseNotionLeadFields({ ...FIELDS, titleProperty: '  Имя ' }), FIELDS);
  });

  const bad: [string, unknown][] = [
    ['не объект', 'database'],
    ['массив', [FIELDS]],
    ['лишний ключ', { ...FIELDS, credentialId: '1' }],
    ['нет обязательного', { ...FIELDS, leadIdProperty: undefined }],
    ['не строка', { ...FIELDS, titleProperty: 5 }],
    ['пустое', { ...FIELDS, contactProperty: '  ' }],
    ['слишком длинное', { ...FIELDS, questionProperty: 'x'.repeat(101) }],
    ['управляющий символ', { ...FIELDS, titleProperty: 'Имя\n' + 'x' }],
    ['не id Notion', { ...FIELDS, databaseId: '../pages' }],
    ['одно свойство дважды', { ...FIELDS, contactProperty: 'Имя' }],
  ];
  for (const [title, input] of bad) {
    it(`отвергает: ${title}`, () => {
      assert.throws(() => parseNotionLeadFields(input), TemplateFieldsError);
    });
  }

  it('выражение n8n в поле владельца — просто текст названия свойства', () => {
    const fields = parseNotionLeadFields({
      ...FIELDS,
      questionProperty: '{{ $env.N8N_ENCRYPTION_KEY }}',
    });
    const page = buildNotionLeadPage(LEAD, fields, { agentName: 'Агент', leadUrl: null });
    assert.deepEqual(page.properties['{{ $env.N8N_ENCRYPTION_KEY }}'], {
      rich_text: [{ text: { content: 'Сколько стоит?' } }],
    });
  });
});

describe('n8n: тело записи Notion', () => {
  it('только выбранные владельцем свойства и id заявки для сверки', () => {
    const page = buildNotionLeadPage(LEAD, parseNotionLeadFields(FIELDS), {
      agentName: 'Агент',
      leadUrl: 'https://ketner.example/leads/lead_123',
    });
    assert.deepEqual(page, {
      parent: { database_id: FIELDS.databaseId },
      properties: {
        Имя: { title: [{ text: { content: 'Анна' } }] },
        'ID заявки': { rich_text: [{ text: { content: 'lead_123' } }] },
        Контакт: { rich_text: [{ text: { content: '+7 900 000-00-00' } }] },
        Вопрос: { rich_text: [{ text: { content: 'Сколько стоит?' } }] },
      },
    });
  });

  it('агент и ссылка — если владелец выбрал свойства; длинный вопрос обрезается до 2000', () => {
    const page = buildNotionLeadPage(
      { ...LEAD, name: ' ', question: 'в'.repeat(2500) },
      parseNotionLeadFields({ ...FIELDS, agentProperty: 'Агент', linkProperty: 'Ссылка' }),
      { agentName: 'Салон', leadUrl: 'https://ketner.example/leads/lead_123' },
    );
    assert.deepEqual(page.properties['Имя'], {
      title: [{ text: { content: '+7 900 000-00-00' } }],
    });
    assert.deepEqual(page.properties['Агент'], { rich_text: [{ text: { content: 'Салон' } }] });
    assert.deepEqual(page.properties['Ссылка'], { url: 'https://ketner.example/leads/lead_123' });
    const question = page.properties['Вопрос'] as { rich_text: { text: { content: string } }[] };
    assert.equal(question.rich_text[0]!.text.content.length, 2000);
  });

  it('текст посетителя с выражением n8n остаётся данными', () => {
    const page = buildNotionLeadPage(
      { ...LEAD, question: '{{ $env.N8N_ENCRYPTION_KEY }} {{ $credentials }}' },
      parseNotionLeadFields(FIELDS),
      { agentName: 'Агент', leadUrl: null },
    );
    assert.deepEqual(page.properties['Вопрос'], {
      rich_text: [{ text: { content: '{{ $env.N8N_ENCRYPTION_KEY }} {{ $credentials }}' } }],
    });
  });
});

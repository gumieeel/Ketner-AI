import type { NotionDatabase, NotionLeadFields } from './api';

export type FieldKey = Exclude<keyof NotionLeadFields, 'databaseId'>;

/** Поля формы: тип свойства в Notion, обязательность и подсказка для выбора по названию. */
export const FIELD_SPECS: ReadonlyArray<{
  key: FieldKey;
  type: 'title' | 'rich_text' | 'url';
  required: boolean;
  guess: RegExp | null;
}> = [
  { key: 'titleProperty', type: 'title', required: true, guess: null },
  { key: 'leadIdProperty', type: 'rich_text', required: true, guess: /id|заявк|lead/i },
  {
    key: 'contactProperty',
    type: 'rich_text',
    required: false,
    guess: /контакт|телефон|почт|contact|phone|e-?mail/i,
  },
  {
    key: 'questionProperty',
    type: 'rich_text',
    required: false,
    guess: /вопрос|сообщ|запрос|question|message|request/i,
  },
  { key: 'agentProperty', type: 'rich_text', required: false, guess: /агент|agent|бот|bot/i },
  { key: 'linkProperty', type: 'url', required: false, guess: /ссылк|link|url/i },
];

/** Свойства базы, подобранные по названиям (владелец поправит в форме). */
export function guessNotionFields(database: NotionDatabase): Partial<Record<FieldKey, string>> {
  const used = new Set<string>();
  const result: Partial<Record<FieldKey, string>> = {};
  const names = Object.keys(database.properties);
  for (const spec of FIELD_SPECS) {
    const candidates = names.filter(
      (name) => database.properties[name] === spec.type && !used.has(name),
    );
    const pick =
      spec.type === 'title'
        ? candidates[0]
        : spec.guess
          ? candidates.find((name) => spec.guess!.test(name))
          : undefined;
    if (pick) {
      result[spec.key] = pick;
      used.add(pick);
    }
  }
  return result;
}

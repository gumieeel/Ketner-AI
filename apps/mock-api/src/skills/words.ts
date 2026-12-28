/** Слова для сообщений владельцу и клиенту: число с существительным, обращение по имени. */

const plural = new Intl.PluralRules('ru');
export const units = (count: number, forms: readonly [string, string, string]) => {
  const rule = plural.select(count);
  return `${count} ${forms[rule === 'one' ? 0 : rule === 'few' ? 1 : 2]}`;
};

/** Имя, которым можно обратиться: «Марат», а не «🔥Shop24». */
export function callName(name: string | null): string | null {
  const first = name?.trim().split(/\s+/u)[0] ?? '';
  return /^\p{Lu}[\p{Ll}-]{1,20}$/u.test(first) ? first : null;
}

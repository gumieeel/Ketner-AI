import {
  DEFAULT_LANGUAGE,
  usePreferences,
  type Language,
} from '@/features/preferences/preferences-store';
import { en } from './en';
import { ru, type TranslationKey } from './ru';

export const dictionaries: Record<Language, Record<TranslationKey, string>> = { ru, en };

export type { TranslationKey };

export function translate(
  language: Language,
  key: TranslationKey,
  vars?: Record<string, string | number>,
): string {
  const template = dictionaries[language]?.[key] ?? dictionaries[DEFAULT_LANGUAGE][key] ?? key;
  if (!vars) {
    return template;
  }
  return Object.entries(vars).reduce(
    (result, [name, value]) => result.replaceAll(`{${name}}`, String(value)),
    template,
  );
}

export interface Translator {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  language: Language;
}

/**
 * Язык предварительной отрисовки (entry-prerender.tsx, английские правовые страницы). На сервере
 * zustand отдаёт компонентам начальное состояние хранилища, поэтому `setState` там не помогает.
 * В браузере всегда `null`.
 */
let prerenderLanguage: Language | null = null;

export function setPrerenderLanguage(language: Language | null): void {
  prerenderLanguage = language;
}

/** Хук перевода. Словари маленькие, поэтому мемоизация здесь не нужна. */
export function useTranslation(): Translator {
  const stored = usePreferences((state) => state.language);
  const language = prerenderLanguage ?? stored;
  return {
    language,
    t: (key, vars) => translate(language, key, vars),
  };
}

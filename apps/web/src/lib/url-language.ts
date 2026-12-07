import { usePreferences, type Language } from '@/features/preferences/preferences-store';

/**
 * Язык из адреса: `?lang=en` или `?lang=ru`. Нужен для ссылок, которые должны открываться на
 * определённом языке без переключателя, — например, английская политика конфиденциальности для
 * проверки приложения Google (docs/GOOGLE_APP_VERIFICATION.md, шаг 7a). Остальные значения — `null`.
 */
export function languageFromSearch(search: string): Language | null {
  const lang = new URLSearchParams(search).get('lang');
  return lang === 'en' || lang === 'ru' ? lang : null;
}

/**
 * При загрузке: язык из адреса становится языком сайта (как выбор переключателем), а `<html lang>`
 * дальше следует за выбранным языком.
 */
export function applyUrlLanguage(search: string): void {
  const language = languageFromSearch(search);
  if (language) usePreferences.getState().setLanguage(language);
  document.documentElement.lang = usePreferences.getState().language;
  usePreferences.subscribe((state) => {
    document.documentElement.lang = state.language;
  });
}

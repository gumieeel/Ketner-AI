import { afterEach, describe, expect, it } from 'vitest';
import { usePreferences } from '@/features/preferences/preferences-store';
import { applyUrlLanguage, languageFromSearch } from '@/lib/url-language';

describe('язык из адреса (?lang=)', () => {
  afterEach(() => {
    usePreferences.getState().setLanguage('ru');
    document.documentElement.lang = 'ru';
  });

  it('понимает только en и ru', () => {
    expect(languageFromSearch('?lang=en')).toBe('en');
    expect(languageFromSearch('?utm_source=x&lang=ru')).toBe('ru');
    expect(languageFromSearch('?lang=de')).toBeNull();
    expect(languageFromSearch('')).toBeNull();
  });

  it('?lang=en переключает сайт на английский, <html lang> следует за языком', () => {
    applyUrlLanguage('?lang=en');
    expect(usePreferences.getState().language).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    usePreferences.getState().setLanguage('ru');
    expect(document.documentElement.lang).toBe('ru');
  });

  it('без параметра выбранный язык не меняется', () => {
    usePreferences.getState().setLanguage('en');
    applyUrlLanguage('');
    expect(usePreferences.getState().language).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });
});

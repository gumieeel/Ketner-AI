import { cn } from '@/lib/cn';
import { usePreferences, type Language } from '@/features/preferences/preferences-store';
import { useTranslation } from '@/i18n';

const OPTIONS: { value: Language; label: string }[] = [
  { value: 'ru', label: 'RU' },
  { value: 'en', label: 'EN' },
];

export function LanguageToggle({ className }: { className?: string }) {
  const setLanguage = usePreferences((state) => state.setLanguage);
  // Язык — из useTranslation: при предварительной отрисовке английской страницы он английский.
  const { t, language } = useTranslation();

  return (
    <div
      role="group"
      aria-label={t('settings.language')}
      className={cn('inline-flex items-center', className)}
    >
      {OPTIONS.map((option) => {
        const active = option.value === language;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => setLanguage(option.value)}
            className={cn(
              'inline-flex min-h-9 items-center justify-center px-2 text-[14px] underline-offset-[5px] max-md:min-h-11 max-md:min-w-11',
              active ? 'text-text underline decoration-2' : 'text-muted hover:text-text',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

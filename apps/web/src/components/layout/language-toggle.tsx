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
      className={cn(
        'inline-flex items-center gap-0.5 rounded-full border border-stroke p-0.5',
        className,
      )}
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
              'relative inline-flex min-h-8 min-w-10 items-center justify-center rounded-full px-3 text-[12px] font-medium',
              'transition-[background-color,color] duration-150 max-md:min-h-11 max-md:min-w-11',
              active ? 'bg-surface-3 text-text' : 'text-muted hover:text-text',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

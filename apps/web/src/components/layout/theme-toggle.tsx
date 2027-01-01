import { usePreferences } from '@/features/preferences/preferences-store';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';

/** Кнопка называет то, что включит: днём — «Ночь», ночью — «День». */
export function ThemeToggle({ className }: { className?: string }) {
  const theme = usePreferences((state) => state.theme);
  const toggleTheme = usePreferences((state) => state.toggleTheme);
  const { t } = useTranslation();

  const nextThemeLabel = theme === 'dark' ? t('settings.themeLight') : t('settings.themeDark');

  return (
    <button
      type="button"
      aria-label={`${t('settings.theme')}: ${nextThemeLabel}`}
      onClick={toggleTheme}
      className={cn(
        'inline-flex min-h-9 items-center justify-center px-2 text-[14px] text-muted hover:text-text max-md:min-h-11 max-md:min-w-11',
        className,
      )}
    >
      {t(theme === 'dark' ? 'theme.toLight' : 'theme.toDark')}
    </button>
  );
}

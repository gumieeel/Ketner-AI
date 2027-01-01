import { Badge } from '@/components/ui/badge';
import type { Sum } from '@/features/customers/api';
import type { Language } from '@/features/preferences/preferences-store';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { money } from '@/pages/sales/format';

/** Суммы в разных валютах — друг под другом, не складываем. */
export function Sums({
  sums,
  inline = false,
  className,
}: {
  sums: readonly Sum[];
  inline?: boolean;
  className?: string;
}) {
  const { language } = useTranslation();
  const texts = sums.map(({ amount, currency }) => money(amount, currency, language));
  if (inline) return <>{texts.join(', ')}</>;
  return texts.map((text) => (
    <span key={text} className={cn('block whitespace-nowrap tabular-nums', className)}>
      {text}
    </span>
  ));
}

export const Tags = ({ tags }: { tags: readonly string[] }) =>
  tags.map((tag) => (
    <Badge key={tag} className="max-w-48">
      <span className="truncate">{tag}</span>
    </Badge>
  ));

const DAY_MS = 86_400_000;

/** «сегодня», «вчера», «12 дней назад», а давно — датой. */
// eslint-disable-next-line react-refresh/only-export-components
export function lastSeen(
  at: string,
  language: Language,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
  now = Date.now(),
): string {
  const start = (time: number) => new Date(time).setHours(0, 0, 0, 0);
  const days = Math.round((start(now) - start(Date.parse(at))) / DAY_MS);
  if (days <= 0) return t('customers.today');
  const locale = language === 'en' ? 'en-US' : 'ru-RU';
  if (days <= 30)
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-days, 'day');
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(
    new Date(at),
  );
}

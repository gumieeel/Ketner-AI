import { Link } from 'react-router-dom';
import { cn } from '@/lib/cn';

interface BrandProps {
  className?: string;
  to?: string;
  /** Скрывает название и оставляет только знак — для узких мест вроде сайдбара. */
  iconOnly?: boolean;
  /** `lg` — крупный знак для шапки витрины. */
  size?: 'md' | 'lg';
}

/** Знак и имя одной краской — цветом текста того места, где стоят (на зелёном столе — белым). */
export function Brand({ className, to = '/', iconOnly = false, size = 'md' }: BrandProps) {
  const large = size === 'lg';
  return (
    <Link
      to={to}
      aria-label="Ketner AI"
      className={cn(
        'inline-flex min-h-11 shrink-0 items-center gap-2 font-display font-bold whitespace-nowrap text-text',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'shrink-0 bg-current [mask:url(/logo-mark-160.png)_center/contain_no-repeat]',
          large ? 'size-8' : 'size-7',
        )}
      />
      {iconOnly ? null : (
        <span className={cn('leading-none', large ? 'text-[32px]' : 'text-[28px]')}>Ketner</span>
      )}
    </Link>
  );
}

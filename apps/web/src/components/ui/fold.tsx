import type { ReactNode } from 'react';
import { ChevronDownIcon } from '@/components/icons';
import { cn } from '@/lib/cn';

/**
 * Сложенный раздел в конце страницы: настройки и редкие действия. Каждый день они не нужны, поэтому
 * видна одна строка, а содержимое раскрывается по нажатию.
 */
export function Fold({
  title,
  hint,
  children,
  className,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <details className={cn('group panel', className)}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4 [&::-webkit-details-marker]:hidden">
        <span>
          <span className="t-section block group-hover:text-accent">{title}</span>
          {hint ? <span className="mt-1 block text-[15px] text-muted">{hint}</span> : null}
        </span>
        <ChevronDownIcon
          aria-hidden="true"
          className="size-5 shrink-0 text-accent group-open:rotate-180"
        />
      </summary>
      <div className="pt-4 [&_.panel]:border-t [&_.panel]:border-rule">{children}</div>
    </details>
  );
}

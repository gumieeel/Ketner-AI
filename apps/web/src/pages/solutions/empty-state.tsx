import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

/**
 * Пустое состояние с подсказкой, что делать дальше (очередь D2): вместо «пока ничего нет» —
 * короткое объяснение, по желанию шаги и одна-две ссылки на следующее действие.
 */
export function EmptyState({
  title,
  children,
  steps,
  actions,
  className,
}: {
  title?: string;
  children?: ReactNode;
  steps?: readonly string[];
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'mt-3 rounded-xl border border-dashed border-stroke-strong px-5 py-4 text-[14px] leading-6',
        className,
      )}
    >
      {title ? <p className="text-[15px] font-medium text-text">{title}</p> : null}
      {children ? <div className={cn('text-muted', title && 'mt-1')}>{children}</div> : null}
      {steps && steps.length > 0 ? (
        <ol className="mt-3 flex list-decimal flex-col gap-1 pl-5 text-text">
          {steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      ) : null}
      {actions ? <div className="mt-4 flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/cn';

export type CardVariant = 'default' | 'interactive' | 'highlight' | 'dashed' | 'glass';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  variant?: CardVariant;
}

const variantClasses: Record<CardVariant, string> = {
  default: 'border-stroke bg-surface',
  interactive: 'cursor-pointer border-stroke bg-surface hover:border-accent hover:bg-surface-2',
  // Рекомендованный элемент: рамка синей ручкой.
  highlight: 'gradient-border bg-surface',
  dashed: 'border-stroke-strong border-dashed bg-surface',
  glass: 'surface-glass border-stroke shadow-popover',
};

export function Card({ variant = 'default', className, children, ...props }: CardProps) {
  return (
    <div
      className={cn('relative rounded-2xl border p-5', variantClasses[variant], className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn('t-section', className)} {...props} />;
}

export function CardText({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-sm leading-relaxed text-muted', className)} {...props} />;
}

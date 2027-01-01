import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/cn';

export type BadgeTone =
  | 'neutral'
  | 'brand'
  | 'outline'
  | 'success'
  | 'warning'
  | 'danger'
  | 'info'
  | 'plus'
  | 'pro'
  | 'ultra';

const toneClasses: Record<BadgeTone, string> = {
  neutral: 'bg-surface-3 text-muted',
  brand: 'bg-accent-soft text-accent',
  outline: 'text-muted ring-1 ring-stroke-strong ring-inset',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger',
  info: 'bg-info-soft text-info',
  // Тарифные метки: единые цвета для Plus / Pro / Ultra по всему продукту.
  plus: 'bg-tier-plus/10 text-tier-plus',
  pro: 'bg-tier-pro/10 text-tier-pro',
  ultra: 'bg-tier-ultra/10 text-tier-ultra',
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

export function Badge({ tone = 'neutral', className, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-[14px] font-medium leading-6',
        toneClasses[tone],
        className,
      )}
      {...props}
    />
  );
}

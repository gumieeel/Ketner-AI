import { cn } from '@/lib/cn';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'ink';
export type ButtonSize = 'sm' | 'md' | 'lg';

const variantClasses: Record<ButtonVariant, string> = {
  // Синяя ручка: решение человека. Заливка — одна на экран, остальное — контуром и ссылкой.
  primary: 'bg-brand-gradient text-accent-text hover:bg-action-hover active:translate-y-px',
  secondary: 'bg-surface-3 text-text hover:bg-stroke active:translate-y-px',
  outline:
    'border border-accent/55 bg-transparent text-accent hover:border-accent hover:bg-accent-soft active:translate-y-px',
  ghost: 'text-accent underline-offset-4 hover:underline',
  danger: 'bg-danger-solid text-danger-solid-text hover:bg-danger-solid-hover active:brightness-95',
  // Кнопка цвета стола — одинакова в обеих темах.
  ink: 'bg-desk text-white hover:bg-desk-2 active:translate-y-px',
};

const sizeClasses: Record<ButtonSize, string> = {
  sm: 'h-10 gap-1.5 px-3.5 text-[14px] max-md:min-h-11',
  md: 'h-11 gap-2 px-5 text-[14px] max-md:min-h-11',
  lg: 'h-13 gap-2.5 px-6 text-[16px]',
};

/** Классы кнопки для ссылок (`<Link>` / `<a>`), чтобы они выглядели и вели себя как Button. */
export function buttonClasses({
  variant = 'primary',
  size = 'md',
  fullWidth = false,
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  className?: string;
} = {}): string {
  return cn(
    'inline-flex select-none items-center justify-center whitespace-nowrap rounded-md font-medium',
    'transition-[background-color,border-color,color] duration-100',
    'disabled:pointer-events-none disabled:opacity-50 disabled:shadow-none',
    variantClasses[variant],
    sizeClasses[size],
    fullWidth && 'w-full',
    className,
  );
}

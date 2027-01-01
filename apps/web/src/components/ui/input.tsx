import type { InputHTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
}

export function Input({ invalid = false, className, ...props }: InputProps) {
  return (
    <input
      aria-invalid={invalid || undefined}
      className={cn(
        'h-12 w-full rounded-md border border-stroke-strong bg-surface px-3.5 text-base text-text placeholder:text-subtle',
        'hover:border-muted focus:border-accent focus:ring-1 focus:ring-accent focus:outline-none',
        'disabled:cursor-not-allowed disabled:opacity-60',
        invalid && 'border-danger focus:border-danger focus:ring-danger',
        className,
      )}
      {...props}
    />
  );
}

interface FieldRenderProps {
  id: string;
  invalid: boolean;
  'aria-describedby': string | undefined;
}

interface FieldProps {
  label: string;
  /** Идентификатор поля; по нему же строятся id для подписи и текста ошибки. */
  id: string;
  error?: string;
  hint?: string;
  children: (props: FieldRenderProps) => ReactNode;
}

/**
 * Обёртка поля формы: подпись, подсказка и ошибка связаны с контролом
 * через id и aria-describedby — без ручной склейки атрибутов на стороне страницы.
 */
export function Field({ label, id, error, hint, children }: FieldProps) {
  const messageId = error ? `${id}-error` : hint ? `${id}-hint` : undefined;

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[14px] font-medium text-text">
        {label}
      </label>
      {children({ id, invalid: Boolean(error), 'aria-describedby': messageId })}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-[14px] text-danger">
          {error}
        </p>
      ) : null}
      {!error && hint ? (
        <p id={`${id}-hint`} className="text-[14px] text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

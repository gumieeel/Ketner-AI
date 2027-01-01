import { cn } from '@/lib/cn';

/** Выбор одного из нескольких прямо в строке: текст, под выбранным — синяя линейка. */
export const segmentGroupClass = 'flex flex-wrap gap-x-5 border-b border-rule';

export const segmentClass = (active: boolean): string =>
  cn(
    '-mb-px inline-flex min-h-11 items-center gap-1.5 border-b-[3px] text-[16px]',
    active
      ? 'border-accent font-semibold text-accent'
      : 'border-transparent text-muted hover:text-text',
  );

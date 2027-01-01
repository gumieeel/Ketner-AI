import { EXAMPLE_DAYS, type DayId, type DayMark } from '@/features/discovery/example-days';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';

const MARKS: Record<DayMark, TranslationKey> = {
  answered: 'dayPrintout.answered',
  booked: 'dayPrintout.booked',
  moved: 'dayPrintout.moved',
  lead: 'dayPrintout.lead',
  saved: 'dayPrintout.saved',
  you: 'dayPrintout.you',
};

/**
 * Распечатка дня: что сделал агент и что оставил владельцу. Пример, и так и подписан. Новая отрасль —
 * новый лист выезжает из-под шапки (`feeding`), остальное время лист неподвижен.
 */
export function DayPrintout({
  industry,
  feeding = false,
  className,
}: {
  industry: DayId;
  feeding?: boolean;
  className?: string;
}) {
  const { t, language } = useTranslation();
  const day = EXAMPLE_DAYS[industry];
  return (
    <figure
      key={industry}
      aria-label={t('dayPrintout.title', { business: day.business[language] })}
      className={cn('printout flex flex-col', feeding && 'printout-feed', className)}
    >
      <figcaption className="t-section flex min-h-24 items-end px-3 pt-6 pb-4">
        {t('dayPrintout.title', { business: day.business[language] })}
      </figcaption>
      <ol className="bars text-[15px]">
        {day.lines.map(({ time, text, mark }) => (
          <li
            key={`${time}${text.ru}`}
            className="grid min-h-9 grid-cols-[2.75rem_minmax(0,1fr)] gap-x-3 px-3 py-1.5 leading-6 sm:grid-cols-[2.75rem_minmax(0,1fr)_auto]"
          >
            <span className="text-muted tabular-nums">{time}</span>
            <span className="min-w-0">{text[language]}</span>
            <span
              className={cn(
                'max-sm:col-start-2',
                mark === 'you' ? 'font-semibold text-accent' : 'text-muted',
              )}
            >
              {t(MARKS[mark])}
            </span>
          </li>
        ))}
      </ol>
      <p className="t-section px-3 pt-6 pb-7 text-balance">{day.total[language]}</p>
      {/* Бумага непрерывная: под линией отрыва начинается следующий, ещё пустой лист. */}
      <div aria-hidden="true" className="printout-blank flex-1 max-lg:hidden" />
    </figure>
  );
}

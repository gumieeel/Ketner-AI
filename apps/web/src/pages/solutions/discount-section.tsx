import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import type { BotSettings, DiscountRule } from '@/features/builder/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';

const inputClass =
  'min-h-11 w-full rounded-lg border border-stroke bg-canvas px-3 py-1.5 text-[16px] text-text';

const listOf = (value: string) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * До какой скидки агент договаривается сам (docs/SKILLS_V4.md, 2.3). Больше — ответ ждёт владельца:
 * это проверяет сервер, а не промпт.
 */
export function DiscountSection({
  solutionId,
  settings,
  onSave,
}: {
  solutionId: string;
  settings: BotSettings;
  onSave: (patch: { discount: DiscountRule | null }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const saved = settings.discount;
  const [percent, setPercent] = useState(String(saved?.percent ?? ''));
  const [from, setFrom] = useState(String(saved?.from ?? ''));
  const [services, setServices] = useState(saved?.services?.join(', ') ?? '');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const size = Number(percent);
  const amount = Number(from.replace(/\s/g, ''));
  const names = listOf(services);
  const valid =
    percent.trim() === '' ||
    (Number.isInteger(size) &&
      size >= 1 &&
      size <= 90 &&
      (from.trim() === '' || amount > 0) &&
      names.length <= 10 &&
      names.every((name) => name.length >= 2 && name.length <= 60));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await onSave({
        discount:
          percent.trim() === ''
            ? null
            : {
                percent: size,
                ...(from.trim() ? { from: amount } : {}),
                ...(names.length > 0 ? { services: names } : {}),
              },
      });
      setDone(true);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  const field = (
    name: 'percent' | 'from' | 'services',
    value: string,
    set: (value: string) => void,
    numeric: boolean,
  ) => (
    <div className={name === 'services' ? 'sm:col-span-2' : undefined}>
      <label htmlFor={`${id}-${name}`} className="mb-1 block text-[14px] text-text">
        {t(`builder.bot.discount.${name}`)}
      </label>
      <input
        id={`${id}-${name}`}
        inputMode={numeric ? 'numeric' : undefined}
        value={value}
        placeholder={t(`builder.bot.discount.${name}.example`)}
        onChange={(event) => {
          set(event.target.value);
          setDone(false);
        }}
        className={inputClass}
      />
    </div>
  );

  return (
    <form
      aria-label={t('builder.bot.discount.title')}
      onSubmit={(event) => void submit(event)}
      className="mt-4 flex flex-col gap-3 rounded-xl border border-stroke px-5 py-4"
    >
      <div>
        <h3 className="text-[15px] font-medium text-text">{t('builder.bot.discount.title')}</h3>
        <p className="mt-1 text-[14px] leading-6 text-muted">{t('builder.bot.discount.hint')}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {field('percent', percent, setPercent, true)}
        {field('from', from, setFrom, true)}
        {field('services', services, setServices, false)}
      </div>
      {valid ? null : (
        <p role="alert" className="text-[14px] text-text">
          {t('builder.bot.discount.invalid')}
        </p>
      )}
      {error ? <ErrorNotice error={error} redirect={`/solutions/${solutionId}`} /> : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" size="sm" loading={busy} disabled={busy || !valid}>
          {t('builder.bot.discount.save')}
        </Button>
        {done ? (
          <span role="status" className="text-[14px] text-muted">
            {t('builder.bot.draft.saved')}
          </span>
        ) : null}
      </div>
    </form>
  );
}

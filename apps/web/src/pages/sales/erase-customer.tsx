import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';

/** «Стереть данные клиента»: что исчезнет — до второго нажатия, обратной кнопки нет. */
export function EraseCustomer({
  about,
  erase,
  onErased,
}: {
  about: 'deal' | 'document' | 'customer';
  erase: () => Promise<unknown>;
  onErased: () => void;
}) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = () => {
    setBusy(true);
    setError(null);
    erase().then(onErased, (caught: unknown) => {
      setError(caught);
      setBusy(false);
    });
  };
  if (!asking) {
    return (
      <button
        type="button"
        className="min-h-11 self-start text-[14px] text-muted underline underline-offset-4 hover:text-text"
        onClick={() => setAsking(true)}
      >
        {t('sales.erase')}
      </button>
    );
  }
  return (
    <section
      aria-label={t('sales.erase')}
      className="flex flex-col gap-3 rounded-xl border border-stroke p-4"
    >
      <p className="text-[15px] leading-6 text-text">{t(`sales.erase.${about}`)}</p>
      <p className="text-[14px] leading-5 text-muted">{t('sales.erase.rest')}</p>
      {error ? <ErrorNotice error={error} redirect="/sales" /> : null}
      <div className="flex flex-wrap gap-3">
        <Button type="button" size="sm" variant="danger" loading={busy} onClick={run}>
          {t('sales.erase.sure')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setAsking(false)}
        >
          {t('sales.erase.no')}
        </Button>
      </div>
    </section>
  );
}

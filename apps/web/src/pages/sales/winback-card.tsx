import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  PAIRS_MAX,
  WINBACK_DAYS_MAX,
  WINBACK_DAYS_MIN,
  winbackApi,
  type Winback,
} from '@/features/winback/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { selectClass } from './format';

type PairForm = { after: string; days: string; offer: string };

/** «Вернуть клиентов» (docs/SKILLS_V4.md, 2.4): выключено, пока владелец не подтвердит согласие. */
export function WinbackCard({ digest }: { digest: boolean }) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<Winback | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [days, setDays] = useState('');
  const [pairs, setPairs] = useState<PairForm[]>([]);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const take = (next: Winback) => {
    setSaved(next);
    setEnabled(next.enabled);
    setDays(String(next.days));
    setPairs(next.pairs.map((pair) => ({ ...pair, days: String(pair.days) })));
    setConsent(false);
  };
  useEffect(() => {
    // Возврат — дополнение: его сбой страницу не портит.
    winbackApi.get().then(take, () => undefined);
  }, []);
  if (!saved) return null;

  const send = (input: Parameters<typeof winbackApi.save>[0]) => {
    setBusy(true);
    setError(null);
    winbackApi
      .save(input)
      .then(take, setError)
      .finally(() => setBusy(false));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    send({
      enabled: true,
      days: Number(days),
      pairs: pairs.map((pair) => ({ ...pair, days: Number(pair.days) })),
      ...(saved.enabled ? {} : { consent: true }),
    });
  };
  const change = (index: number, part: Partial<PairForm>) =>
    setPairs(pairs.map((pair, at) => (at === index ? { ...pair, ...part } : pair)));
  const text = (index: number, key: 'after' | 'offer') => (
    <label className="flex min-w-0 flex-1 flex-col gap-1.5">
      <span className="text-[13px] font-medium text-text">{t(`winback.${key}`)}</span>
      <input
        className={selectClass}
        required
        minLength={2}
        maxLength={80}
        value={pairs[index]![key]}
        onChange={(event) => change(index, { [key]: event.target.value })}
      />
    </label>
  );

  return (
    <form
      aria-label={t('winback.title')}
      onSubmit={submit}
      className="mt-10 flex flex-col items-start gap-3 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--accent)]"
          checked={enabled}
          disabled={busy}
          onChange={(event) => {
            const on = event.target.checked;
            setEnabled(on);
            // Выключается сразу, включается — с согласием клиентов.
            if (!on && saved.enabled) send({ ...saved, enabled: false });
          }}
        />
        <span className="flex flex-col gap-1">
          <span className="text-[15px] font-medium text-text">{t('winback.title')}</span>
          <span className="text-[13px] leading-5 text-muted">{t('winback.lead')}</span>
        </span>
      </label>
      {enabled ? (
        <>
          {digest ? null : (
            <p role="status" className="text-[13px] leading-5 text-danger">
              {t('winback.noDigest')}
            </p>
          )}
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-text">{t('winback.days')}</span>
            <input
              className={`${selectClass} max-w-32`}
              type="number"
              required
              min={WINBACK_DAYS_MIN}
              max={WINBACK_DAYS_MAX}
              value={days}
              onChange={(event) => setDays(event.target.value)}
            />
          </label>
          <p className="mt-2 text-[14px] font-medium text-text">{t('winback.pairs')}</p>
          <p className="text-[13px] leading-5 text-muted">{t('winback.pairsHint')}</p>
          {pairs.map((_, index) => (
            <div
              // Пары различает только место в списке.
              key={index}
              role="group"
              aria-label={t('winback.pair', { n: index + 1 })}
              className="flex w-full flex-col gap-3 border-t border-stroke pt-3 md:flex-row md:items-end"
            >
              {text(index, 'after')}
              <label className="flex flex-col gap-1.5 md:w-32">
                <span className="text-[13px] font-medium text-text">{t('winback.after.days')}</span>
                <input
                  className={selectClass}
                  type="number"
                  required
                  min={1}
                  max={WINBACK_DAYS_MAX}
                  value={pairs[index]!.days}
                  onChange={(event) => change(index, { days: event.target.value })}
                />
              </label>
              {text(index, 'offer')}
              <Button
                size="sm"
                variant="ghost"
                className="self-start md:self-auto"
                onClick={() => setPairs(pairs.filter((_pair, at) => at !== index))}
              >
                {t('winback.remove')}
              </Button>
            </div>
          ))}
          {pairs.length < PAIRS_MAX ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setPairs([...pairs, { after: '', days: '30', offer: '' }])}
            >
              {t('winback.add')}
            </Button>
          ) : null}
          {saved.enabled ? null : (
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-4 accent-[var(--accent)]"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
              />
              <span className="text-[14px] leading-6 text-text">{t('winback.consent')}</span>
            </label>
          )}
        </>
      ) : null}
      {error ? <ErrorNotice error={error} redirect="/sales" /> : null}
      {enabled ? (
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          loading={busy}
          disabled={!saved.enabled && !consent}
        >
          {t(saved.enabled ? 'winback.save' : 'winback.enable')}
        </Button>
      ) : null}
    </form>
  );
}

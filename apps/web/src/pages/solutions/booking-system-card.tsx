import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import { bookingSystemApi, type BookingSystemStatus } from '@/features/booking-system/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';

/**
 * Altegio в «Записи клиентов» (docs/ONLINE_BOOKING.md, 2): ключ и ссылка на форму. Раздел закрыт или
 * сервер его не знает — карточки нет: запись в календарь Ketner от неё не зависит.
 */
export function BookingSystemCard({
  agentId,
  onConnected,
}: {
  agentId: string;
  /** Подключена ли система: тогда услуги и часы берутся оттуда. Передавайте стабильную функцию. */
  onConnected?: (connected: boolean) => void;
}) {
  const { t } = useTranslation();
  const api = useMemo(() => bookingSystemApi(agentId), [agentId]);
  const [view, setView] = useState<BookingSystemStatus | null>(null);
  const [key, setKey] = useState('');
  const [link, setLink] = useState('');
  const [mode, setMode] = useState<'view' | 'form' | 'disconnect'>('view');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let alive = true;
    api.status().then(
      (loaded) => alive && setView(loaded),
      () => alive && setView(null),
    );
    return () => {
      alive = false;
    };
  }, [api]);

  const connected = view?.connected === true;
  useEffect(() => onConnected?.(connected), [connected, onConnected]);

  const run = async (request: () => Promise<BookingSystemStatus>) => {
    setBusy(true);
    setError(null);
    try {
      setView(await request());
      setKey('');
      setLink('');
      setMode('view');
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  const connect = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api.connect(key.trim(), link.trim()));
  };
  const show = (next: typeof mode) => {
    setError(null);
    setMode(next);
  };

  if (!view || (!view.connected && !view.available)) return null;
  const broken = view.status === 'reconnect_required';
  const form = (
    <form onSubmit={connect} className="mt-3 flex flex-col gap-3">
      <ol className="flex list-decimal flex-col gap-1 pl-5 text-[14px] leading-6 text-text">
        <li>{t('builder.bot.booking.system.step1')}</li>
        <li>{t('builder.bot.booking.system.step2')}</li>
        <li>{t('builder.bot.booking.system.step3')}</li>
      </ol>
      <Field id={`${agentId}-altegio-key`} label={t('builder.bot.booking.system.key')}>
        {(props) => (
          <Input
            {...props}
            value={key}
            autoComplete="off"
            spellCheck={false}
            maxLength={300}
            placeholder="ag_bk_pub_…"
            onChange={(event) => setKey(event.target.value)}
          />
        )}
      </Field>
      <Field id={`${agentId}-altegio-form`} label={t('builder.bot.booking.system.form')}>
        {(props) => (
          <Input
            {...props}
            value={link}
            autoComplete="off"
            spellCheck={false}
            maxLength={300}
            placeholder="https://n123.alteg.io"
            onChange={(event) => setLink(event.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-3">
        <Button
          type="submit"
          size="sm"
          loading={busy}
          disabled={busy || key.trim() === '' || link.trim() === ''}
        >
          {t('builder.bot.booking.system.connect')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => show('view')}>
          {t('builder.bot.booking.system.cancel')}
        </Button>
      </div>
    </form>
  );

  return (
    <section
      aria-label={t('builder.bot.booking.system.title')}
      className="mt-6 rounded-xl border border-stroke px-5 py-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[16px] font-medium text-text">
          {t('builder.bot.booking.system.title')}
        </h3>
        {view.connected ? (
          <Badge tone={broken ? 'warning' : 'success'}>
            {t(
              broken
                ? 'builder.bot.booking.system.attention'
                : 'builder.bot.booking.system.connected',
            )}
          </Badge>
        ) : null}
      </div>
      {view.connected ? (
        <>
          <p className="mt-1 text-[14px] leading-6 break-words text-text">
            {t('builder.bot.booking.system.formAt', { form: `n${view.formId}.alteg.io` })}
          </p>
          {view.services !== undefined && view.staff !== undefined ? (
            <p role="status" className="text-[14px] leading-6 text-text">
              {t('builder.bot.booking.system.found', {
                services: view.services,
                staff: view.staff,
              })}
            </p>
          ) : null}
          {view.phoneConfirmation ? (
            <p className="mt-1 text-[14px] leading-6 text-text">
              {t('builder.bot.booking.system.phoneConfirmation')}
            </p>
          ) : null}
          <p className="mt-1 text-[14px] leading-6 text-muted">
            {t(
              broken
                ? 'builder.bot.booking.system.broken'
                : view.available
                  ? 'builder.bot.booking.system.works'
                  : 'builder.bot.booking.system.closed',
            )}
          </p>
        </>
      ) : (
        <p className="mt-1 text-[14px] leading-6 text-muted">
          {t('builder.bot.booking.system.lead')}
        </p>
      )}
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect={`/solutions/${agentId}`} />
        </div>
      ) : null}
      {mode === 'form' ? form : null}
      {mode === 'disconnect' ? (
        <p className="mt-3 text-[14px] leading-6 text-text">
          {t('builder.bot.booking.system.confirm')}
        </p>
      ) : null}
      {mode === 'view' ? (
        <div className="mt-3 flex flex-wrap gap-3">
          {view.available ? (
            <Button size="sm" variant="outline" onClick={() => show('form')}>
              {t(
                view.connected
                  ? 'builder.bot.booking.system.replace'
                  : 'builder.bot.booking.system.connect',
              )}
            </Button>
          ) : null}
          {view.connected ? (
            <Button size="sm" variant="ghost" onClick={() => show('disconnect')}>
              {t('builder.bot.booking.system.disconnect')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {mode === 'disconnect' ? (
        <div className="mt-3 flex flex-wrap gap-3">
          <Button
            size="sm"
            variant="danger"
            loading={busy}
            disabled={busy}
            onClick={() => void run(api.disconnect)}
          >
            {t('builder.bot.booking.system.disconnect')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => show('view')}>
            {t('builder.bot.booking.system.cancel')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

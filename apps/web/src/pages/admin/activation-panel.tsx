import { useEffect, useState } from 'react';
import { Card } from '@/components/ui/card';
import { useTranslation } from '@/i18n';

interface ActivationView {
  enabled: boolean;
  enabledAt: string | null;
}

function isView(body: unknown): body is ActivationView {
  const value = body as Partial<ActivationView> | null;
  return (
    !!value &&
    typeof value.enabled === 'boolean' &&
    (value.enabledAt === null || typeof value.enabledAt === 'string')
  );
}

/**
 * «Письма активации» (очередь J): выключатель писем дня 0, 1 и 3 тем, кто не запустил агента.
 * Сервер: apps/mock-api/src/builder/activation-emails.ts, `/api/admin/activation-emails`.
 */
export function ActivationPanel({ getHeaders }: { getHeaders: () => HeadersInit }) {
  const { t, language } = useTranslation();
  const [view, setView] = useState<ActivationView | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const call = async (init?: RequestInit) => {
    const response = await fetch('/api/admin/activation-emails', {
      credentials: 'include',
      ...init,
      headers: { ...getHeaders(), ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok || !isView(body)) throw new Error(String(response.status));
    return body;
  };

  useEffect(() => {
    let alive = true;
    call().then(
      (body) => {
        if (alive) setView(body);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
    // getHeaders меняется на каждом рендере страницы; читаем один раз.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      setView(await call({ method: 'PUT', body: JSON.stringify({ enabled }) }));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const since = view?.enabledAt
    ? new Date(view.enabledAt).toLocaleString(language === 'en' ? 'en-GB' : 'ru-RU', {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : null;

  return (
    <Card className="flex flex-col gap-3 rounded-2xl p-4 sm:p-5">
      <section aria-labelledby="admin-activation-title" className="flex flex-col gap-3">
        <div>
          <h2
            id="admin-activation-title"
            className="text-base font-semibold tracking-tight text-text"
          >
            {t('admin.activation.title')}
          </h2>
          <p className="mt-1 text-sm text-muted">{t('admin.activation.text')}</p>
        </div>
        {view ? (
          <label className="flex items-center gap-3 text-sm text-text">
            <input
              type="checkbox"
              className="size-4 accent-[var(--accent)]"
              checked={view.enabled}
              disabled={busy}
              data-testid="activation-emails-switch"
              onChange={(event) => void toggle(event.target.checked)}
            />
            <span>
              {view.enabled && since
                ? t('admin.activation.since', { date: since })
                : t('admin.activation.off')}
            </span>
          </label>
        ) : null}
        {failed ? (
          <p role="alert" className="text-sm text-danger">
            {t('admin.activation.failed')}
          </p>
        ) : null}
      </section>
    </Card>
  );
}

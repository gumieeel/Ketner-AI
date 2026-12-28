import { useCallback, useEffect, useState } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useTranslation, type TranslationKey } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';

export type OpsSignalKind =
  | 'migrations'
  | 'http_5xx'
  | 'bot_replies'
  | 'n8n'
  | 'deliveries'
  | 'google_revoked'
  | 'openrouter'
  | 'model_spend'
  | 'canary'
  | 'payments'
  | 'mailboxes'
  | 'models';

export interface OpsSignal {
  kind: OpsSignalKind;
  state: 'ok' | 'alert' | 'unknown';
  summary: string;
  at: string | null;
  lastAlertAt: string | null;
}

/** Расход на модели за сутки UTC по одному источнику. */
export interface SourceSpend {
  source:
    | 'guest'
    | 'demo'
    | 'analysis'
    | 'agents'
    | 'canary'
    | 'mail'
    | 'scenarios'
    | 'setup'
    | 'chat'
    | 'other';
  usd: number;
  requests: number;
}

export interface OpsHealth {
  alertsEnabled: boolean;
  signals: OpsSignal[];
  /** У старого сервера нет. */
  spend?: SourceSpend[];
}

/** Ответ сервера такой, как ждём (старый сервер или ошибка прокси — нет): иначе `null`. */
function asHealth(body: unknown): OpsHealth | null {
  const value = body as Partial<OpsHealth> | null;
  return value && typeof value.alertsEnabled === 'boolean' && Array.isArray(value.signals)
    ? (value as OpsHealth)
    : null;
}

const TONE: Record<OpsSignal['state'], BadgeTone> = {
  ok: 'success',
  alert: 'danger',
  unknown: 'neutral',
};

/**
 * «Состояние» (docs/OPS_ALERTS.md, A2): те же сигналы, что уходят оповещениями в Telegram, —
 * последний замер, когда было последнее оповещение, «Проверить сейчас» и пробное оповещение.
 * Описания замеров приходят с сервера и без данных клиентов.
 */
export function HealthPanel({ getHeaders }: { getHeaders: () => HeadersInit }) {
  const { t, language } = useTranslation();
  const [health, setHealth] = useState<OpsHealth | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/health', {
        headers: getHeaders(),
        credentials: 'include',
      });
      if (!res.ok) throw new Error(String(res.status));
      const body = asHealth(await res.json());
      if (!body) throw new Error('bad body');
      setHealth(body);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [getHeaders]);

  useEffect(() => {
    void load();
  }, [load]);

  const post = async (path: 'check' | 'test-alert') => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/health/${path}`, {
        method: 'POST',
        headers: getHeaders(),
        credentials: 'include',
      });
      const body = (await res.json().catch(() => null)) as
        (OpsHealth & { sent?: boolean; error?: { message?: string } }) | null;
      if (!res.ok) {
        setNotice({ tone: 'error', text: body?.error?.message || t('admin.health.error') });
        return;
      }
      const fresh = path === 'check' ? asHealth(body) : null;
      if (fresh) setHealth(fresh);
      setNotice({
        tone: 'ok',
        text: path === 'check' ? t('admin.health.checked') : t('admin.health.testSent'),
      });
    } catch {
      setNotice({ tone: 'error', text: t('admin.health.error') });
    } finally {
      setBusy(false);
    }
  };

  if (failed && !health) {
    return (
      <p className="rounded-xl border border-stroke bg-surface px-4 py-3 text-sm text-muted">
        {t('admin.health.unavailable')}
      </p>
    );
  }
  if (!health) return null;
  const alerts = health.signals.filter((signal) => signal.state === 'alert').length;

  return (
    <Card aria-label={t('admin.health.title')} data-testid="admin-health" className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-text">{t('admin.health.title')}</p>
          <p className="mt-1 text-xs text-muted">
            {alerts > 0
              ? t('admin.health.alerts', { count: String(alerts) })
              : t('admin.health.allOk')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void post('check')}>
            {t('admin.health.checkNow')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !health.alertsEnabled}
            onClick={() => void post('test-alert')}
          >
            {t('admin.health.testAlert')}
          </Button>
        </div>
      </div>
      {!health.alertsEnabled ? (
        <p className="mt-3 rounded-lg bg-warning-soft px-3 py-2 text-sm text-text" role="status">
          {t('admin.health.disabled')}
        </p>
      ) : null}
      <ul className="mt-3 divide-y divide-stroke">
        {health.signals.map((signal) => (
          <li
            key={signal.kind}
            className="flex flex-col gap-1 py-2 sm:flex-row sm:items-start sm:gap-3"
            data-testid={`health-${signal.kind}`}
          >
            <div className="flex min-w-[12rem] items-center gap-2">
              <Badge tone={TONE[signal.state]}>
                {t(`admin.health.state.${signal.state}` as TranslationKey)}
              </Badge>
              <span className="text-sm text-text">
                {t(`admin.health.signal.${signal.kind}` as TranslationKey)}
              </span>
            </div>
            <div className="min-w-0 flex-1 text-sm text-muted">
              <p className="break-words">{signal.summary || t('admin.health.noData')}</p>
              <p className="text-xs text-subtle">
                {signal.at
                  ? t('admin.health.at', { at: formatDateTime(signal.at, language) })
                  : null}
                {signal.lastAlertAt
                  ? ` · ${t('admin.health.lastAlert', {
                      at: formatDateTime(signal.lastAlertAt, language),
                    })}`
                  : null}
              </p>
            </div>
          </li>
        ))}
      </ul>
      {health.spend ? (
        <section className="mt-4" data-testid="health-spend">
          <h3 className="text-sm font-medium text-text">{t('admin.health.spend.title')}</h3>
          <ul className="mt-2 divide-y divide-stroke text-sm">
            {health.spend.map(({ source, usd, requests }) => (
              <li key={source} className="flex justify-between gap-3 py-1.5">
                <span className="text-text">
                  {t(`admin.health.spend.${source}` as TranslationKey)}
                </span>
                <span className="text-muted tabular-nums">
                  {t('admin.health.spend.row', {
                    usd: usd.toFixed(usd > 0 && usd < 0.01 ? 4 : 2),
                    count: String(requests),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {notice ? (
        <p
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={
            notice.tone === 'error' ? 'mt-2 text-sm text-danger' : 'mt-2 text-sm text-success'
          }
        >
          {notice.text}
        </p>
      ) : null}
    </Card>
  );
}

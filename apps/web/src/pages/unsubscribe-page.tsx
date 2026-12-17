import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useTranslation } from '@/i18n';
import { API_BASE } from '@/lib/api-config';

type State = 'idle' | 'busy' | 'done' | 'invalid' | 'failed';

/**
 * /unsubscribe?u=…&t=… — отписка от писем о запуске агента по ссылке из письма (очередь J,
 * apps/mock-api/src/builder/activation-emails.ts). Без входа: ссылку подписал сервер. Отписка — только
 * по нажатию кнопки (POST): сканеры почты открывают ссылки сами, и отписка при открытии срабатывала бы
 * без человека.
 */
export function UnsubscribePage() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const userId = params.get('u') ?? '';
  const token = params.get('t') ?? '';
  const [state, setState] = useState<State>(userId && token ? 'idle' : 'invalid');

  const confirm = async () => {
    setState('busy');
    try {
      const response = await fetch(`${API_BASE}/email/unsubscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ u: userId, t: token }),
      });
      setState(response.ok ? 'done' : response.status === 400 ? 'invalid' : 'failed');
    } catch {
      setState('failed');
    }
  };

  return (
    <article className="mx-auto flex w-full max-w-xl flex-col gap-5">
      <h1 className="text-2xl font-semibold tracking-tight text-balance">
        {t('unsubscribe.title')}
      </h1>
      {state === 'done' ? (
        <p role="status" data-testid="unsubscribe-done" className="text-[15px] leading-7 text-text">
          {t('unsubscribe.done')}
        </p>
      ) : state === 'invalid' ? (
        <p role="alert" className="text-[15px] leading-7 text-danger">
          {t('unsubscribe.invalid')}
        </p>
      ) : (
        <>
          <p className="text-[15px] leading-7 text-muted">{t('unsubscribe.text')}</p>
          <div>
            <Button onClick={() => void confirm()} disabled={state === 'busy'}>
              {t('unsubscribe.confirm')}
            </Button>
          </div>
          {state === 'failed' ? (
            <p role="alert" className="text-[13px] leading-5 text-danger">
              {t('unsubscribe.failed')}
            </p>
          ) : null}
        </>
      )}
    </article>
  );
}

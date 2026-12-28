import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { scenariosApi, type SiteForm } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { copyText } from '@/lib/clipboard';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { cardClass } from './styles';

/** Подключение формы сайта (docs/CORE_V3.md, раздел 7): адрес, шаги в Tilda, ссылка для «Спасибо». */
export function SiteFormCard({
  agentId,
  asks,
  onChange,
}: {
  agentId: string;
  /** Есть ли в сценарии вопросы клиенту: без чата задать их негде. */
  asks: boolean;
  /** Форма подключилась: перечитать, чего не хватает сценарию. */
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [form, setForm] = useState<SiteForm | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** Показывается один раз, в памяти страницы. */
  const [address, setAddress] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    const { forms } = await scenariosApi.forms();
    const mine = forms.filter((item) => item.agentId === agentId && item.status !== 'disabled');
    setForm(mine.find((item) => item.status === 'connected') ?? mine[0] ?? null);
    setLoaded(true);
  }, [agentId]);
  useEffect(() => {
    load().catch(setError);
  }, [load]);

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  };
  const issue = (name: string, request: () => ReturnType<typeof scenariosApi.createForm>) =>
    run(name, async () => {
      const issued = await request();
      setForm(issued.form);
      setAddress(issued.address);
    });

  return (
    <section aria-label={t('scenarios.form.title')} className={`${cardClass} mt-8`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[16px] font-medium text-text">{t('scenarios.form.title')}</h2>
        {form ? (
          <Badge tone={form.status === 'connected' ? 'success' : 'warning'}>
            {t(form.status === 'connected' ? 'scenarios.form.connected' : 'scenarios.form.waiting')}
          </Badge>
        ) : null}
      </div>
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect="/scenarios" />
        </div>
      ) : null}
      {loaded && !form ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('scenarios.form.lead')}</p>
          <Button
            size="sm"
            className="mt-3"
            loading={busy === 'create'}
            disabled={busy !== null}
            onClick={() => void issue('create', () => scenariosApi.createForm(agentId))}
          >
            {t('scenarios.form.create')}
          </Button>
        </>
      ) : null}
      {address ? (
        <div className="mt-3">
          <CopyLine label={t('scenarios.form.address')} value={address} />
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('scenarios.form.once')}</p>
        </div>
      ) : null}
      {form && (address || form.status === 'waiting') ? (
        <>
          <ol className="mt-3 flex list-decimal flex-col gap-1 pl-5 text-[14px] leading-6 text-text">
            <li>{t('scenarios.form.step1')}</li>
            <li>{t('scenarios.form.step2')}</li>
            <li>{t('scenarios.form.step3')}</li>
            <li>{t('scenarios.form.step4')}</li>
          </ol>
          <p className="mt-2 text-[13px] leading-5 text-muted">{t('scenarios.form.other')}</p>
        </>
      ) : null}
      {form && asks ? (
        form.continueUrl ? (
          <div className="mt-4">
            <p className="mb-2 text-[14px] leading-6 text-text">{t('scenarios.form.continue')}</p>
            <CopyLine label="Telegram" value={form.continueUrl} />
          </div>
        ) : (
          <p className="mt-4 text-[14px] leading-6 text-muted">{t('scenarios.form.noBot')}</p>
        )
      ) : null}
      {form ? (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {form.status === 'waiting' ? (
            <Button
              size="sm"
              variant="outline"
              loading={busy === 'check'}
              disabled={busy !== null}
              onClick={() =>
                void run('check', async () => {
                  await load();
                  await onChange();
                })
              }
            >
              {t('scenarios.form.check')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            loading={busy === 'rotate'}
            disabled={busy !== null}
            onClick={() => void issue('rotate', () => scenariosApi.rotateForm(form.id))}
          >
            {t('scenarios.form.rotate')}
          </Button>
          <span className="text-[13px] text-muted">{t('scenarios.form.rotateHint')}</span>
        </div>
      ) : null}
    </section>
  );
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        readOnly
        aria-label={label}
        value={value}
        onFocus={(event) => event.target.select()}
        className="h-11 min-w-0 flex-1 basis-60 rounded-xl border border-stroke bg-canvas px-3 text-[16px] text-text"
      />
      <Button
        size="sm"
        variant="outline"
        onClick={() => void copyText(value).then((done) => setCopied(done))}
      >
        {t(copied ? 'scenarios.form.copied' : 'scenarios.form.copy')}
      </Button>
    </div>
  );
}

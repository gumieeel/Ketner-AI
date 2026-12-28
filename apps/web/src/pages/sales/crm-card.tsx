import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import {
  CRM_STAGES,
  dealsApi,
  type CrmStage,
  type CrmStages,
  type CrmView,
} from '@/features/deals/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { CRM_NAMES, selectClass } from './format';

const PROBLEMS: Record<string, TranslationKey> = {
  disconnected: 'sales.crm.problem.disconnected',
  template_on: 'sales.crm.problem.template',
  payment_required: 'sales.crm.problem.unpaid',
  no_plan: 'sales.crm.problem.unpaid',
  forbidden: 'sales.crm.problem.forbidden',
  rejected: 'sales.crm.problem.rejected',
};

/** «Вести сделки и в CRM»: показывается, только когда CRM подключена. */
export function CrmCard() {
  const { t } = useTranslation();
  const [view, setView] = useState<CrmView | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    dealsApi.crm().then(
      (found) => {
        if (live) setView(found);
      },
      // CRM — дополнение к доске: её сбой доску не портит.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  if (!view?.crm) return null;
  const crm = CRM_NAMES[view.crm];
  const off = () => {
    setBusy(true);
    setError(null);
    dealsApi
      .saveCrm({ enabled: false })
      .then(setView, setError)
      .finally(() => setBusy(false));
  };
  return (
    <section
      aria-label={crm}
      className="mt-8 flex flex-col gap-2 rounded-2xl border border-stroke bg-surface px-4 py-3 sm:px-5"
    >
      <p className="text-[15px] font-medium text-text">
        {t(view.enabled ? 'sales.crm.on' : 'sales.crm.off', { crm })}
      </p>
      <p className="text-[13px] leading-5 text-muted">{t('sales.crm.about', { crm })}</p>
      {view.problem ? (
        <p role="status" className="text-[13px] leading-5 text-danger">
          {t(PROBLEMS[view.problem] ?? 'sales.crm.problem.other', { crm })}
        </p>
      ) : null}
      {error ? <ErrorNotice error={error} redirect="/sales" /> : null}
      <div className="mt-1 flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setOpen(true)}>
          {t(view.enabled ? 'sales.crm.stages' : 'sales.crm.setup')}
        </Button>
        {view.enabled ? (
          <Button size="sm" variant="ghost" loading={busy} onClick={off}>
            {t('sales.crm.disable')}
          </Button>
        ) : null}
      </div>
      {open ? (
        <CrmStagesWindow
          crm={crm}
          enabled={view.enabled}
          onClose={() => setOpen(false)}
          onSaved={(saved) => {
            setView(saved);
            setOpen(false);
          }}
        />
      ) : null}
    </section>
  );
}

/** Соответствие этапов: предложено по названиям, проверяет владелец. */
function CrmStagesWindow({
  crm,
  enabled,
  onClose,
  onSaved,
}: {
  crm: string;
  enabled: boolean;
  onClose: () => void;
  onSaved: (view: CrmView) => void;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<CrmStages | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    dealsApi.crmStages().then(
      (found) => {
        if (live) setData(found);
      },
      (caught: unknown) => {
        if (live) setError(caught);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const pipeline = data?.pipelines.find(({ id }) => id === data.pipelineId);
  const save = () => {
    if (!data) return;
    setBusy(true);
    setError(null);
    dealsApi
      .saveCrm({ enabled: true, pipelineId: data.pipelineId, stages: data.stages })
      .then(onSaved, (caught: unknown) => {
        setError(caught);
        setBusy(false);
      });
  };
  const choose = (id: number) => {
    const next = data?.pipelines.find((item) => item.id === id);
    if (!data || !next) return;
    setData({
      ...data,
      pipelineId: id,
      stages: next.suggested,
    });
  };
  const select = (stage: CrmStage) => (
    <label key={stage} className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium text-text">{t(`sales.stage.${stage}`)}</span>
      <select
        className={selectClass}
        value={data!.stages[stage]}
        onChange={(event) =>
          setData({ ...data!, stages: { ...data!.stages, [stage]: event.target.value } })
        }
      >
        {pipeline!.stages.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <Modal labelledBy="crm-title" onClose={onClose}>
      <ModalHeader titleId="crm-title" title={t('sales.crm.title', { crm })} onClose={onClose} />
      <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        {error ? <ErrorNotice error={error} redirect="/sales" /> : null}
        {pipeline && data ? (
          <>
            <p className="text-[14px] leading-6 text-muted">{t('sales.crm.check', { crm })}</p>
            {data.pipelines.length > 1 ? (
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] font-medium text-text">{t('sales.crm.pipeline')}</span>
                <select
                  className={selectClass}
                  value={data.pipelineId}
                  onChange={(event) => choose(Number(event.target.value))}
                >
                  {data.pipelines.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {CRM_STAGES.map(select)}
            <p className="text-[13px] leading-5 text-muted">{t('sales.crm.closed', { crm })}</p>
            <Button loading={busy} onClick={save}>
              {t(enabled ? 'sales.crm.save' : 'sales.crm.enable')}
            </Button>
          </>
        ) : error ? null : (
          <p className="flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('sales.crm.loading', { crm })}
          </p>
        )}
      </div>
    </Modal>
  );
}

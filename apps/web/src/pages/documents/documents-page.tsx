import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import {
  documentsApi,
  type BusinessCard,
  type DocumentTemplate,
  type TemplateList,
} from '@/features/documents/api';
import { isClosed } from '@/features/scenarios/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { Labelled } from '@/pages/money/entry-window';
import { areaClass } from '@/pages/sales/format';
import { PlanNote } from '@/pages/sales/plan-note';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { FilesSection } from './files-section';
import { OutgoingList } from './outgoing-list';
import { TemplateWindow } from './template-window';

/** «Документы» (docs/SKILLS_V4.md, 4.3): реквизиты и свои тексты договора, счёта и акта. */
export function DocumentsPage() {
  return (
    <BuilderGate>
      <Documents />
    </BuilderGate>
  );
}

function Documents() {
  const { t } = useTranslation();
  const [list, setList] = useState<TemplateList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<DocumentTemplate | null>(null);

  const load = useCallback(() => documentsApi.templates().then(setList, setError), []);
  useEffect(() => {
    void load();
  }, [load]);

  if (isClosed(error)) {
    return (
      <Page title={t('documents.title')}>
        <p className="t-lead mt-4">{t('documents.closed')}</p>
      </Page>
    );
  }
  return (
    <Page title={t('documents.title')}>
      <p className="mt-3 text-[15px] leading-6 text-muted">{t('documents.lead')}</p>
      <PlanNote about="skill" />
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/documents" />
        </div>
      ) : null}
      {!list ? (
        error ? null : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )
      ) : (
        <>
          <OutgoingList />
          <BusinessForm card={list.business} onSaved={setList} />
          <section aria-labelledby="templates-title" className="mt-10">
            <h2 id="templates-title" className="text-[17px] font-medium text-text">
              {t('documents.templates')}
            </h2>
            <p className="mt-1 text-[14px] leading-6 text-muted">{t('documents.templates.lead')}</p>
            <ul className="mt-4 flex flex-col gap-2">
              {list.templates.map((template) => (
                <li
                  key={template.kind}
                  className="flex items-center justify-between gap-3 rounded-xl border border-stroke bg-surface px-4 py-3"
                >
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-[15px] text-text">
                      {t(`papers.kind.${template.kind}`)}
                    </span>
                    <span className="text-[13px] leading-5 text-muted">
                      {t(
                        template.body !== null
                          ? 'documents.own'
                          : template.kind === 'contract'
                            ? 'documents.none'
                            : 'documents.standard',
                      )}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`${t(template.body === null ? 'documents.add' : 'documents.change')}: ${t(`papers.kind.${template.kind}`)}`}
                    onClick={() => setOpen(template)}
                  >
                    {t(template.body === null ? 'documents.add' : 'documents.change')}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
          <p className="mt-6 text-[13px] leading-5 text-muted">{t('documents.note')}</p>
          <FilesSection />
        </>
      )}
      {open && list ? (
        <TemplateWindow
          key={open.kind}
          template={open}
          ownFields={list.ownFields}
          onClose={() => setOpen(null)}
          onSaved={(next) => {
            setList(next);
            setOpen(null);
          }}
        />
      ) : null}
    </Page>
  );
}

function BusinessForm({
  card,
  onSaved,
}: {
  card: BusinessCard | null;
  onSaved: (list: TemplateList) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(card?.name ?? '');
  const [details, setDetails] = useState(card?.details ?? '');
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState<unknown>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setState('busy');
    setError(null);
    documentsApi.business({ name: name.trim(), details: details.trim() }).then(
      (list) => {
        onSaved(list);
        setState('done');
      },
      (caught: unknown) => {
        setError(caught);
        setState('idle');
      },
    );
  };
  return (
    <form
      onSubmit={submit}
      aria-label={t('documents.business')}
      className="mt-8 flex flex-col gap-4 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <h2 className="text-[17px] font-medium text-text">{t('documents.business')}</h2>
      <Labelled label={t('documents.business.name')}>
        <Input
          value={name}
          maxLength={120}
          onChange={(event) => {
            setName(event.target.value);
            setState('idle');
          }}
        />
      </Labelled>
      <Labelled label={t('documents.business.details')}>
        <textarea
          className={areaClass}
          rows={4}
          maxLength={500}
          value={details}
          placeholder={t('documents.business.example')}
          onChange={(event) => {
            setDetails(event.target.value);
            setState('idle');
          }}
        />
      </Labelled>
      {error ? <ErrorNotice error={error} redirect="/documents" /> : null}
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" loading={state === 'busy'} disabled={!name.trim()}>
          {t('money.save')}
        </Button>
        <span role="status" className="text-[14px] text-muted">
          {state === 'done' ? t('documents.saved') : ''}
        </span>
      </div>
    </form>
  );
}

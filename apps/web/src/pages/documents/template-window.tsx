import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Modal, ModalHeader } from '@/components/ui/modal';
import {
  documentsApi,
  fieldNames,
  withFields,
  type DocumentTemplate,
  type FoundField,
  type TemplateList,
} from '@/features/documents/api';
import { extractDocument } from '@/features/study/extract';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { Labelled } from '@/pages/money/entry-window';
import { areaClass } from '@/pages/sales/format';

const TEXT_MAX = 60_000;
type Problem = 'type' | 'scan' | 'locked' | 'open' | 'long';
/** Места, которые предложил ИИ, пока владелец не правил текст сам. */
interface Offered {
  text: string;
  found: FoundField[];
}

/** Свой текст документа: вставить или загрузить, найти поля, проверить и сохранить. */
export function TemplateWindow({
  template,
  ownFields,
  onClose,
  onSaved,
}: {
  template: DocumentTemplate;
  ownFields: string[];
  onClose: () => void;
  onSaved: (list: TemplateList) => void;
}) {
  const { t } = useTranslation();
  const file = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [body, setBody] = useState((template.body ?? '').replace('{{lines}}', '{{позиции}}'));
  const [offered, setOffered] = useState<Offered | null>(null);
  const [state, setState] = useState<'idle' | 'reading' | 'finding' | 'saving'>('idle');
  const [note, setNote] = useState<'nothing' | 'cut' | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [error, setError] = useState<unknown>(null);
  const busy = state !== 'idle';
  const long = body.length > TEXT_MAX;

  const write = (text: string) => {
    setBody(text);
    setOffered(null);
    setNote(null);
  };
  const begin = (next: typeof state) => {
    setState(next);
    setProblem(null);
    setError(null);
    setNote(null);
  };
  const upload = async (picked: File) => {
    begin('reading');
    const name = String;
    const result = await extractDocument(picked, { page: name, slide: name, part: name }).catch(
      () => ({ ok: false, reason: 'unreadable' }) as const,
    );
    setState('idle');
    if (result.ok) {
      write(result.document.sections.map(({ text }) => text).join('\n'));
      return;
    }
    setProblem(
      (
        {
          unsupported: 'type',
          file_too_big: 'long',
          too_many_pages: 'long',
          no_text: 'scan',
          encrypted: 'locked',
          unreadable: 'open',
        } as const
      )[result.reason],
    );
  };
  const find = async () => {
    begin('finding');
    try {
      const { text, found, cut } = await documentsApi.find(body);
      setBody(withFields(text, found));
      setOffered(found.length > 0 ? { text, found } : null);
      setNote(cut ? 'cut' : found.length === 0 ? 'nothing' : null);
    } catch (caught) {
      setError(caught);
    } finally {
      setState('idle');
    }
  };
  const undo = (field: FoundField) => {
    if (!offered) return;
    const found = offered.found.filter((item) => item !== field);
    setOffered(found.length > 0 ? { ...offered, found } : null);
    setBody(withFields(offered.text, found));
  };
  const insert = (name: string) => {
    const at = area.current;
    const from = at?.selectionStart ?? body.length;
    const mark = `{{${name}}}`;
    write(body.slice(0, from) + mark + body.slice(at?.selectionEnd ?? from));
    at?.focus();
  };
  const save = (request: () => Promise<TemplateList>) => {
    begin('saving');
    request().then(onSaved, (caught: unknown) => {
      setError(caught);
      setState('idle');
    });
  };
  const used = fieldNames(body);
  // Срок оплаты Ketner считает только у счёта.
  const asked = used.filter(
    (name) =>
      !ownFields.includes(name.toLowerCase()) ||
      (name.toLowerCase() === 'срок' && template.kind !== 'invoice'),
  );

  return (
    <Modal labelledBy="template-title" onClose={onClose}>
      <ModalHeader
        titleId="template-title"
        title={t(`papers.kind.${template.kind}`)}
        onClose={onClose}
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save(() => documentsApi.save(template.kind, body));
        }}
        className="flex flex-col gap-4 overflow-y-auto px-5 py-4"
      >
        <p className="text-[14px] leading-6 text-muted">{t('documents.how')}</p>
        <input
          ref={file}
          type="file"
          accept=".docx,.pdf,.txt"
          aria-label={t('papers.file')}
          className="hidden"
          onChange={(event) => {
            const [picked] = event.target.files ?? [];
            // Тот же файл можно выбрать ещё раз.
            event.target.value = '';
            if (picked) void upload(picked);
          }}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            loading={state === 'reading'}
            disabled={busy}
            onClick={() => file.current?.click()}
          >
            {t('documents.upload')}
          </Button>
          <span className="text-[13px] leading-5 text-muted">{t('documents.upload.hint')}</span>
        </div>
        {problem ? (
          <p role="alert" className="text-[14px] leading-6 text-danger">
            {t(`documents.problem.${problem}`)}
          </p>
        ) : null}
        <Labelled label={t('documents.text')}>
          <textarea
            ref={area}
            className={areaClass}
            rows={12}
            value={body}
            disabled={busy}
            aria-invalid={long}
            onChange={(event) => write(event.target.value)}
          />
        </Labelled>
        {long ? (
          <p role="alert" className="-mt-2 text-[13px] text-danger">
            {t('documents.problem.long')}
          </p>
        ) : null}
        <div className="flex flex-col items-start gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            loading={state === 'finding'}
            disabled={busy || long || !body.trim()}
            onClick={() => void find()}
          >
            {t('documents.find')}
          </Button>
          <p role="status" className="text-[13px] leading-5 text-muted">
            {note ? t(`documents.find.${note}`) : ''}
          </p>
        </div>
        {offered ? (
          <section aria-labelledby="offered-title">
            <h3 id="offered-title" className="text-[14px] font-medium text-text">
              {t('documents.found')}
            </h3>
            <ul className="mt-2 flex flex-col gap-2">
              {offered.found.map((field) => {
                const was = offered.text.slice(field.from, field.to);
                return (
                  <li
                    key={field.from}
                    className="flex items-center justify-between gap-3 rounded-lg border border-stroke px-3 py-2 text-[14px] leading-5"
                  >
                    <span className="min-w-0 break-words">
                      <span className="text-muted line-through">
                        {was.replace(/_{4,}/gu, '____')}
                      </span>{' '}
                      → <span className="text-text">{field.field}</span>
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={`${t('documents.undo')}: ${field.field}`}
                      onClick={() => undo(field)}
                    >
                      {t('documents.undo')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
        <section aria-labelledby="insert-title">
          <h3 id="insert-title" className="text-[14px] font-medium text-text">
            {t('documents.insert')}
          </h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {ownFields.map((name) => (
              <button
                key={name}
                type="button"
                disabled={busy}
                onClick={() => insert(name)}
                className="min-h-11 rounded-full border border-stroke px-4 text-[14px] text-text hover:border-stroke-strong"
              >
                {name}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[13px] leading-5 break-words text-muted">
            {asked.length > 0
              ? t('documents.asked', { fields: asked.join(', ') })
              : t('documents.custom')}
          </p>
        </section>
        {error ? <ErrorNotice error={error} redirect="/documents" /> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            loading={state === 'saving'}
            disabled={busy || long || !body.trim()}
          >
            {t('money.save')}
          </Button>
          {template.body !== null ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => save(() => documentsApi.drop(template.kind))}
            >
              {t(template.kind === 'contract' ? 'money.remove' : 'documents.reset')}
            </Button>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  ApiError,
  clearNotionReturn,
  notionApi,
  notionDatabaseUrl,
  readNotionReturn,
  type NotionDatabase,
  type NotionLeadFields,
  type NotionStatus,
  type NotionTemplate,
} from '@/features/notion/api';
import { FIELD_SPECS, guessNotionFields, type FieldKey } from '@/features/notion/fields';
import { useTranslation, type TranslationKey } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';

/**
 * Шаблон «Заявка → Notion» у агента (docs/N8N_TEMPLATES.md, шаг 5c): подключение Notion (одно на
 * аккаунт), база и свойства для этого агента, поломки и «Дописать пропущенные».
 *
 * Закрыто для аккаунта (503 `feature_unavailable`: переключатель, пилот, таблицы 0018, настройки
 * Notion и n8n) — карточки нет. Закрыто, а Notion ещё подключён (`available: false`, раздел 12) —
 * карточка только предупреждает и даёт отключить Notion. Возврат от Notion приходит фрагментом адреса
 * (`#notion_code=…&notion_state=…`): код подтверждается здесь, в той же сессии, и сразу убирается.
 */
export function NotionTemplateCard({
  solutionId,
  onChange,
  onAvailable,
}: {
  solutionId: string;
  /** Что-то поменялось (подключение, шаблон, повторы) — обновить отметки у заявок. */
  onChange: () => void;
  /** Открыт ли Notion для аккаунта (сервер ответил не 503). */
  onAvailable: (available: boolean) => void;
}) {
  const { t, language } = useTranslation();
  const [status, setStatus] = useState<NotionStatus | null>(null);
  const [template, setTemplate] = useState<NotionTemplate | null>(null);
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [closed, setClosed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const handledReturn = useRef(false);

  const fail = useCallback(
    (error: unknown) => {
      setMessage({
        tone: 'error',
        text: error instanceof ApiError && error.message ? error.message : t('notion.error'),
      });
    },
    [t],
  );

  const load = useCallback(async () => {
    let next: NotionStatus;
    try {
      next = await notionApi.status();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'feature_unavailable') {
        setClosed(true);
        onAvailable(false);
        return;
      }
      fail(error);
      return;
    }
    setStatus(next);
    // Выключено, но подключено: отметок у заявок нет (их адреса закрыты), шаблон не загружается.
    onAvailable(next.available !== false);
    if (
      next.available === false ||
      (next.status !== 'connected' && next.status !== 'reconnect_required')
    ) {
      setTemplate(null);
      setPending(0);
      return;
    }
    try {
      const [templates, deliveries] = await Promise.all([
        notionApi.templates(solutionId),
        notionApi.deliveries([]),
      ]);
      setTemplate(templates[0] ?? null);
      setPending(deliveries.pending);
    } catch (error) {
      fail(error);
    }
  }, [fail, onAvailable, solutionId]);

  useEffect(() => {
    if (handledReturn.current) return;
    handledReturn.current = true;
    const returned = readNotionReturn(window.location.hash);
    if (!returned) {
      void load();
      return;
    }
    clearNotionReturn();
    if ('error' in returned) {
      setMessage({
        tone: 'error',
        text: returned.error === 'denied' ? t('notion.denied') : t('notion.error'),
      });
      void load();
      return;
    }
    setBusy(true);
    notionApi
      .confirm(returned.code, returned.state)
      .then((next) => {
        setStatus(next);
        setMessage({ tone: 'ok', text: t('notion.connectedNotice') });
        onChange();
      }, fail)
      .finally(() => {
        setBusy(false);
        void load();
      });
  }, [fail, load, onChange, t]);

  const run = async (
    action: () => Promise<unknown>,
    notice?: string,
    options: { reload?: boolean } = {},
  ) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (notice) setMessage({ tone: 'ok', text: notice });
      onChange();
      if (options.reload !== false) await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const { url } = await notionApi.start(window.location.href.split('#')[0]!);
      window.location.assign(url);
    } catch (error) {
      fail(error);
      setBusy(false);
    }
  };

  const switchedOff = status?.available === false;
  const state = switchedOff ? null : (status?.status ?? null);
  const tier = status?.tier ?? null;
  const tierBlocksConnect = Boolean(
    tier && (!tier.active || tier.servicesUsed >= tier.servicesLimit),
  );
  const tierInactive = Boolean(tier && !tier.active);
  const tierLink = (
    <Link to="/pricing" className="text-accent underline-offset-4 hover:underline">
      {t('notion.tierLink')}
    </Link>
  );
  if (closed || (status === null && !message && !busy)) return null;

  const disconnectBlock = confirmDisconnect ? (
    <div className="mt-3 rounded-lg border border-stroke px-4 py-3" data-testid="notion-confirm">
      <p className="text-[14px] leading-6 text-text">{t('notion.disconnectConfirm')}</p>
      <div className="mt-2 flex flex-wrap gap-3">
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => {
            setConfirmDisconnect(false);
            if (switchedOff) {
              // После отключения раздел для аккаунта закрыт (503): карточку не перечитываем, чтобы
              // владелец увидел итог.
              void run(
                async () => setStatus(await notionApi.disconnect()),
                t('notion.disconnected'),
                {
                  reload: false,
                },
              );
              return;
            }
            void run(() => notionApi.disconnect(), t('notion.disconnected'));
          }}
        >
          {t('notion.disconnect')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmDisconnect(false)}>
          {t('notion.cancel')}
        </Button>
      </div>
    </div>
  ) : (
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDisconnect(true)}>
      {t('notion.disconnect')}
    </Button>
  );

  return (
    <div className="mt-4 rounded-xl border border-stroke px-5 py-4" data-testid="notion-card">
      <p className="text-[15px] font-medium text-text">{t('notion.title')}</p>
      {status === null && !message ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}

      {switchedOff && status?.connected ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">
            {status.workspace
              ? t('notion.switchedOffAs', { workspace: status.workspace })
              : t('notion.switchedOff')}
          </p>
          <div className="mt-2 flex flex-wrap gap-3">{disconnectBlock}</div>
        </div>
      ) : null}

      {status && !switchedOff && (state === null || state === 'disconnected') ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('notion.offer')}</p>
          {tierBlocksConnect && tier ? (
            <p className="mt-2 text-[14px] leading-6 text-text" data-testid="notion-tier">
              {!tier.active
                ? t('notion.tierRequired')
                : t('notion.tierFull', {
                    used: String(tier.servicesUsed),
                    limit: String(tier.servicesLimit),
                    tier: tier.name ?? '',
                  })}{' '}
              {tierLink}
            </p>
          ) : null}
          <Button
            className="mt-3"
            size="sm"
            disabled={busy || tierBlocksConnect}
            onClick={() => void connect()}
          >
            {t('notion.connect')}
          </Button>
        </>
      ) : null}

      {state === 'reconnect_required' ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">{t('notion.revoked')}</p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Button size="sm" disabled={busy} onClick={() => void connect()}>
              {t('notion.reconnect')}
            </Button>
            {disconnectBlock}
          </div>
        </div>
      ) : null}

      {state === 'connected' ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">
            {status?.workspace
              ? t('notion.connectedAs', { workspace: status.workspace })
              : t('notion.connected')}
          </p>
          {tierInactive ? (
            <div
              role="status"
              className="mt-2 rounded-lg bg-warning-soft px-4 py-3"
              data-testid="notion-tier"
            >
              <p className="text-[14px] leading-6 text-text">
                {t('notion.tierInactive')} {tierLink}
              </p>
            </div>
          ) : null}
          {editing ? (
            <NotionFieldsForm
              initial={template?.fields ?? null}
              busy={busy}
              onReconnect={() => void connect()}
              onCancel={() => setEditing(false)}
              onSave={(fields, databaseTitle) =>
                run(
                  async () => {
                    await notionApi.enable(solutionId, fields);
                    setEditing(false);
                  },
                  t('notion.template.saved', { database: databaseTitle }),
                )
              }
            />
          ) : (
            <TemplateState
              template={template}
              pending={tierInactive ? 0 : pending}
              busy={busy}
              onEdit={() => {
                setMessage(null);
                setEditing(true);
              }}
              onDisable={() =>
                template
                  ? void run(() => notionApi.disable(template.id), t('notion.template.disabled'))
                  : undefined
              }
              onBackfill={() =>
                void run(async () => {
                  const { retried } = await notionApi.backfill();
                  setMessage({
                    tone: 'ok',
                    text: t('notion.backfillDone', { count: String(retried) }),
                  });
                })
              }
              language={language}
            />
          )}
          {!editing ? <div className="mt-3">{disconnectBlock}</div> : null}
        </>
      ) : null}

      {message ? (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={
            message.tone === 'error'
              ? 'mt-3 text-[14px] leading-6 text-danger'
              : 'mt-3 text-[14px] leading-6 text-success'
          }
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}

/** Причина поломки шаблона понятными словами. */
const ATTENTION_TEXT: Record<string, TranslationKey> = {
  database_missing: 'notion.attention.databaseMissing',
  fields_rejected: 'notion.attention.fieldsRejected',
  fields_invalid: 'notion.attention.fieldsRejected',
};

/** Последний сбой отправки (код шаблона) понятными словами. */
const ERROR_TEXT: Record<string, TranslationKey> = {
  database_missing: 'notion.reason.databaseMissing',
  fields_rejected: 'notion.reason.fieldsRejected',
  fields_invalid: 'notion.reason.fieldsRejected',
  reconnect_required: 'notion.reason.noAccess',
  unauthorized: 'notion.reason.noAccess',
  auth: 'notion.reason.noAccess',
  rate_limit: 'notion.reason.notionBusy',
  provider_5xx: 'notion.reason.notionBusy',
};

function TemplateState({
  template,
  pending,
  busy,
  onEdit,
  onDisable,
  onBackfill,
  language,
}: {
  template: NotionTemplate | null;
  pending: number;
  busy: boolean;
  onEdit: () => void;
  onDisable: () => void;
  onBackfill: () => void;
  language: 'ru' | 'en';
}) {
  const { t } = useTranslation();
  const backfill =
    pending > 0 ? (
      <Button size="sm" variant="secondary" disabled={busy} onClick={onBackfill}>
        {t('notion.backfill', { count: String(pending) })}
      </Button>
    ) : null;

  if (!template) {
    return (
      <>
        <p className="mt-3 text-[14px] leading-6 text-text">{t('notion.template.off')}</p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Button size="sm" disabled={busy} onClick={onEdit}>
            {t('notion.template.choose')}
          </Button>
          {backfill}
        </div>
      </>
    );
  }

  const databaseLink = (
    <a
      href={notionDatabaseUrl(template.fields.databaseId)}
      target="_blank"
      rel="noreferrer noopener"
      className="text-[14px] font-medium text-accent underline-offset-4 hover:underline"
    >
      {t('notion.template.open')}
    </a>
  );

  if (template.status !== 'active') {
    const key = ATTENTION_TEXT[template.lastErrorCode ?? ''] ?? 'notion.attention.broken';
    const choose = key !== 'notion.attention.broken';
    return (
      <div role="alert" className="mt-3 rounded-lg bg-warning-soft px-4 py-3">
        <p className="text-[14px] leading-6 text-text">{t(key)}</p>
        <p className="mt-1 text-[13px] leading-5 text-muted">{t('notion.attention.kept')}</p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          {choose ? (
            <Button size="sm" disabled={busy} onClick={onEdit}>
              {key === 'notion.attention.databaseMissing'
                ? t('notion.template.chooseAgain')
                : t('notion.template.checkFields')}
            </Button>
          ) : null}
          {databaseLink}
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDisable}>
            {t('notion.template.disable')}
          </Button>
        </div>
      </div>
    );
  }

  const lastFailure =
    template.lastErrorCode &&
    template.lastErrorAt &&
    (!template.lastOkAt || template.lastErrorAt > template.lastOkAt)
      ? {
          at: template.lastErrorAt,
          reason: t(ERROR_TEXT[template.lastErrorCode] ?? 'notion.reason.other'),
        }
      : null;
  return (
    <>
      <p className="mt-3 text-[14px] leading-6 text-text">{t('notion.template.on')}</p>
      <p className="mt-1 text-[13px] leading-5 text-muted" data-testid="notion-last-ok">
        {template.lastOkAt
          ? t('notion.template.lastOk', { date: formatDateTime(template.lastOkAt, language) })
          : t('notion.template.noneYet')}
      </p>
      {lastFailure ? (
        <p className="mt-1 text-[13px] leading-5 text-danger" data-testid="notion-last-error">
          {t('notion.template.lastError', {
            date: formatDateTime(lastFailure.at, language),
            reason: lastFailure.reason,
          })}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {databaseLink}
        {backfill}
        <Button size="sm" variant="secondary" disabled={busy} onClick={onEdit}>
          {t('notion.template.edit')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDisable}>
          {t('notion.template.disable')}
        </Button>
      </div>
    </>
  );
}

function NotionFieldsForm({
  initial,
  busy,
  onReconnect,
  onCancel,
  onSave,
}: {
  initial: NotionLeadFields | null;
  busy: boolean;
  onReconnect: () => void;
  onCancel: () => void;
  onSave: (fields: NotionLeadFields, databaseTitle: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [databases, setDatabases] = useState<NotionDatabase[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [databaseId, setDatabaseId] = useState(initial?.databaseId ?? '');
  const [fields, setFields] = useState<Partial<Record<FieldKey, string>>>(() => {
    const result: Partial<Record<FieldKey, string>> = {};
    for (const spec of FIELD_SPECS) {
      const value = initial?.[spec.key];
      if (value) result[spec.key] = value;
    }
    return result;
  });
  const [problem, setProblem] = useState<string | null>(null);

  // Обновление списка не убирает форму: прежний список виден, пока не придёт новый.
  const loadDatabases = useCallback(async () => {
    setLoadError(null);
    try {
      setDatabases(await notionApi.databases());
    } catch (error) {
      setDatabases((current) => current ?? []);
      setLoadError(
        error instanceof ApiError && error.message ? error.message : t('notion.form.loadFailed'),
      );
    }
  }, [t]);

  useEffect(() => {
    void loadDatabases();
  }, [loadDatabases]);

  const sameId = (a: string, b: string) =>
    a.replace(/-/g, '').toLowerCase() === b.replace(/-/g, '').toLowerCase();
  const database = databases?.find((item) => databaseId && sameId(item.id, databaseId)) ?? null;
  const pickDatabase = (id: string) => {
    setDatabaseId(id);
    setProblem(null);
    const next = databases?.find((item) => item.id === id);
    setFields(next ? guessNotionFields(next) : {});
  };

  const submit = async () => {
    if (!database) {
      setProblem(t('notion.form.chooseDatabase'));
      return;
    }
    const chosen: Partial<NotionLeadFields> = { databaseId: database.id };
    for (const spec of FIELD_SPECS) {
      const value = fields[spec.key];
      if (value && database.properties[value] === spec.type) chosen[spec.key] = value;
      else if (spec.required) {
        setProblem(t(`notion.form.required.${spec.key}` as TranslationKey));
        return;
      }
    }
    const names = FIELD_SPECS.map((spec) => chosen[spec.key]).filter(Boolean);
    if (new Set(names).size !== names.length) {
      setProblem(t('notion.form.duplicate'));
      return;
    }
    setProblem(null);
    await onSave(chosen as NotionLeadFields, database.title || t('notion.form.untitled'));
  };

  const selectClass =
    'mt-1 h-11 w-full max-w-sm rounded-xl border border-stroke bg-surface px-3 text-[16px] text-text focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40';

  return (
    <div className="mt-3 rounded-lg border border-stroke px-4 py-3" data-testid="notion-form">
      {databases === null ? <Spinner /> : null}
      {loadError ? (
        <p role="alert" className="text-[14px] leading-6 text-danger">
          {loadError}
        </p>
      ) : null}
      {databases?.length === 0 && !loadError ? (
        <p className="text-[14px] leading-6 text-text">{t('notion.form.noDatabases')}</p>
      ) : null}
      {databases === null ? null : databases.length === 0 ? (
        <div className="mt-2 flex flex-wrap gap-3">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void loadDatabases()}
          >
            {t('notion.form.refresh')}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={onReconnect}>
            {t('notion.form.addPages')}
          </Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t('notion.cancel')}
          </Button>
        </div>
      ) : (
        <>
          <label htmlFor={`${formId}-db`} className="block text-[14px] font-medium text-text">
            {t('notion.form.database')}
          </label>
          <select
            id={`${formId}-db`}
            value={database?.id ?? ''}
            onChange={(event) => pickDatabase(event.target.value)}
            className={selectClass}
          >
            <option value="">{t('notion.form.databasePlaceholder')}</option>
            {databases.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title || t('notion.form.untitled')}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[13px] leading-5 text-muted">
            {t('notion.form.databaseHint')}{' '}
            <button
              type="button"
              className="text-accent underline-offset-4 hover:underline"
              onClick={() => void loadDatabases()}
            >
              {t('notion.form.refresh')}
            </button>
          </p>

          {database ? (
            <div className="mt-3 flex flex-col gap-3">
              {FIELD_SPECS.map((spec) => {
                const options = Object.keys(database.properties).filter(
                  (name) => database.properties[name] === spec.type,
                );
                const id = `${formId}-${spec.key}`;
                return (
                  <div key={spec.key}>
                    <label htmlFor={id} className="block text-[14px] font-medium text-text">
                      {t(`notion.form.field.${spec.key}` as TranslationKey)}
                    </label>
                    <select
                      id={id}
                      value={fields[spec.key] ?? ''}
                      onChange={(event) => {
                        setProblem(null);
                        setFields((current) => {
                          const next = { ...current };
                          if (event.target.value) next[spec.key] = event.target.value;
                          else delete next[spec.key];
                          return next;
                        });
                      }}
                      className={selectClass}
                    >
                      <option value="">
                        {spec.required ? t('notion.form.pick') : t('notion.form.skip')}
                      </option>
                      {options.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-[13px] leading-5 text-muted">
                      {options.length === 0 && spec.type !== 'title'
                        ? t(
                            spec.type === 'url'
                              ? 'notion.form.noUrlProperty'
                              : 'notion.form.noTextProperty',
                          )
                        : t(`notion.form.hint.${spec.key}` as TranslationKey)}
                    </p>
                  </div>
                );
              })}
            </div>
          ) : null}

          {problem ? (
            <p role="alert" className="mt-3 text-[14px] leading-6 text-danger">
              {problem}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-3">
            <Button size="sm" disabled={busy || !database} onClick={() => void submit()}>
              {initial ? t('notion.form.save') : t('notion.form.enable')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
              {t('notion.cancel')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  ApiError,
  CALENDAR_DELAYS,
  CALENDAR_DURATIONS,
  CALENDAR_TEMPLATE_ID,
  GMAIL_DAILY_LIMIT,
  GMAIL_TEMPLATE_ID,
  GOOGLE_CALENDAR_URL,
  clearGoogleTemplatesReturn,
  googleTemplatesApi,
  readGoogleTemplatesReturn,
  type CalendarFields,
  type CalendarTemplate,
  type GmailFields,
  type GmailPreview,
  type GoogleTemplatesStatus,
} from '@/features/google-templates/api';
import { useTranslation, type Translator } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';

/** Смещение из списка — его можно сохранить; у копий до списка в минутах бывает другое. */
function listedDelay(minutes: number): boolean {
  return (CALENDAR_DELAYS as readonly number[]).includes(minutes);
}

/** Смещение копии: `delayMinutes`, у копий до списка в минутах — `delayHours` (1–48 ч). */
function storedDelay(fields: Record<string, string> | undefined): number {
  const minutes = Number(fields?.delayMinutes);
  if (fields?.delayMinutes !== undefined && listedDelay(minutes)) return minutes;
  const hours = Number(fields?.delayHours);
  if (fields?.delayHours !== undefined && Number.isInteger(hours) && hours >= 1 && hours <= 48) {
    return hours * 60;
  }
  return 120;
}

function fieldsOf(template: CalendarTemplate | null): CalendarFields {
  const duration = Number(template?.fields.durationMinutes ?? 30);
  return {
    delayMinutes: storedDelay(template?.fields),
    durationMinutes: CALENDAR_DURATIONS.find((value) => value === duration) ?? 30,
  };
}

type Translate = Translator['t'];

function delayLabel(t: Translate, minutes: number): string {
  if (minutes === 0) return t('googleTemplates.calendar.now');
  if (minutes === 1440) return t('googleTemplates.calendar.oneDay');
  if (minutes === 2880) return t('googleTemplates.calendar.twoDays');
  if (minutes < 60) return t('googleTemplates.calendar.minutes', { minutes: String(minutes) });
  return t('googleTemplates.calendar.hours', { hours: String(minutes / 60) });
}

function gmailFieldsOf(template: CalendarTemplate | null): GmailFields {
  return {
    variant: template?.fields.variant === 'detailed' ? 'detailed' : 'short',
    signature: template?.fields.signature ?? '',
  };
}

function sameLocalDay(iso: string | null): boolean {
  if (!iso) return false;
  const at = new Date(iso);
  const now = new Date();
  return (
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate()
  );
}

/**
 * «Подтверждение клиенту из Gmail» у агента (docs/N8N_GOOGLE_TEMPLATES.md, 2 и 4; шаг 7b-3): вариант
 * текста и подпись → точный текст письма → «Включить и отправлять это письмо» — одобрение этого
 * текста. Сменили текст или подпись — письмо показывается и одобряется заново.
 */
function GmailBlock({
  solutionId,
  template,
  busy,
  run,
  onError,
  slotNotice,
}: {
  solutionId: string;
  template: CalendarTemplate | null;
  busy: boolean;
  run: (action: () => Promise<unknown>, notice?: string) => Promise<void>;
  onError: (error: unknown) => void;
  /** Нет места тарифа для первого шаблона Google: подсказка вместо «Включить». */
  slotNotice: ReactNode;
}) {
  const { t, language } = useTranslation();
  const lang = language === 'en' ? 'en' : 'ru';
  const approvedAt = template?.fields.approvedAt ?? null;
  const saved = gmailFieldsOf(template);
  const [fields, setFields] = useState<GmailFields>(saved);
  const [preview, setPreview] = useState<GmailPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const variantId = useId();
  const signatureId = useId();

  // Новое одобрение или другой шаблон — поля с сервера, показ заново. Сброс — при рендере, а не в
  // useEffect: эффект после монтирования мог выполниться уже после первой правки владельца (под
  // нагрузкой React откладывает пассивные эффекты) и откатить её — выбранный вариант терялся.
  const resetKey = `${template?.id ?? ''}|${approvedAt ?? ''}`;
  const [shownFor, setShownFor] = useState(resetKey);
  if (shownFor !== resetKey) {
    setShownFor(resetKey);
    setFields(saved);
    setPreview(null);
  }

  const changed = fields.variant !== saved.variant || fields.signature !== saved.signature;
  const change = (next: GmailFields) => {
    setFields(next);
    setPreview(null);
  };
  const show = async () => {
    setLoading(true);
    try {
      setPreview(await googleTemplatesApi.previewGmail(solutionId, fields, lang));
    } catch (error) {
      onError(error);
    } finally {
      setLoading(false);
    }
  };
  const limited =
    template?.lastErrorCode === 'daily_limit' && sameLocalDay(template.lastErrorAt ?? null);

  return (
    <div className="mt-3 rounded-lg border border-stroke px-4 py-3" data-testid="gt-gmail">
      <p className="text-[14px] font-medium text-text">{t('googleTemplates.gmail.title')}</p>
      <p className="mt-1 text-[14px] leading-6 text-muted">{t('googleTemplates.gmail.about')}</p>
      <p className="mt-1 text-[13px] leading-5 text-subtle">
        {t('googleTemplates.gmail.limits', { limit: String(GMAIL_DAILY_LIMIT) })}
      </p>
      {limited ? (
        <p
          role="status"
          className="mt-2 rounded-lg bg-warning-soft px-4 py-3 text-[14px] text-text"
        >
          {t('googleTemplates.gmail.dailyLimit', { limit: String(GMAIL_DAILY_LIMIT) })}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-end gap-4">
        <label className="flex flex-col gap-1 text-[13px] text-muted" htmlFor={variantId}>
          {t('googleTemplates.gmail.variant')}
          <select
            id={variantId}
            className="rounded-lg border border-stroke bg-surface px-3 py-2 text-[14px] text-text"
            value={fields.variant}
            disabled={busy}
            onChange={(event) =>
              change({
                ...fields,
                variant: event.target.value === 'detailed' ? 'detailed' : 'short',
              })
            }
          >
            <option value="short">{t('googleTemplates.gmail.variant.short')}</option>
            <option value="detailed">{t('googleTemplates.gmail.variant.detailed')}</option>
          </select>
        </label>
        <label
          className="flex min-w-[220px] flex-1 flex-col gap-1 text-[13px] text-muted"
          htmlFor={signatureId}
        >
          {t('googleTemplates.gmail.signature')}
          <input
            id={signatureId}
            className="rounded-lg border border-stroke bg-surface px-3 py-2 text-[14px] text-text"
            value={fields.signature}
            maxLength={100}
            placeholder={t('googleTemplates.gmail.signaturePlaceholder')}
            disabled={busy}
            onChange={(event) => change({ ...fields, signature: event.target.value })}
          />
        </label>
      </div>
      {template && changed && !preview ? (
        <p className="mt-2 text-[13px] text-subtle">{t('googleTemplates.gmail.changed')}</p>
      ) : null}

      {preview ? (
        <div
          className="mt-3 rounded-lg border border-stroke bg-surface px-4 py-3"
          data-testid="gt-gmail-preview"
        >
          <p className="text-[13px] text-subtle">{t('googleTemplates.gmail.previewTitle')}</p>
          <p className="mt-2 text-[14px] font-medium text-text">
            {t('googleTemplates.gmail.subject', { subject: preview.subject })}
          </p>
          <p className="mt-2 whitespace-pre-wrap text-[14px] leading-6 text-text">{preview.body}</p>
          <Button
            className="mt-3"
            size="sm"
            disabled={busy || (!template && Boolean(slotNotice))}
            onClick={() =>
              void run(
                () => googleTemplatesApi.enableGmail(solutionId, fields, lang, preview.text),
                template ? t('googleTemplates.gmail.saved') : t('googleTemplates.gmail.enabled'),
              )
            }
          >
            {template ? t('googleTemplates.gmail.save') : t('googleTemplates.gmail.enable')}
          </Button>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {!preview && (!template || changed) ? (
          <Button size="sm" disabled={busy || loading} onClick={() => void show()}>
            {t('googleTemplates.gmail.preview')}
          </Button>
        ) : null}
        {template ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void run(
                () => googleTemplatesApi.disable(template.id),
                t('googleTemplates.gmail.disabled'),
              )
            }
          >
            {t('googleTemplates.gmail.disable')}
          </Button>
        ) : null}
      </div>
      {template ? null : slotNotice}
      {template?.lastOkAt ? (
        <p className="mt-2 text-[13px] text-subtle">
          {t('googleTemplates.gmail.lastOk', { at: formatDateTime(template.lastOkAt, language) })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * «Google Календарь и Gmail» в «Заявках» (docs/N8N_GOOGLE_TEMPLATES.md, 1.4 и 2): подключение Google
 * (одно на аккаунт) просит только Календарь; шаблоны «Заявка → Google Календарь» и «Подтверждение
 * клиенту из Gmail» у этого агента. Gmail — пилоту Gmail (`gmailAvailable`): кнопка «Разрешить
 * Gmail» просит у Google отдельное согласие на отправку писем; остальным — «появится чуть позже».
 *
 * Закрыто для аккаунта (503: пилот, настройки) — карточки нет. Закрыто, а Google подключён
 * (`available: false`) — только предупреждение и «Отключить Google». Возврат от Google приходит
 * фрагментом адреса (`#gt_code=…&gt_state=…`): код подтверждается здесь и сразу убирается.
 */
export function GoogleTemplatesCard({
  solutionId,
  onChange,
  onAvailable,
}: {
  solutionId: string;
  onChange: () => void;
  onAvailable: (available: boolean) => void;
}) {
  const { t, language } = useTranslation();
  const [status, setStatus] = useState<GoogleTemplatesStatus | null>(null);
  const [template, setTemplate] = useState<CalendarTemplate | null>(null);
  const [gmailTemplate, setGmailTemplate] = useState<CalendarTemplate | null>(null);
  const [fields, setFields] = useState<CalendarFields>(fieldsOf(null));
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const handledReturn = useRef(false);
  const hoursId = useId();
  const durationId = useId();

  const fail = useCallback(
    (error: unknown) => {
      setMessage({
        tone: 'error',
        text:
          error instanceof ApiError && error.message ? error.message : t('googleTemplates.error'),
      });
    },
    [t],
  );

  const load = useCallback(async () => {
    let next: GoogleTemplatesStatus;
    try {
      next = await googleTemplatesApi.status();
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
    onAvailable(next.available !== false);
    if (next.available === false || !next.connected) {
      setTemplate(null);
      setGmailTemplate(null);
      setPending(0);
      return;
    }
    try {
      const [templates, deliveries] = await Promise.all([
        googleTemplatesApi.templates(solutionId),
        googleTemplatesApi.deliveries([]),
      ]);
      const current = templates.find((item) => item.templateId === CALENDAR_TEMPLATE_ID) ?? null;
      setTemplate(current);
      setGmailTemplate(templates.find((item) => item.templateId === GMAIL_TEMPLATE_ID) ?? null);
      setFields(fieldsOf(current));
      setPending(deliveries.pending);
    } catch (error) {
      fail(error);
    }
  }, [fail, onAvailable, solutionId]);

  useEffect(() => {
    if (handledReturn.current) return;
    handledReturn.current = true;
    const returned = readGoogleTemplatesReturn(window.location.hash);
    if (!returned) {
      void load();
      return;
    }
    clearGoogleTemplatesReturn();
    if ('error' in returned) {
      setMessage({
        tone: 'error',
        text:
          returned.error === 'denied' ? t('googleTemplates.denied') : t('googleTemplates.error'),
      });
      void load();
      return;
    }
    setBusy(true);
    googleTemplatesApi
      .confirm(returned.code, returned.state)
      .then((next) => {
        setStatus(next);
        setMessage({
          tone: 'ok',
          text:
            next.granted === 'gmail'
              ? t('googleTemplates.gmailGrantedNotice')
              : t('googleTemplates.connectedNotice'),
        });
        onChange();
      }, fail)
      .finally(() => {
        setBusy(false);
        void load();
      });
  }, [fail, load, onChange, t]);

  const run = async (action: () => Promise<unknown>, notice?: string, reload = true) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (notice) setMessage({ tone: 'ok', text: notice });
      onChange();
      if (reload) await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const connect = async (options: { gmail?: boolean } = {}) => {
    setBusy(true);
    setMessage(null);
    try {
      const { url } = await googleTemplatesApi.start(window.location.href.split('#')[0]!, options);
      window.location.assign(url);
    } catch (error) {
      fail(error);
      setBusy(false);
    }
  };

  if (closed || (status === null && !message && !busy)) return null;

  const switchedOff = status?.available === false;
  const state = switchedOff ? null : (status?.status ?? null);
  const tier = status?.tier ?? null;
  // Подключение требует только тарифа: Google для записей места не занимает (AGENT_WORKER_V1, 13.6).
  // Место нужно первому шаблону Google, если аккаунт ещё не учтён.
  const tierBlocksConnect = Boolean(tier && !tier.active);
  const slotBlocksTemplate = Boolean(
    tier && tier.active && !tier.templatesCounted && tier.servicesUsed >= tier.servicesLimit,
  );
  const slotNotice =
    slotBlocksTemplate && tier ? (
      <p className="mt-2 text-[14px] leading-6 text-text" data-testid="gt-slot">
        {t('googleTemplates.slotFull', {
          used: String(tier.servicesUsed),
          limit: String(tier.servicesLimit),
          tier: tier.name ?? '',
        })}{' '}
        <Link to="/pricing" className="text-accent underline-offset-4 hover:underline">
          {t('googleTemplates.tierLink')}
        </Link>
      </p>
    ) : null;
  const calendarMissing =
    template?.status === 'needs_attention' && template.lastErrorCode === 'calendar_missing';
  const lang = language === 'en' ? 'en' : 'ru';
  const enable = (notice: string) =>
    run(() => googleTemplatesApi.enableCalendar(solutionId, fields, lang), notice);

  const disconnectBlock = confirmDisconnect ? (
    <div className="mt-3 rounded-lg border border-stroke px-4 py-3" data-testid="gt-confirm">
      <p className="text-[14px] leading-6 text-text">{t('googleTemplates.disconnectConfirm')}</p>
      <div className="mt-2 flex flex-wrap gap-3">
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => {
            setConfirmDisconnect(false);
            void run(
              async () => setStatus(await googleTemplatesApi.disconnect()),
              t('googleTemplates.disconnected'),
              !switchedOff,
            );
          }}
        >
          {t('googleTemplates.disconnect')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmDisconnect(false)}>
          {t('googleTemplates.cancel')}
        </Button>
      </div>
    </div>
  ) : (
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDisconnect(true)}>
      {t('googleTemplates.disconnect')}
    </Button>
  );

  return (
    <div className="mt-4 rounded-xl border border-stroke px-5 py-4" data-testid="gt-card">
      <p className="text-[15px] font-medium text-text">{t('googleTemplates.title')}</p>
      {status === null && !message ? (
        <p className="mt-2">
          <Spinner />
        </p>
      ) : null}

      {switchedOff && status?.connected ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">{t('googleTemplates.switchedOff')}</p>
          <div className="mt-2 flex flex-wrap gap-3">{disconnectBlock}</div>
        </div>
      ) : null}

      {status && !switchedOff && (state === null || state === 'disconnected') ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">{t('googleTemplates.offer')}</p>
          {tierBlocksConnect && tier ? (
            <p className="mt-2 text-[14px] leading-6 text-text" data-testid="gt-tier">
              {t('googleTemplates.tierRequired')}{' '}
              <Link to="/pricing" className="text-accent underline-offset-4 hover:underline">
                {t('googleTemplates.tierLink')}
              </Link>
            </p>
          ) : null}
          <Button
            className="mt-3"
            size="sm"
            disabled={busy || tierBlocksConnect}
            onClick={() => void connect()}
          >
            {t('googleTemplates.connect')}
          </Button>
        </>
      ) : null}

      {state === 'reconnect_required' ? (
        <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
          <p className="text-[14px] leading-6 text-text">{t('googleTemplates.revoked')}</p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Button size="sm" disabled={busy} onClick={() => void connect()}>
              {t('googleTemplates.reconnect')}
            </Button>
            {disconnectBlock}
          </div>
        </div>
      ) : null}

      {state === 'connected' && status ? (
        <>
          <p className="mt-1 text-[14px] leading-6 text-muted">
            {status.email
              ? t('googleTemplates.connectedAs', { email: status.email })
              : t('googleTemplates.connected')}
          </p>
          {!status.grants.calendar ? (
            <div role="status" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
              <p className="text-[14px] leading-6 text-text">{t('googleTemplates.noCalendar')}</p>
              <Button className="mt-2" size="sm" disabled={busy} onClick={() => void connect()}>
                {t('googleTemplates.reconnect')}
              </Button>
            </div>
          ) : null}

          {status.grants.calendar ? (
            <div
              className="mt-3 rounded-lg border border-stroke px-4 py-3"
              data-testid="gt-calendar"
            >
              <p className="text-[14px] font-medium text-text">
                {t('googleTemplates.calendar.title')}
              </p>
              <p className="mt-1 text-[14px] leading-6 text-muted">
                {t('googleTemplates.calendar.about')}
              </p>
              {calendarMissing ? (
                <div role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3">
                  <p className="text-[14px] leading-6 text-text">
                    {t('googleTemplates.calendar.missing')}
                  </p>
                  <Button
                    className="mt-2"
                    size="sm"
                    disabled={busy}
                    onClick={() => void enable(t('googleTemplates.calendar.recreated'))}
                  >
                    {t('googleTemplates.calendar.recreate')}
                  </Button>
                </div>
              ) : null}
              <div className="mt-3 flex flex-wrap items-end gap-4">
                <label className="flex flex-col gap-1 text-[13px] text-muted" htmlFor={hoursId}>
                  {t('googleTemplates.calendar.delay')}
                  <select
                    id={hoursId}
                    className="rounded-lg border border-stroke bg-surface px-3 py-2 text-[14px] text-text"
                    value={fields.delayMinutes}
                    disabled={busy}
                    onChange={(event) =>
                      setFields({ ...fields, delayMinutes: Number(event.target.value) })
                    }
                  >
                    {listedDelay(fields.delayMinutes) ? null : (
                      <option value={fields.delayMinutes} disabled>
                        {delayLabel(t, fields.delayMinutes)}
                      </option>
                    )}
                    {CALENDAR_DELAYS.map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {delayLabel(t, minutes)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[13px] text-muted" htmlFor={durationId}>
                  {t('googleTemplates.calendar.duration')}
                  <select
                    id={durationId}
                    className="rounded-lg border border-stroke bg-surface px-3 py-2 text-[14px] text-text"
                    value={fields.durationMinutes}
                    disabled={busy}
                    onChange={(event) =>
                      setFields({
                        ...fields,
                        durationMinutes:
                          CALENDAR_DURATIONS.find(
                            (value) => value === Number(event.target.value),
                          ) ?? 30,
                      })
                    }
                  >
                    {CALENDAR_DURATIONS.map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {t('googleTemplates.calendar.minutes', { minutes: String(minutes) })}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {listedDelay(fields.delayMinutes) ? null : (
                <p className="mt-2 text-[13px] text-muted" data-testid="gt-legacy-delay">
                  {t('googleTemplates.calendar.legacyDelay')}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-3">
                {template ? (
                  <>
                    <Button
                      size="sm"
                      disabled={busy || !listedDelay(fields.delayMinutes)}
                      onClick={() => void enable(t('googleTemplates.calendar.saved'))}
                    >
                      {t('googleTemplates.calendar.save')}
                    </Button>
                    <a
                      href={GOOGLE_CALENDAR_URL}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="text-[13px] font-medium text-accent underline-offset-4 hover:underline"
                    >
                      {t('googleTemplates.calendar.open')}
                    </a>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => googleTemplatesApi.disable(template.id),
                          t('googleTemplates.calendar.disabled'),
                        )
                      }
                    >
                      {t('googleTemplates.calendar.disable')}
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    disabled={busy || slotBlocksTemplate}
                    onClick={() => void enable(t('googleTemplates.calendar.enabled'))}
                  >
                    {t('googleTemplates.calendar.enable')}
                  </Button>
                )}
              </div>
              {template ? null : slotNotice}
              {template?.lastOkAt ? (
                <p className="mt-2 text-[13px] text-subtle">
                  {t('googleTemplates.calendar.lastOk', {
                    at: formatDateTime(template.lastOkAt, language),
                  })}
                </p>
              ) : null}
            </div>
          ) : null}

          {!status.gmailAvailable ? (
            <p className="mt-3 text-[14px] leading-6 text-muted" data-testid="gt-gmail-soon">
              {t('googleTemplates.gmail.soon')}
            </p>
          ) : status.grants.gmail ? (
            <GmailBlock
              solutionId={solutionId}
              template={gmailTemplate}
              busy={busy}
              slotNotice={slotNotice}
              run={(action, notice) => run(action, notice)}
              onError={fail}
            />
          ) : (
            <div
              className="mt-3 rounded-lg border border-stroke px-4 py-3"
              data-testid="gt-gmail-allow"
            >
              <p className="text-[14px] font-medium text-text">
                {t('googleTemplates.gmail.title')}
              </p>
              <p className="mt-1 text-[14px] leading-6 text-muted">
                {t('googleTemplates.gmail.about')}
              </p>
              <p className="mt-1 text-[14px] leading-6 text-muted">
                {t('googleTemplates.gmail.allowText')}
              </p>
              <Button
                className="mt-2"
                size="sm"
                disabled={busy}
                onClick={() => void connect({ gmail: true })}
              >
                {t('googleTemplates.gmail.allow')}
              </Button>
            </div>
          )}

          {pending > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-[14px] leading-6 text-text">
                {t('googleTemplates.pending', { count: String(pending) })}
              </p>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void run(() => googleTemplatesApi.backfill(), t('googleTemplates.backfilled'))
                }
              >
                {t('googleTemplates.backfill')}
              </Button>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-3">{disconnectBlock}</div>
        </>
      ) : null}

      {busy && status !== null ? (
        <p className="mt-2">
          <Spinner />
        </p>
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

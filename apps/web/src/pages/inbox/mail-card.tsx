import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import {
  ApiError,
  mailApi,
  type MailAccountView,
  type MailCardState,
  type MailDigestSettings,
  type MailProvider,
  type MailStyle,
} from '@/features/mail/api';
import { useTranslation, type TranslationKey } from '@/i18n';
import { formatDateTime } from '@/lib/format-date';

const PROVIDERS: ReadonlyArray<{ id: MailProvider; password: string }> = [
  { id: 'gmail', password: 'https://myaccount.google.com/apppasswords' },
  { id: 'yandex', password: 'https://id.yandex.ru/security/app-passwords' },
  { id: 'mailru', password: 'https://account.mail.ru/user/2-step-auth/passwords/' },
];

/** Часы сводки (сервер: `DIGEST_HOURS`, mail/digest.ts). */
const DIGEST_HOURS = [5, 6, 7, 8, 9, 10, 11, 12];

/** Пределы — как на сервере: `STYLE_LIMITS`, mail/style.ts. */
const STYLE_NOTE_MAX = 500;
const STYLE_SAMPLES = 5;
const STYLE_SAMPLE_MAX = 1500;

const areaClass =
  'w-full rounded-xl border border-stroke bg-surface px-4 py-3 text-base leading-6 text-text md:text-[15px]';

const selectClass =
  'h-12 w-full rounded-xl border border-stroke bg-surface px-3 text-base text-text md:h-11 md:text-[15px]';

type Run = (action: () => Promise<unknown>, notice: string) => Promise<boolean>;

/**
 * «Почта» на странице «Входящие» (docs/PRODUCT_V2.md, 2.3, шаг 2a-5): подключить ящик по паролю
 * приложения, выбрать агента для черновиков, отключить. Закрыто для аккаунта (503) или сервер без
 * адреса (404) — карточки нет.
 */
export function MailCard() {
  const { t } = useTranslation();
  const [state, setState] = useState<MailCardState | null>(null);
  const [form, setForm] = useState<MailAccountView | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  // Текст сервера или `null` — общий: `t` меняется на каждом рендере, загрузка от него не зависит.
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string | null } | null>(
    null,
  );

  const fail = useCallback((error: unknown) => {
    setMessage({
      tone: 'error',
      text: error instanceof ApiError && error.message ? error.message : null,
    });
  }, []);

  const load = useCallback(async () => {
    try {
      setState(await mailApi.card());
    } catch {
      // Карточка — дополнение к ленте: закрыта, сервер старый или недоступен — остаётся как была.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run: Run = async (action, notice) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ tone: 'ok', text: notice });
      await load();
      return true;
    } catch (error) {
      fail(error);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!state) return null;

  return (
    <section
      aria-label={t('mail.title')}
      className="mt-10 rounded-2xl border border-stroke bg-surface px-4 py-4 sm:px-5"
    >
      <h2 className="text-[16px] font-medium text-text">{t('mail.title')}</h2>
      <p className="mt-1 text-[14px] leading-6 text-muted">{t('mail.lead')}</p>
      {state.accounts.length > 0 && !state.hasTier ? (
        <p role="alert" className="mt-3 rounded-lg bg-warning-soft px-4 py-3 text-[14px] leading-6">
          {t('mail.noTier')}
        </p>
      ) : null}

      {state.accounts.map((account) => (
        <Account
          key={account.id}
          account={account}
          agents={state.agents}
          busy={busy}
          onRun={run}
          onPassword={() => {
            setMessage(null);
            setForm(account);
          }}
        />
      ))}

      {state.accounts.length > 0 ? (
        <>
          <Digest digest={state.digest} busy={busy} onRun={run} />
          <Style style={state.style} busy={busy} onRun={run} />
        </>
      ) : null}

      {state.leftover > 0 ? <Leftover count={state.leftover} busy={busy} onRun={run} /> : null}

      {form ? (
        <ConnectForm
          key={form === 'new' ? 'new' : form.id}
          account={form === 'new' ? null : form}
          busy={busy}
          onRun={run}
          onClose={() => setForm(null)}
        />
      ) : state.accounts.length < state.max ? (
        <Button
          size="sm"
          variant={state.accounts.length > 0 ? 'outline' : 'primary'}
          className="mt-4"
          disabled={busy}
          onClick={() => {
            setMessage(null);
            setForm('new');
          }}
        >
          {t(state.accounts.length > 0 ? 'mail.addMore' : 'mail.add')}
        </Button>
      ) : null}

      {message ? (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={`mt-3 text-[14px] leading-6 ${
            message.tone === 'error' ? 'text-danger' : 'text-success'
          }`}
        >
          {message.text ?? t('mail.error')}
        </p>
      ) : null}
    </section>
  );
}

function Account({
  account,
  agents,
  busy,
  onRun,
  onPassword,
}: {
  account: MailAccountView;
  agents: MailCardState['agents'];
  busy: boolean;
  onRun: Run;
  onPassword: () => void;
}) {
  const { t, language } = useTranslation();
  const agentId = useId();
  const [leaving, setLeaving] = useState(false);
  const broken = account.status === 'auth_failed';
  const status =
    account.lastErrorCode === 'daily_limit'
      ? t('mail.status.dailyLimit')
      : account.lastErrorCode
        ? t('mail.status.retry')
        : account.lastOkAt
          ? t('mail.status.ok', { time: formatDateTime(account.lastOkAt, language) })
          : t('mail.status.first');

  return (
    <div
      role="group"
      aria-label={account.address}
      className="mt-4 rounded-xl border border-stroke px-4 py-3"
    >
      <p className="text-[15px] break-all text-text">{account.address}</p>
      {broken ? (
        <p role="alert" className="mt-2 rounded-lg bg-warning-soft px-4 py-3 text-[14px] leading-6">
          {t('mail.status.authFailed')}
        </p>
      ) : (
        <p className="text-[13px] leading-5 text-subtle">{status}</p>
      )}

      {agents.length > 0 ? (
        <div className="mt-3 max-w-md">
          <Field id={agentId} label={t('mail.agent')} hint={t('mail.agentHint')}>
            {({ id, 'aria-describedby': describedBy }) => (
              <select
                id={id}
                aria-describedby={describedBy}
                className={selectClass}
                value={account.agent?.id ?? ''}
                disabled={busy}
                onChange={(event) =>
                  void onRun(
                    () => mailApi.setAgent(account.id, event.target.value || null),
                    t('mail.agentNotice'),
                  )
                }
              >
                <option value="">{t('mail.agentAuto')}</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      ) : null}

      {leaving ? (
        <div className="mt-3">
          <p className="text-[14px] leading-6 text-text">{t('mail.disconnectAbout')}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() =>
                void onRun(() => mailApi.disconnect(account.id), t('mail.disconnectNotice'))
              }
            >
              {t('mail.disconnectConfirm')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setLeaving(false)}>
              {t('mail.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant={broken ? 'primary' : 'outline'}
            disabled={busy}
            onClick={onPassword}
          >
            {t('mail.newPassword')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setLeaving(true)}>
            {t('mail.disconnect')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Письма отключённых ящиков: владелец может стереть их, не дожидаясь срока хранения. */
function Leftover({ count, busy, onRun }: { count: number; busy: boolean; onRun: Run }) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  return (
    <div className="mt-4 rounded-xl border border-stroke px-4 py-3">
      <p className="text-[14px] leading-6 text-text">{t('mail.leftover', { count })}</p>
      <p className="text-[13px] leading-5 text-subtle">
        {t(asking ? 'mail.eraseAbout' : 'mail.leftoverHint')}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {asking ? (
          <>
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() => void onRun(() => mailApi.eraseLetters(), t('mail.eraseNotice'))}
            >
              {t('mail.eraseConfirm')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAsking(false)}>
              {t('mail.cancel')}
            </Button>
          </>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(true)}>
            {t('mail.erase')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** Утренняя сводка в боте Ketner (docs/PRODUCT_V2.md, 2.6, шаг 2b): во сколько присылать. */
function Digest({
  digest,
  busy,
  onRun,
}: {
  digest: MailDigestSettings;
  busy: boolean;
  onRun: Run;
}) {
  const { t } = useTranslation();
  const hourId = useId();
  return (
    <div className="mt-4 max-w-md">
      <Field
        id={hourId}
        label={t('mail.digest')}
        hint={t('mail.digestHint', { zone: digest.timeZone })}
      >
        {({ id, 'aria-describedby': describedBy }) => (
          <select
            id={id}
            aria-describedby={describedBy}
            className={selectClass}
            value={digest.hour ?? ''}
            disabled={busy}
            onChange={(event) => {
              const { value } = event.target;
              void onRun(
                () => mailApi.setDigestHour(value ? Number(value) : null),
                t(value ? 'mail.digestNotice' : 'mail.digestOffNotice'),
              );
            }}
          >
            {DIGEST_HOURS.map((hour) => (
              <option key={hour} value={hour}>
                {t('mail.digestAt', { hour })}
              </option>
            ))}
            <option value="">{t('mail.digestOff')}</option>
          </select>
        )}
      </Field>
      {digest.hour !== null && !digest.telegram ? (
        <p className="mt-2 text-[14px] leading-6 text-text">
          {t('mail.digestNoTelegram')}{' '}
          <Link
            to="/settings"
            className="font-medium text-accent underline-offset-4 hover:underline"
          >
            {t('mail.digestLink')}
          </Link>
        </p>
      ) : null}
    </div>
  );
}

/** Тон черновиков (docs/PRODUCT_V2.md, 2.5, шаг 2c): заметка и примеры писем владельца. */
function Style({ style, busy, onRun }: { style: MailStyle; busy: boolean; onRun: Run }) {
  const { t } = useTranslation();
  const formId = useId();
  const [draft, setDraft] = useState<MailStyle | null>(null);
  const empty = !style.note && style.samples.length === 0;

  if (!draft) {
    return (
      <div className="mt-4 max-w-md">
        <p className="text-[13px] font-medium text-text">{t('mail.style')}</p>
        <p className="mt-1 text-[13px] text-muted">
          {empty ? t('mail.styleHint') : t('mail.styleSet', { count: style.samples.length })}
        </p>
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          disabled={busy}
          onClick={() =>
            setDraft({ note: style.note, samples: style.samples.length ? style.samples : [''] })
          }
        >
          {t(empty ? 'mail.styleAdd' : 'mail.styleEdit')}
        </Button>
      </div>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const next = { note: draft.note, samples: draft.samples.filter((sample) => sample.trim()) };
    const cleared = !next.note.trim() && next.samples.length === 0;
    const done = await onRun(
      () => mailApi.setStyle(next),
      t(cleared ? 'mail.styleClearedNotice' : 'mail.styleNotice'),
    );
    if (done) setDraft(null);
  };

  return (
    <form
      aria-label={t('mail.style')}
      className="mt-4 flex max-w-xl flex-col gap-4 rounded-xl bg-surface-2/60 px-4 py-4"
      onSubmit={(event) => void submit(event)}
    >
      <Field id={`${formId}-note`} label={t('mail.styleNote')} hint={t('mail.styleNoteHint')}>
        {({ id, 'aria-describedby': describedBy }) => (
          <textarea
            id={id}
            aria-describedby={describedBy}
            className={areaClass}
            rows={2}
            maxLength={STYLE_NOTE_MAX}
            value={draft.note}
            disabled={busy}
            onChange={(event) => setDraft({ ...draft, note: event.target.value })}
          />
        )}
      </Field>
      <p className="text-[14px] leading-6 text-text">{t('mail.styleAbout')}</p>
      {draft.samples.map((sample, index) => (
        <Field
          key={index}
          id={`${formId}-sample-${index}`}
          label={t('mail.styleSample', { number: index + 1 })}
        >
          {({ id }) => (
            <textarea
              id={id}
              className={areaClass}
              rows={4}
              maxLength={STYLE_SAMPLE_MAX}
              value={sample}
              disabled={busy}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  samples: draft.samples.map((item, at) =>
                    at === index ? event.target.value : item,
                  ),
                })
              }
            />
          )}
        </Field>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" loading={busy} disabled={busy}>
          {t('mail.styleSave')}
        </Button>
        {draft.samples.length < STYLE_SAMPLES ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => setDraft({ ...draft, samples: [...draft.samples, ''] })}
          >
            {t('mail.styleMore')}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
          {t('mail.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** Новый ящик или новый пароль подключённого (`account`): адрес и сервис тогда не меняются. */
function ConnectForm({
  account,
  busy,
  onRun,
  onClose,
}: {
  account: MailAccountView | null;
  busy: boolean;
  onRun: Run;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [provider, setProvider] = useState<MailProvider>(account?.provider ?? 'gmail');
  const [address, setAddress] = useState(account?.address ?? '');
  const [password, setPassword] = useState('');
  const link = PROVIDERS.find((item) => item.id === provider)!.password;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const done = await onRun(
      () => mailApi.connect({ provider, address: address.trim(), password }),
      t(account ? 'mail.passwordNotice' : 'mail.connectedNotice'),
    );
    if (done) onClose();
  };

  return (
    <form
      aria-label={t(account ? 'mail.newPassword' : 'mail.add')}
      className="mt-4 flex max-w-xl flex-col gap-4 rounded-xl bg-surface-2/60 px-4 py-4"
      onSubmit={(event) => void submit(event)}
    >
      <Field id={`${formId}-provider`} label={t('mail.provider')}>
        {({ id }) => (
          <select
            id={id}
            className={selectClass}
            value={provider}
            disabled={busy || account !== null}
            onChange={(event) => setProvider(event.target.value as MailProvider)}
          >
            {PROVIDERS.map((item) => (
              <option key={item.id} value={item.id}>
                {t(`mail.provider.${item.id}` as TranslationKey)}
              </option>
            ))}
          </select>
        )}
      </Field>

      <div className="text-[14px] leading-6 text-text">
        <p>{t('mail.passwordWhy')}</p>
        <ol className="mt-2 list-decimal space-y-1 pl-5">
          <li>{t(`mail.step1.${provider}` as TranslationKey)}</li>
          <li>
            <a
              href={link}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-accent underline-offset-4 hover:underline"
            >
              {t('mail.openPasswords')}
            </a>
            . {t(`mail.step2.${provider}` as TranslationKey)}
          </li>
          <li>{t(`mail.step3.${provider}` as TranslationKey)}</li>
        </ol>
      </div>

      <Field id={`${formId}-address`} label={t('mail.address')}>
        {({ id }) => (
          <Input
            id={id}
            type="email"
            autoComplete="off"
            maxLength={320}
            required
            value={address}
            disabled={busy || account !== null}
            onChange={(event) => setAddress(event.target.value)}
          />
        )}
      </Field>
      <Field id={`${formId}-password`} label={t('mail.password')} hint={t('mail.passwordHint')}>
        {({ id, 'aria-describedby': describedBy }) => (
          <Input
            id={id}
            type="password"
            autoComplete="new-password"
            maxLength={200}
            required
            aria-describedby={describedBy}
            value={password}
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
          />
        )}
      </Field>

      <p className="text-[13px] leading-5 text-subtle">{t('mail.privacy')}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" loading={busy} disabled={busy || !address || !password}>
          {t(account ? 'mail.savePassword' : 'mail.connect')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
          {t('mail.cancel')}
        </Button>
      </div>
    </form>
  );
}

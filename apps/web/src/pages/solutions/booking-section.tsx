import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  WORKER_LIMITS,
  WORKER_WEEKDAYS,
  cancelBooking,
  decideBooking,
  deleteBooking,
  fetchWorker,
  listBookings,
  markVisit,
  saveWorker,
  syncBooking,
  type BookingStatus,
  type BookingView,
  type VisitOutcome,
  type WorkerProblem,
  type WorkerSettings,
  type WorkerView,
  type WorkerWeekday,
} from '@/features/builder/api';
import { TIERS } from '@/features/billing/tiers';
import { DiscoveryApiError } from '@/features/discovery/api';
import type { Language } from '@/features/preferences/preferences-store';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { BookingSystemCard } from './booking-system-card';
import { CatalogBlock } from './catalog-block';
import { EmptyState } from './empty-state';

/**
 * Агент-работник в кабинете бота (docs/AGENT_WORKER_V1.md): настройки записи и раздел «Записи».
 * Без тарифа, в который входит запись (Start, Growth), — строка об этом со ссылкой на «Тарифы» и уже
 * созданные записи (они продолжают работать). Раздел выключен или сервер его не знает — ничего.
 * `onConversations` — разговоры, у которых есть записи: окно удаления разговора о них говорит.
 * Передавайте стабильную функцию (сеттер состояния): от неё зависит загрузка списка.
 */
export function BookingSection({
  id,
  onConversations,
}: {
  id: string;
  onConversations: (ids: ReadonlySet<string>) => void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<WorkerView | null>(null);
  const [hidden, setHidden] = useState(false);
  const [bookings, setBookings] = useState<BookingView[] | null>(null);
  const [listError, setListError] = useState<unknown>(null);
  /** Записи ведёт Altegio: расписание и Google Календарь Ketner агенту не нужны. */
  const [outside, setOutside] = useState(false);

  const reload = useCallback(async () => {
    try {
      const items = await listBookings(id);
      setBookings(items);
      setListError(null);
      onConversations(
        new Set(items.flatMap((item) => (item.conversationId ? [item.conversationId] : []))),
      );
    } catch (caught) {
      setListError(caught);
    }
  }, [id, onConversations]);

  useEffect(() => {
    let alive = true;
    fetchWorker(id).then(
      (loaded) => {
        if (!alive) return;
        if (loaded.available || loaded.access === 'tier_required') setView(loaded);
        else setHidden(true);
      },
      () => alive && setHidden(true),
    );
    return () => {
      alive = false;
    };
  }, [id]);
  const ready = view !== null;
  useEffect(() => {
    if (ready) void reload();
  }, [ready, reload]);
  // Ссылка из письма «Запись ждёт вашего подтверждения» ведёт сюда: …/solutions/<id>#bookings.
  const listed = bookings !== null;
  useEffect(() => {
    if (listed && window.location.hash === '#bookings')
      document.getElementById('bookings')?.scrollIntoView?.({ block: 'start' });
  }, [listed]);

  if (hidden) return null;
  if (!view) return null;
  return (
    <section
      id="bookings"
      className="mt-10 scroll-mt-20 border-t border-stroke pt-8"
      aria-labelledby={`${id}-booking`}
    >
      <h2 id={`${id}-booking`} className="text-[20px] font-medium tracking-[-0.01em] text-text">
        {t('builder.bot.booking.title')}
      </h2>
      <p className="mt-2 text-[14px] leading-6 text-muted">
        {t(outside ? 'builder.bot.booking.leadOutside' : 'builder.bot.booking.lead')}
      </p>
      {view.access === 'tier_required' ? <TierRequired /> : null}
      <BookingList
        id={id}
        timeZone={view.settings.timeZone}
        enabled={view.settings.enabled}
        outside={outside}
        bookings={bookings}
        error={listError}
        onChanged={reload}
      />
      <BookingSystemCard agentId={id} onConnected={setOutside} />
      {view.available ? (
        <>
          <WorkerForm id={id} view={view} outside={outside} onSaved={(next) => setView(next)} />
          {view.prices ? (
            <CatalogBlock id={id} view={view} onSaved={(next) => setView(next)} />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** Тарифы, в которые входит запись клиентов (services/tiers.ts → plan-facts.json). */
const BOOKING_TIERS = TIERS.filter((tier) => tier.bookingWorker).map((tier) => tier.name);

/** «Start, Growth, Business и Scale»: запятые, перед последним — «и». */
function joinNames(names: readonly string[], last: string): string {
  if (names.length < 2) return names.join('');
  return `${names.slice(0, -1).join(', ')}${last}${names[names.length - 1]}`;
}

/** Без нужного тарифа: новых записей нет, уже созданные работают. */
function TierRequired() {
  const { t, language } = useTranslation();
  const names = joinNames(BOOKING_TIERS, language === 'en' ? ' and ' : ' и ');
  return (
    <div
      data-testid="booking-tier-required"
      className="mt-4 rounded-lg bg-surface-2 px-4 py-3 text-[14px] leading-6 text-text"
    >
      <p>
        {t('builder.bot.booking.tierRequired', { tiers: names })}{' '}
        <Link to="/pricing" className="text-accent underline-offset-4 hover:underline">
          {t('builder.bot.booking.tierLink')}
        </Link>
      </p>
      <p className="mt-1 text-muted">{t('builder.bot.booking.tierKeeps')}</p>
    </div>
  );
}

// ─── «Записи» ────────────────────────────────────────────────────────────────

const STATUS_TONE: Record<BookingStatus, BadgeTone> = {
  confirmed: 'success',
  awaiting_owner: 'warning',
  declined: 'neutral',
  expired: 'neutral',
  cancelled: 'neutral',
  rescheduled: 'neutral',
};

const CHANNEL_KEY: Record<BookingView['channel'], TranslationKey> = {
  web: 'builder.bot.booking.channel.web',
  telegram: 'builder.bot.booking.channel.telegram',
  whatsapp: 'builder.bot.booking.channel.whatsapp',
  telegram_business: 'builder.bot.booking.channel.telegram_business',
};

/** В личном Telegram причины свои: там не отправленное агентом отправляет владелец. */
function reminderKey({ channel, reminder }: BookingView): TranslationKey {
  const personal =
    channel === 'telegram_business' &&
    (reminder === 'skipped_window' || reminder === 'skipped_no_channel' || reminder === 'failed');
  return `builder.bot.booking.reminder.${personal ? 'personal.' : ''}${reminder}` as TranslationKey;
}

const LOCALES: Record<Language, string> = { ru: 'ru-RU', en: 'en-GB' };

/** Время записи по часовому поясу бизнеса: «пт, 18 дек., 15:30». */
function formatSlot(iso: string, timeZone: string, language: Language): string {
  try {
    return new Intl.DateTimeFormat(LOCALES[language], {
      timeZone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString(LOCALES[language]);
  }
}

type Pending = { bookingId: string; action: 'cancel' | 'delete' } | null;

function BookingList({
  id,
  timeZone,
  enabled,
  outside,
  bookings,
  error,
  onChanged,
}: {
  id: string;
  timeZone: string;
  /** Запись включена: пустой список — «записей пока нет», иначе — как её включить. */
  enabled: boolean;
  outside: boolean;
  bookings: BookingView[] | null;
  error: unknown;
  onChanged: () => Promise<void>;
}) {
  const { t, language } = useTranslation();
  const [confirming, setConfirming] = useState<Pending>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Итог или отказ сервера (409 с понятным текстом) — у записи, к которой он относится.
  const [notice, setNotice] = useState<{ bookingId: string; text: string; error: boolean } | null>(
    null,
  );

  const act = async (
    booking: BookingView,
    action: 'cancel' | 'delete' | 'sync' | 'confirm' | 'decline' | { visit: VisitOutcome | null },
  ) => {
    setBusy(booking.id);
    setNotice(null);
    try {
      if (typeof action === 'object') {
        await markVisit(id, booking.id, action.visit);
      } else if (action === 'confirm' || action === 'decline') {
        const result = await decideBooking(id, booking.id, action);
        // Строка решения может уйти из списка (отклонён перенос) — итог показывается над списком.
        setNotice({ bookingId: '', text: result.message, error: false });
      } else if (action === 'cancel') {
        const { message } = await cancelBooking(id, booking.id);
        setNotice({
          bookingId: booking.id,
          text:
            message ??
            t(
              booking.external
                ? 'builder.bot.booking.cancelledOutside'
                : 'builder.bot.booking.cancelled',
            ),
          error: false,
        });
      } else if (action === 'sync') {
        const updated = await syncBooking(id, booking.id);
        setNotice({
          bookingId: booking.id,
          text:
            updated.calendar === 'synced'
              ? t('builder.bot.booking.synced')
              : t('builder.bot.booking.syncing'),
          error: false,
        });
      } else {
        const result = await deleteBooking(id, booking.id);
        setNotice({ bookingId: '', text: result.message, error: false });
      }
      setConfirming(null);
      await onChanged();
    } catch (caught) {
      setConfirming(null);
      setNotice({
        bookingId: booking.id,
        text:
          caught instanceof DiscoveryApiError && caught.message
            ? caught.message
            : t('analysis.error.generic'),
        error: true,
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-5">
      <h3 className="text-[16px] font-medium text-text">{t('builder.bot.booking.list')}</h3>
      {error ? (
        <div className="mt-3">
          <ErrorNotice error={error} redirect={`/solutions/${id}`} />
        </div>
      ) : null}
      <p role="status" className="mt-2 text-[14px] text-muted empty:hidden">
        {notice && !notice.bookingId ? notice.text : null}
      </p>
      {bookings === null && !error ? <Spinner /> : null}
      {bookings && bookings.length === 0 ? (
        <EmptyState className="mt-2" title={t('builder.bot.booking.empty')}>
          {t(
            outside
              ? 'builder.bot.booking.emptyOutside'
              : enabled
                ? 'builder.bot.booking.emptyOn'
                : 'builder.bot.booking.emptyOff',
          )}
        </EmptyState>
      ) : null}
      {bookings && bookings.length > 0 ? (
        <ul className="mt-3 flex flex-col gap-2">
          {bookings.map((booking) => {
            const upcoming = Date.parse(booking.endsAt) > Date.now();
            const canCancel =
              booking.status === 'confirmed' && booking.pendingChange === null && upcoming;
            const visited =
              booking.status === 'confirmed' && Date.parse(booking.startsAt) <= Date.now();
            const outcome = booking.visitOutcome ?? null;
            // Решение ещё можно принять; срок прошёл — строку закроет обход в течение минуты.
            const deciding =
              booking.pendingChange !== null &&
              booking.decisionUntil !== null &&
              Date.parse(booking.decisionUntil) > Date.now();
            const own = notice?.bookingId === booking.id ? notice : null;
            return (
              <li key={booking.id} className="rounded-xl border border-stroke px-5 py-4">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="text-[15px] font-medium text-text">
                    {formatSlot(booking.startsAt, timeZone, language)}
                  </span>
                  <span className="text-[14px] text-text">{booking.serviceName}</span>
                  <Badge tone={STATUS_TONE[booking.status]}>
                    {t(`builder.bot.booking.status.${booking.status}` as TranslationKey)}
                  </Badge>
                  {outcome ? (
                    <Badge tone={outcome === 'came' ? 'success' : 'warning'}>
                      {t(`builder.bot.booking.visit.${outcome}`)}
                    </Badge>
                  ) : null}
                  {booking.calendar === 'failed' ? (
                    <Badge tone="danger">{t('builder.bot.booking.calendar.failed')}</Badge>
                  ) : booking.calendar === 'pending' ? (
                    <Badge tone="info">{t('builder.bot.booking.calendar.pending')}</Badge>
                  ) : null}
                </div>
                <p className="mt-1 text-[14px] leading-6 text-muted">
                  {booking.customerName}
                  {booking.customerContact ? ` · ${booking.customerContact}` : ''} ·{' '}
                  {t(CHANNEL_KEY[booking.channel])}
                  {booking.conversationDeleted
                    ? ` · ${t('builder.bot.booking.conversationDeleted')}`
                    : ''}
                </p>
                {booking.reminder !== 'none' &&
                (booking.status === 'confirmed' || booking.reminder !== 'scheduled') ? (
                  <p className="mt-1 text-[13px] leading-5 text-subtle">
                    {booking.reminder === 'scheduled' && booking.remindAt
                      ? t('builder.bot.booking.reminder.scheduled', {
                          when: formatSlot(booking.remindAt, timeZone, language),
                        })
                      : t(reminderKey(booking))}
                  </p>
                ) : null}
                {booking.pendingChange && booking.decisionUntil ? (
                  <p className="mt-2 rounded-lg bg-warning-soft px-3 py-2 text-[14px] leading-6 text-text">
                    {deciding && booking.external && booking.pendingChange === 'create'
                      ? t('builder.bot.booking.pending.check')
                      : deciding
                        ? t(
                            `builder.bot.booking.pending.${booking.pendingChange}` as TranslationKey,
                            {
                              until: formatSlot(booking.decisionUntil, timeZone, language),
                            },
                          )
                        : t('builder.bot.booking.pending.expired')}
                  </p>
                ) : null}
                {own ? (
                  <p
                    role={own.error ? 'alert' : 'status'}
                    className={cn(
                      'mt-2 rounded-lg px-3 py-2 text-[14px] leading-6',
                      own.error ? 'bg-danger-soft text-text' : 'bg-surface-2 text-text',
                    )}
                  >
                    {own.text}
                  </p>
                ) : null}
                {confirming?.bookingId === booking.id ? (
                  <div role="alert" className="mt-3 rounded-lg bg-warning-soft px-4 py-3">
                    <p className="text-[14px] leading-6 text-text">
                      {confirming.action === 'cancel'
                        ? t(
                            booking.external
                              ? 'builder.bot.booking.cancelConfirmOutside'
                              : 'builder.bot.booking.cancelConfirm',
                          )
                        : t('builder.bot.booking.deleteConfirm')}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-3">
                      <Button
                        size="sm"
                        variant="danger"
                        loading={busy === booking.id}
                        disabled={busy !== null}
                        onClick={() => void act(booking, confirming.action)}
                      >
                        {confirming.action === 'cancel'
                          ? t('builder.bot.booking.cancelYes')
                          : t('builder.bot.booking.deleteYes')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => setConfirming(null)}
                      >
                        {t('builder.bot.booking.keep')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {deciding ? (
                      <>
                        <Button
                          size="sm"
                          loading={busy === booking.id}
                          disabled={busy !== null}
                          onClick={() => void act(booking, 'confirm')}
                        >
                          {t('builder.bot.booking.confirm')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy !== null}
                          onClick={() => void act(booking, 'decline')}
                        >
                          {t('builder.bot.booking.decline')}
                        </Button>
                      </>
                    ) : null}
                    {booking.calendar === 'failed' ? (
                      <Button
                        size="sm"
                        variant="outline"
                        loading={busy === booking.id}
                        disabled={busy !== null}
                        onClick={() => void act(booking, 'sync')}
                      >
                        {t('builder.bot.booking.sync')}
                      </Button>
                    ) : null}
                    {visited
                      ? (outcome ? ([null] as const) : (['came', 'no_show'] as const)).map(
                          (next) => (
                            <Button
                              key={next ?? 'undo'}
                              size="sm"
                              variant={next ? 'outline' : 'ghost'}
                              disabled={busy !== null}
                              onClick={() => void act(booking, { visit: next })}
                            >
                              {t(`builder.bot.booking.visit.${next ?? 'undo'}`)}
                            </Button>
                          ),
                        )
                      : null}
                    {canCancel ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => {
                          setNotice(null);
                          setConfirming({ bookingId: booking.id, action: 'cancel' });
                        }}
                      >
                        {t('builder.bot.booking.cancel')}
                      </Button>
                    ) : null}
                    {booking.pendingChange === null ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => {
                          setNotice(null);
                          setConfirming({ bookingId: booking.id, action: 'delete' });
                        }}
                      >
                        {t('builder.bot.booking.delete')}
                      </Button>
                    ) : null}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {bookings && bookings.length > 0 ? (
        <p className="mt-2 text-[13px] leading-5 text-subtle">
          {t('builder.bot.booking.clientNotNotified')}
        </p>
      ) : null}
    </div>
  );
}

// ─── Настройки ───────────────────────────────────────────────────────────────

const inputClass =
  'h-11 w-full rounded-xl border border-stroke bg-surface px-4 text-[16px] text-text placeholder:text-subtle focus:border-stroke-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40';
const smallInput = cn(inputClass, 'sm:max-w-[9rem]');

const PROBLEM_KEY: Record<WorkerProblem, TranslationKey> = {
  not_available: 'builder.bot.booking.problem.not_available',
  tier_required: 'builder.bot.booking.problem.tier_required',
  not_platform: 'builder.bot.booking.problem.not_platform',
  google_not_connected: 'builder.bot.booking.problem.google_not_connected',
  google_reconnect: 'builder.bot.booking.problem.google_reconnect',
  no_services: 'builder.bot.booking.problem.no_services',
  no_hours: 'builder.bot.booking.problem.no_hours',
};

const DAY_KEY: Record<WorkerWeekday, TranslationKey> = {
  mon: 'builder.bot.booking.day.mon',
  tue: 'builder.bot.booking.day.tue',
  wed: 'builder.bot.booking.day.wed',
  thu: 'builder.bot.booking.day.thu',
  fri: 'builder.bot.booking.day.fri',
  sat: 'builder.bot.booking.day.sat',
  sun: 'builder.bot.booking.day.sun',
};

/** Ключ новой услуги: следующий свободный `s<N>` (ключ хранится в записях — не меняется). */
function nextServiceKey(services: WorkerSettings['services']): string {
  const used = new Set(services.map((service) => service.key));
  for (let n = services.length + 1; ; n += 1) if (!used.has(`s${n}`)) return `s${n}`;
}

function timeZones(current: string): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
  const list = intl.supportedValuesOf?.('timeZone') ?? [];
  return list.includes(current) ? list : [current, ...list];
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (props: { id: string; describedBy?: string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[14px] font-medium text-text">
        {label}
      </label>
      {hint ? (
        <p id={`${id}-hint`} className="text-[13px] leading-5 text-subtle">
          {hint}
        </p>
      ) : null}
      {children({ id, ...(hint ? { describedBy: `${id}-hint` } : {}) })}
    </div>
  );
}

function WorkerForm({
  id,
  view,
  outside,
  onSaved,
}: {
  id: string;
  view: WorkerView;
  /** Записи ведёт Altegio: остаются только правила — сколько записей и что подтверждает владелец. */
  outside: boolean;
  onSaved: (view: WorkerView) => void;
}) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<WorkerSettings>(view.settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [problems, setProblems] = useState<WorkerProblem[]>([]);
  const [saved, setSaved] = useState(false);
  // Таблицу цен сохраняет свой блок (CatalogBlock): её смена — не несохранённые настройки.
  const changed =
    JSON.stringify({ ...settings, catalog: undefined }) !==
    JSON.stringify({ ...view.settings, catalog: undefined });
  const enabledId = useId();
  const phoneId = useId();
  const remindId = useId();
  const update = (patch: Partial<WorkerSettings>) => {
    setSaved(false);
    setSettings((current) => ({ ...current, ...patch }));
  };
  const setDay = (day: WorkerWeekday, intervals: Array<{ from: string; to: string }>) =>
    update({ hours: { ...settings.hours, [day]: intervals } });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setProblems([]);
    try {
      const next = await saveWorker(id, {
        ...settings,
        // Календарь Ketner всё равно не работает (например, Google отключён) — правилам не мешает.
        enabled: settings.enabled && !(outside && view.problems.length > 0),
        services: settings.services.map((service) => ({
          ...service,
          name: service.name.trim(),
          ...(service.price?.trim() ? { price: service.price.trim() } : { price: undefined }),
        })),
      });
      setSettings(next.settings);
      setSaved(true);
      onSaved(next);
    } catch (caught) {
      const listed =
        caught instanceof DiscoveryApiError && Array.isArray(caught.details.problems)
          ? (caught.details.problems as WorkerProblem[])
          : [];
      setProblems(listed);
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  // Что мешает включить: из ответа на сохранение, иначе — из состояния раздела.
  const blockers = problems.length > 0 ? problems : settings.enabled ? [] : view.problems;

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-8 flex flex-col gap-6">
      <h3 className="text-[16px] font-medium text-text">{t('builder.bot.booking.settings')}</h3>
      {outside ? null : (
        <>
          <div className="flex items-start gap-3">
            <input
              id={enabledId}
              type="checkbox"
              checked={settings.enabled}
              onChange={(event) => update({ enabled: event.target.checked })}
              className="mt-1 size-5 accent-accent"
            />
            <label htmlFor={enabledId} className="text-[14px] leading-6 text-text">
              <span className="font-medium">{t('builder.bot.booking.enabled')}</span>
              <span className="block text-muted">{t('builder.bot.booking.enabledHint')}</span>
            </label>
          </div>
          {blockers.length > 0 ? (
            <div className="rounded-lg bg-surface-2 px-4 py-3 text-[14px] leading-6 text-text">
              <p>{t('builder.bot.booking.problemsLead')}</p>
              <ul className="mt-1 list-disc pl-5">
                {blockers.map((problem) => (
                  <li key={problem}>{t(PROBLEM_KEY[problem])}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <Field label={t('builder.bot.booking.timeZone')}>
            {({ id: fieldId }) => (
              <select
                id={fieldId}
                value={settings.timeZone}
                onChange={(event) => update({ timeZone: event.target.value })}
                className={cn(inputClass, 'sm:max-w-xs')}
              >
                {timeZones(settings.timeZone).map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            )}
          </Field>

          <fieldset className="flex flex-col gap-2">
            <legend className="text-[14px] font-medium text-text">
              {t('builder.bot.booking.services')}
            </legend>
            <p className="text-[13px] leading-5 text-subtle">
              {t('builder.bot.booking.servicesHint')}
            </p>
            {settings.services.map((service, index) => {
              const edit = (patch: Partial<WorkerSettings['services'][number]>) =>
                update({
                  services: settings.services.map((item, at) =>
                    at === index ? { ...item, ...patch } : item,
                  ),
                });
              return (
                <div key={service.key} className="grid gap-2 sm:grid-cols-[1fr_8rem_9rem_auto]">
                  <input
                    aria-label={`${t('builder.bot.booking.serviceName')} ${index + 1}`}
                    placeholder={t('builder.bot.booking.serviceName')}
                    required
                    maxLength={WORKER_LIMITS.serviceName}
                    value={service.name}
                    onChange={(event) => edit({ name: event.target.value })}
                    className={inputClass}
                  />
                  <input
                    aria-label={`${t('builder.bot.booking.serviceMinutes')} ${index + 1}`}
                    type="number"
                    min={5}
                    max={480}
                    step={5}
                    required
                    value={service.minutes}
                    onChange={(event) => edit({ minutes: Number(event.target.value) })}
                    className={inputClass}
                  />
                  <input
                    aria-label={`${t('builder.bot.booking.servicePrice')} ${index + 1}`}
                    placeholder={t('builder.bot.booking.servicePrice')}
                    maxLength={WORKER_LIMITS.price}
                    value={service.price ?? ''}
                    onChange={(event) => edit({ price: event.target.value })}
                    className={inputClass}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`${t('builder.remove')} ${index + 1}`}
                    onClick={() =>
                      update({ services: settings.services.filter((_, at) => at !== index) })
                    }
                  >
                    {t('builder.remove')}
                  </Button>
                </div>
              );
            })}
            {settings.services.length < WORKER_LIMITS.services ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() =>
                  update({
                    services: [
                      ...settings.services,
                      { key: nextServiceKey(settings.services), name: '', minutes: 60 },
                    ],
                  })
                }
              >
                {t('builder.bot.booking.addService')}
              </Button>
            ) : null}
          </fieldset>

          <fieldset className="flex flex-col gap-3">
            <legend className="text-[14px] font-medium text-text">
              {t('builder.bot.booking.hours')}
            </legend>
            {WORKER_WEEKDAYS.map((day) => {
              const intervals = settings.hours[day];
              return (
                <div key={day} className="flex flex-wrap items-center gap-2">
                  <span className="w-10 text-[14px] text-text">{t(DAY_KEY[day])}</span>
                  {intervals.length === 0 ? (
                    <span className="text-[14px] text-muted">
                      {t('builder.bot.booking.dayOff')}
                    </span>
                  ) : null}
                  {intervals.map((interval, index) => (
                    <span key={index} className="flex items-center gap-1">
                      <input
                        type="time"
                        aria-label={`${t(DAY_KEY[day])} ${t('builder.bot.booking.from')} ${index + 1}`}
                        required
                        value={interval.from}
                        onChange={(event) =>
                          setDay(
                            day,
                            intervals.map((item, at) =>
                              at === index ? { ...item, from: event.target.value } : item,
                            ),
                          )
                        }
                        className={cn(inputClass, 'w-[7.5rem] px-2')}
                      />
                      <span className="text-muted">–</span>
                      <input
                        type="time"
                        aria-label={`${t(DAY_KEY[day])} ${t('builder.bot.booking.to')} ${index + 1}`}
                        required
                        value={interval.to === '24:00' ? '23:59' : interval.to}
                        onChange={(event) =>
                          setDay(
                            day,
                            intervals.map((item, at) =>
                              at === index
                                ? {
                                    ...item,
                                    to:
                                      event.target.value === '23:59' ? '24:00' : event.target.value,
                                  }
                                : item,
                            ),
                          )
                        }
                        className={cn(inputClass, 'w-[7.5rem] px-2')}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`${t('builder.remove')} ${t(DAY_KEY[day])} ${index + 1}`}
                        onClick={() =>
                          setDay(
                            day,
                            intervals.filter((_, at) => at !== index),
                          )
                        }
                      >
                        ×
                      </Button>
                    </span>
                  ))}
                  {intervals.length < WORKER_LIMITS.intervalsPerDay ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`${t('builder.bot.booking.addInterval')} ${t(DAY_KEY[day])}`}
                      onClick={() =>
                        setDay(day, [
                          ...intervals,
                          intervals.length === 0
                            ? { from: '10:00', to: '19:00' }
                            : { from: intervals.at(-1)!.to, to: '24:00' },
                        ])
                      }
                    >
                      {t('builder.bot.booking.addInterval')}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </fieldset>
        </>
      )}

      <div className="grid gap-5 sm:grid-cols-2">
        {outside ? null : (
          <>
            <Field label={t('builder.bot.booking.step')}>
              {({ id: fieldId }) => (
                <select
                  id={fieldId}
                  value={settings.slotStepMinutes}
                  onChange={(event) =>
                    update({ slotStepMinutes: Number(event.target.value) as 15 | 30 | 60 })
                  }
                  className={smallInput}
                >
                  {[15, 30, 60].map((value) => (
                    <option key={value} value={value}>
                      {t('builder.bot.booking.minutes', { count: value })}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <NumberField
              label={t('builder.bot.booking.buffer')}
              value={settings.bufferMinutes}
              min={0}
              max={60}
              onChange={(bufferMinutes) => update({ bufferMinutes })}
            />
            <NumberField
              label={t('builder.bot.booking.minLead')}
              value={settings.minLeadHours}
              min={0}
              max={72}
              onChange={(minLeadHours) => update({ minLeadHours })}
            />
            <NumberField
              label={t('builder.bot.booking.horizon')}
              value={settings.horizonDays}
              min={1}
              max={60}
              onChange={(horizonDays) => update({ horizonDays })}
            />
          </>
        )}
        <NumberField
          label={t('builder.bot.booking.perCustomer')}
          value={settings.perCustomerActive}
          min={1}
          max={3}
          onChange={(perCustomerActive) => update({ perCustomerActive })}
        />
        <NumberField
          label={t('builder.bot.booking.autoPerDay')}
          hint={t('builder.bot.booking.autoPerDayHint')}
          value={settings.confirm.autoPerDay}
          min={1}
          max={100}
          onChange={(autoPerDay) => update({ confirm: { ...settings.confirm, autoPerDay } })}
        />
      </div>

      {outside ? null : (
        <div className="flex items-start gap-3">
          <input
            id={phoneId}
            type="checkbox"
            checked={settings.requirePhone}
            onChange={(event) => update({ requirePhone: event.target.checked })}
            className="mt-1 size-5 accent-accent"
          />
          <label htmlFor={phoneId} className="text-[14px] leading-6 text-text">
            {t('builder.bot.booking.requirePhone')}
            <span className="block text-muted">{t('builder.bot.booking.requirePhoneHint')}</span>
          </label>
        </div>
      )}

      <div className="grid gap-5 sm:grid-cols-2">
        <Field label={t('builder.bot.booking.confirmCreate')}>
          {({ id: fieldId }) => (
            <select
              id={fieldId}
              value={settings.confirm.create}
              onChange={(event) =>
                update({
                  confirm: { ...settings.confirm, create: event.target.value as 'auto' | 'owner' },
                })
              }
              className={inputClass}
            >
              <option value="auto">{t('builder.bot.booking.create.auto')}</option>
              <option value="owner">{t('builder.bot.booking.create.owner')}</option>
            </select>
          )}
        </Field>
        <Field label={t('builder.bot.booking.confirmChange')}>
          {({ id: fieldId }) => (
            <select
              id={fieldId}
              value={settings.confirm.change}
              onChange={(event) =>
                update({
                  confirm: {
                    ...settings.confirm,
                    change: event.target.value as WorkerSettings['confirm']['change'],
                  },
                })
              }
              className={inputClass}
            >
              <option value="auto_before">
                {t('builder.bot.booking.change.auto_before', {
                  hours: settings.confirm.changeBeforeHours,
                })}
              </option>
              <option value="auto">{t('builder.bot.booking.change.auto')}</option>
              <option value="owner">{t('builder.bot.booking.change.owner')}</option>
            </select>
          )}
        </Field>
        {settings.confirm.change === 'auto_before' ? (
          <NumberField
            label={t('builder.bot.booking.changeBefore')}
            value={settings.confirm.changeBeforeHours}
            min={1}
            max={168}
            onChange={(changeBeforeHours) =>
              update({ confirm: { ...settings.confirm, changeBeforeHours } })
            }
          />
        ) : null}
      </div>
      {settings.confirm.create === 'owner' || settings.confirm.change !== 'auto' ? (
        <p className="text-[13px] leading-5 text-subtle">{t('builder.bot.booking.ownerHint')}</p>
      ) : null}

      {outside ? null : (
        <>
          <div className="flex items-start gap-3">
            <input
              id={remindId}
              type="checkbox"
              checked={settings.reminders.enabled}
              onChange={(event) =>
                update({ reminders: { ...settings.reminders, enabled: event.target.checked } })
              }
              className="mt-1 size-5 accent-accent"
            />
            <label htmlFor={remindId} className="text-[14px] leading-6 text-text">
              {t('builder.bot.booking.reminders')}
              <span className="block text-muted">{t('builder.bot.booking.remindersHint')}</span>
            </label>
          </div>
          {settings.reminders.enabled ? (
            <Field label={t('builder.bot.booking.reminderHour')}>
              {({ id: fieldId }) => (
                <select
                  id={fieldId}
                  value={settings.reminders.hour}
                  onChange={(event) =>
                    update({
                      reminders: { ...settings.reminders, hour: Number(event.target.value) },
                    })
                  }
                  className={smallInput}
                >
                  {Array.from({ length: 12 }, (_, index) => index + 9).map((hour) => (
                    <option key={hour} value={hour}>
                      {`${String(hour).padStart(2, '0')}:00`}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : null}
        </>
      )}

      {error ? <ErrorNotice error={error} redirect={`/solutions/${id}`} /> : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Button type="submit" loading={busy} disabled={busy || !changed} className="self-start">
          {t('builder.bot.booking.save')}
        </Button>
        <p className="text-[13px] text-subtle" aria-live="polite">
          {changed
            ? t('builder.bot.settings.unsaved')
            : saved
              ? t('builder.bot.settings.saved')
              : ''}
        </p>
      </div>
    </form>
  );
}

function NumberField({
  label,
  hint,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field label={label} {...(hint ? { hint } : {})}>
      {({ id, describedBy }) => (
        <input
          id={id}
          aria-describedby={describedBy}
          type="number"
          required
          min={min}
          max={max}
          step={1}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className={smallInput}
        />
      )}
    </Field>
  );
}

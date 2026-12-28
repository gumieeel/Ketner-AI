import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { isClosed } from '@/features/scenarios/api';
import { staffApi, type StaffBoard, type StaffMember, type StaffTask } from '@/features/staff/api';
import { useTranslation } from '@/i18n';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { PlanNote } from '@/pages/sales/plan-note';
import { BuilderGate, Page } from '@/pages/solutions/shared';
import { MemberWindow, NewMemberWindow, NewTaskWindow } from './staff-windows';

/** «Сотрудники» (docs/SKILLS_V4.md, раздел 5): кто в боте, что поручено и что не сделано. */
export function StaffPage() {
  return (
    <BuilderGate>
      <Staff />
    </BuilderGate>
  );
}

type Window = { what: 'task' } | { what: 'new' } | { what: 'member'; member: StaffMember };

function Staff() {
  const { t } = useTranslation();
  const [board, setBoard] = useState<StaffBoard | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [window, setWindow] = useState<Window | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setBoard(await staffApi.board());
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (isClosed(error)) {
    return (
      <Page title={t('staff.title')}>
        <p className="t-lead mt-4">{t('staff.closed')}</p>
      </Page>
    );
  }
  const run = (request: Promise<unknown>) => {
    setBusy(true);
    request.then(load, setError).finally(() => setBusy(false));
  };
  const finish = (id: string, status: 'done' | 'cancelled') => run(staffApi.close(id, status));
  const close = () => {
    setWindow(null);
    void load();
  };
  return (
    <Page
      title={t('staff.title')}
      actions={
        board && board.members.length > 0 ? (
          <Button size="sm" onClick={() => setWindow({ what: 'task' })}>
            {t('staff.give')}
          </Button>
        ) : null
      }
    >
      <p className="mt-3 text-[15px] leading-6 text-muted">{t('staff.lead')}</p>
      <PlanNote about="skill" />
      {error ? (
        <div className="mt-6">
          <ErrorNotice error={error} redirect="/staff" />
        </div>
      ) : null}
      {!board ? (
        error ? null : (
          <p className="mt-8 flex items-center gap-2 text-[14px] text-muted">
            <Spinner /> {t('analysis.page.loading')}
          </p>
        )
      ) : (
        <>
          <section className="mt-8">
            <h2 className="text-[17px] font-medium text-text">{t('staff.open')}</h2>
            {board.open.length === 0 ? (
              <p className="mt-2 text-[15px] leading-6 text-muted">{t('staff.open.empty')}</p>
            ) : (
              <ul aria-label={t('staff.open')} className="mt-3 flex flex-col gap-2">
                {board.open.map((task) => (
                  <li
                    key={task.id}
                    className="flex flex-col gap-3 rounded-xl border border-stroke bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <TaskText task={task} />
                    <span className="flex shrink-0 flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => finish(task.id, 'done')}
                      >
                        {t('staff.done')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => finish(task.id, 'cancelled')}
                      >
                        {t('staff.cancel')}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mt-8">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[17px] font-medium text-text">{t('staff.members')}</h2>
              <Button size="sm" variant="secondary" onClick={() => setWindow({ what: 'new' })}>
                {t('staff.add')}
              </Button>
            </div>
            {board.members.length === 0 ? (
              <p className="mt-2 text-[15px] leading-6 text-muted">{t('staff.members.empty')}</p>
            ) : (
              <ul aria-label={t('staff.members')} className="mt-3 flex flex-col gap-2">
                {board.members.map((member) => (
                  <li key={member.id}>
                    <button
                      type="button"
                      onClick={() => setWindow({ what: 'member', member })}
                      className="flex w-full items-center justify-between gap-4 rounded-xl border border-stroke bg-surface px-4 py-3 text-left hover:border-stroke-strong hover:bg-surface-2"
                    >
                      <span className="min-w-0 text-[15px] break-words text-text">
                        {member.name}
                      </span>
                      <span className="shrink-0 text-[13px] text-muted">
                        {t(member.joined ? 'staff.joined' : 'staff.waiting')}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-4 text-[13px] leading-5 text-muted">{t('staff.note')}</p>
          </section>

          {board.done.length > 0 ? (
            <section className="mt-8">
              <h2 className="text-[17px] font-medium text-text">{t('staff.doneWeek')}</h2>
              <ul
                aria-label={t('staff.doneWeek')}
                className="mt-3 flex flex-col divide-y divide-stroke border-y border-stroke"
              >
                {board.done.map((task) => (
                  <li key={task.id} className="py-2">
                    <TaskText task={task} />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {board.members.length > 0 ? (
            <label className="mt-8 flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-4 accent-[var(--accent)]"
                checked={board.evening}
                disabled={busy}
                onChange={(event) => run(staffApi.setEvening(event.target.checked))}
              />
              <span className="text-[15px] text-text">{t('staff.evening')}</span>
            </label>
          ) : null}
        </>
      )}
      {window?.what === 'task' ? (
        <NewTaskWindow
          members={board?.members ?? []}
          onClose={() => setWindow(null)}
          onSaved={close}
        />
      ) : window?.what === 'new' ? (
        <NewMemberWindow onClose={close} />
      ) : window?.what === 'member' ? (
        <MemberWindow member={window.member} onClose={close} />
      ) : null}
    </Page>
  );
}

function TaskText({ task }: { task: StaffTask }) {
  const { t, language } = useTranslation();
  const time = (value: string) =>
    new Date(value).toLocaleString(language === 'en' ? 'en-US' : 'ru-RU', {
      day: 'numeric',
      month: 'long',
      hour: 'numeric',
      minute: '2-digit',
    });
  const when = task.finishedAt
    ? t('staff.doneAt', { time: time(task.finishedAt) })
    : task.dueAt
      ? t('staff.dueAt', { time: time(task.dueAt) })
      : t('staff.noDue');
  const alert = task.late ? t('staff.late') : task.trouble ? t('staff.trouble') : null;
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[15px] leading-6 break-words text-text">{task.text}</span>
      <span className="text-[13px] leading-5 break-words text-muted">
        {task.staff} · {when}
        {task.status === 'open' && !task.delivered ? ` · ${t('staff.notDelivered')}` : ''}
      </span>
      {task.status === 'open' && alert ? (
        <span className="text-[13px] leading-5 text-danger">{alert}</span>
      ) : null}
    </span>
  );
}

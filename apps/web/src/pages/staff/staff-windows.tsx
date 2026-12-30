import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal, ModalHeader } from '@/components/ui/modal';
import { staffApi, type StaffMember } from '@/features/staff/api';
import { useTranslation } from '@/i18n';
import { copyText } from '@/lib/clipboard';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { Labelled } from '@/pages/money/entry-window';
import { selectClass } from '@/pages/sales/format';

function useRequest() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = (request: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    request()
      .catch(setError)
      .finally(() => setBusy(false));
  };
  return { busy, error, run };
}

/** Ссылка видна только сейчас: сервер хранит лишь её отпечаток. */
function InviteLink({ link }: { link: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[14px] leading-6 text-muted">{t('staff.invite.how')}</p>
      <Input readOnly value={link} aria-label={t('staff.invite.link')} />
      <div>
        <Button size="sm" onClick={() => void copyText(link).then(setCopied)}>
          {t(copied ? 'staff.invite.copied' : 'staff.invite.copy')}
        </Button>
      </div>
    </div>
  );
}

export function NewMemberWindow({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const { busy, error, run } = useRequest();
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) run(async () => setLink((await staffApi.add(name.trim())).link));
  };
  return (
    <Modal labelledBy="staff-new" onClose={onClose}>
      <ModalHeader titleId="staff-new" title={t('staff.new')} onClose={onClose} />
      <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        {error ? <ErrorNotice error={error} redirect="/staff" /> : null}
        {link ? (
          <InviteLink link={link} />
        ) : (
          <form onSubmit={save} className="flex flex-col gap-4">
            <Labelled label={t('staff.field.name')}>
              <Input
                value={name}
                maxLength={80}
                autoComplete="off"
                onChange={(event) => setName(event.target.value)}
              />
            </Labelled>
            <div>
              <Button type="submit" loading={busy} disabled={!name.trim()}>
                {t('staff.add')}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

export function MemberWindow({ member, onClose }: { member: StaffMember; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(member.name);
  const [link, setLink] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const { busy, error, run } = useRequest();
  const rename = (event: FormEvent) => {
    event.preventDefault();
    run(async () => {
      await staffApi.rename(member.id, name.trim());
      onClose();
    });
  };
  return (
    <Modal labelledBy="staff-member" onClose={onClose}>
      <ModalHeader titleId="staff-member" title={member.name} onClose={onClose} />
      <div className="flex flex-col gap-6 overflow-y-auto px-5 py-4">
        {error ? <ErrorNotice error={error} redirect="/staff" /> : null}
        {member.joined ? (
          <p className="text-[14px] leading-6 text-muted">{t('staff.joined.how')}</p>
        ) : link ? (
          <InviteLink link={link} />
        ) : (
          <div className="flex flex-col items-start gap-3">
            <p className="text-[14px] leading-6 text-muted">{t('staff.waiting.how')}</p>
            <Button
              size="sm"
              loading={busy}
              onClick={() => run(async () => setLink((await staffApi.invite(member.id)).link))}
            >
              {t('staff.invite.new')}
            </Button>
          </div>
        )}
        <form onSubmit={rename} className="flex flex-col gap-4">
          <Labelled label={t('staff.field.name')}>
            <Input
              value={name}
              maxLength={80}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
            />
          </Labelled>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={busy || !name.trim() || name.trim() === member.name}
            >
              {t('staff.save')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                asking
                  ? run(async () => {
                      await staffApi.remove(member.id);
                      onClose();
                    })
                  : setAsking(true)
              }
            >
              {t(asking ? 'staff.remove.sure' : 'staff.remove')}
            </Button>
          </div>
          {asking ? (
            <p className="text-[13px] leading-5 text-muted">{t('staff.remove.how')}</p>
          ) : null}
        </form>
      </div>
    </Modal>
  );
}

export function NewTaskWindow({
  members,
  onClose,
  onSaved,
}: {
  members: StaffMember[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [form, setForm] = useState({ staffId: members[0]?.id ?? '', text: '', due: '' });
  const [key] = useState(() => crypto.randomUUID());
  const { busy, error, run } = useRequest();
  // Срок — по часам владельца: поле без пояса браузер читает как местное время.
  const due = form.due ? new Date(form.due) : null;
  const past = due !== null && !(due.getTime() > Date.now());
  const ready = form.staffId !== '' && form.text.trim() !== '' && !past;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    run(async () => {
      await staffApi.give({
        staffId: form.staffId,
        text: form.text.trim(),
        dueAt: due ? due.toISOString() : null,
        key,
      });
      onSaved();
    });
  };
  return (
    <Modal labelledBy="staff-task" onClose={onClose}>
      <ModalHeader titleId="staff-task" title={t('staff.give')} onClose={onClose} />
      <form onSubmit={save} className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
        <Labelled label={t('staff.field.who')}>
          <select
            className={selectClass}
            value={form.staffId}
            onChange={(event) => setForm({ ...form, staffId: event.target.value })}
          >
            {members.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </Labelled>
        <Labelled label={t('staff.field.text')}>
          <Input
            value={form.text}
            maxLength={500}
            autoComplete="off"
            onChange={(event) => setForm({ ...form, text: event.target.value })}
          />
        </Labelled>
        <Labelled label={t('staff.field.due')}>
          <Input
            type="datetime-local"
            value={form.due}
            invalid={past}
            onChange={(event) => setForm({ ...form, due: event.target.value })}
          />
        </Labelled>
        {past ? (
          <p role="alert" className="-mt-2 text-[13px] text-danger">
            {t('staff.past')}
          </p>
        ) : null}
        {error ? <ErrorNotice error={error} redirect="/staff" /> : null}
        <div>
          <Button type="submit" loading={busy} disabled={!ready}>
            {t('staff.give')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

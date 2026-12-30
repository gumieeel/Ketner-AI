/**
 * Поручения сотрудникам в боте Ketner (docs/SKILLS_V4.md, раздел 5).
 *
 * Владелец: «Асель, перезвони Марату до 15:00», «Кто что не сделал?», «Добавь сотрудника Асель».
 * Сотрудник: подключается по ссылке, видит только свои поручения и отвечает кнопками. Аккаунта у него
 * нет; клиентов, денег и сделок он не видит.
 *
 * Кто нажал, решает номер чата: кнопка из чужого чата не найдёт поручения.
 */

import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { Waiting } from '../owner-commands/waiting.js';
import { wallTime } from '../builder/worker/time.js';
import { digestPeriod } from '../mail/digest.js';
import type { NewTask, StaffClock, StaffCommand } from './staff-parse.js';
import type { StaffStore, TaskRow } from './staff-store.js';
import {
  INVITE_DAYS,
  STAFF_MAX,
  TASKS_OPEN_MAX,
  dueOf,
  inviteLink,
  isLate,
  newSecret,
  remindAt,
  secretHash,
  staffName,
  taskLine,
  type StaffMember,
} from './staff.js';
import { dayOf } from './ledger.js';

/** Кнопки владельца. */
export const STAFF_BUTTON = 'cm:y:';
/** Кнопки сотрудника: у него нет аккаунта, поэтому префикс свой. */
export const STAFF_CHAT_BUTTON = 'sf:';
export const EVENING_HOUR = 19;
const EVENING_EVERY = 10 * 60_000;
const DUE_BATCH = 50;
const PURGE_EVERY_MS = 60 * 60_000;
const ACCOUNTS = 1_000;
const LIST = 20;
const CHOICES = 8;
const DAY = 86_400_000;

interface Pending {
  userId: string;
  task: NewTask;
  key: string | null;
  choices: readonly string[];
}

export interface StaffCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => StaffStore | null;
  timeZoneOf: (userId: string) => Promise<string>;
  /** Имя бота Ketner — для ссылки сотруднику. */
  botUsername: () => string;
  /** Как бизнес назвал себя в документах; `null` — не назвал. */
  businessName: (userId: string) => Promise<string | null>;
  canNotify: (userId: string) => boolean;
  /** Владельцу; сбой — исключение. */
  tell: (userId: string, message: CommandReply) => Promise<void>;
  /** Сотруднику; `false` — не дошло. */
  send: (chatId: string, message: CommandReply) => Promise<boolean>;
  link: (path: string) => CommandButton[];
  now?: () => number;
}

const press = (what: string, ...rest: ReadonlyArray<string | number>) =>
  `${STAFF_BUTTON}${[what, ...rest].join(':')}`;
const say = (html: string, buttons: CommandButton[][] = []): CommandReply => ({ html, buttons });
const OUTDATED = say('Кнопка устарела. Напишите поручение ещё раз.');
const CLOSED = 'Это поручение уже закрыто.';
const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export class StaffCommands {
  private readonly now: () => number;
  private readonly pending: Waiting<Pending>;
  private busy = false;
  private purgedAt = 0;
  private eveningAt = 0;

  constructor(private readonly deps: StaffCommandsDeps) {
    this.now = deps.now ?? Date.now;
    this.pending = new Waiting(this.now);
  }

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  /** Из кого выбирает модель и который час у бизнеса. */
  async context(userId: string): Promise<{ members: StaffMember[]; clock: StaffClock }> {
    const [members, timeZone] = await Promise.all([
      this.deps.store()!.members(userId),
      this.deps.timeZoneOf(userId),
    ]);
    const { hour, minute } = wallTime(this.now(), timeZone);
    const two = (value: number) => String(value).padStart(2, '0');
    return {
      members,
      clock: { today: dayOf(this.now(), timeZone), time: `${two(hour)}:${two(minute)}` },
    };
  }

  // ─── Владелец ───────────────────────────────────────────────────────────────

  /** `key` — номер сообщения: Telegram прислал его ещё раз — второго поручения нет. */
  async run(
    userId: string,
    command: StaffCommand,
    key: string | null,
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    switch (command.do) {
      case 'unknown':
        return null;
      case 'open':
        return this.list(userId, command.staffId);
      case 'add':
        return this.add(userId, command.name);
      case 'task': {
        const members = await this.deps.store()!.members(userId);
        const member = members.find(({ id }) => id === command.staffId);
        return member
          ? this.assign(userId, member.id, command, key)
          : this.askWho(userId, command, members, key);
      }
    }
  }

  /** Что уйдёт сотруднику, если голос расслышан верно; `null` — ничего не уйдёт. */
  async planned(userId: string, command: StaffCommand): Promise<string | null> {
    if (command.do === 'add') return `Добавить сотрудника «${staffName(command.name)}»?`;
    if (command.do !== 'task' || !command.name) return null;
    const timeZone = await this.deps.timeZoneOf(userId);
    const due = dueOf(command.due, this.now(), timeZone);
    if (due === 'past') return null;
    const dueAt = due === null ? null : new Date(due).toISOString();
    return `Поручить?\n${staffName(command.name)}: ${taskLine({ text: command.text, dueAt }, this.now(), timeZone)}`;
  }

  private askWho(
    userId: string,
    task: NewTask,
    members: readonly StaffMember[],
    key: string | null,
  ): CommandReply {
    if (members.length === 0 && !task.name) {
      return say('Сотрудников пока нет. Напишите: «Добавь сотрудника Асель».');
    }
    const shown = members.slice(0, CHOICES);
    // Сами id в кнопку не помещаются: у неё 64 байта.
    const token = this.pending.keep({ userId, task, key, choices: shown.map(({ id }) => id) });
    const known = shown.map((member, at) => [
      { text: member.name.slice(0, 40), callback_data: press('p', token, at) },
    ]);
    const fresh =
      task.name && members.length < STAFF_MAX
        ? [
            [
              {
                text: `Добавить «${task.name.slice(0, 40)}»`,
                callback_data: press('n', token),
              },
            ],
          ]
        : [];
    return say(
      task.name
        ? `Не понял, кому поручить: «${staffName(task.name)}» в списке нет или подходят несколько. Кому?`
        : 'Кому поручить?',
      [...known, ...fresh],
    );
  }

  private async assign(
    userId: string,
    staffId: string,
    task: Pick<NewTask, 'text' | 'due'>,
    key: string | null,
  ): Promise<CommandReply> {
    const timeZone = await this.deps.timeZoneOf(userId);
    const due = dueOf(task.due, this.now(), timeZone);
    if (due === 'past') return say('Этот срок уже прошёл. Напишите поручение с новым сроком.');
    const done = await this.give(userId, { staffId, text: task.text, due, key });
    if (!done) {
      return say(
        `Не записал: сотрудника уже нет в списке или открытых поручений больше ${TASKS_OPEN_MAX}.`,
      );
    }
    const line = `${staffName(done.staff)}: ${taskLine(done, this.now(), timeZone)}`;
    const cancel: CommandButton = { text: 'Отменить', callback_data: press('x', done.id) };
    if (done.delivered) return say(`✅ Передал. ${line}`, [[cancel]]);
    if (done.chatId) {
      return say(
        `⚠️ Записал, но сообщение не дошло: бот у сотрудника остановлен. Скажите сами. ${line}`,
        [[cancel]],
      );
    }
    return say(
      `✅ Записал. ${line}\n\n${staffName(done.staff)} ещё не в боте. Передам, как только откроет вашу ссылку.`,
      [[{ text: 'Ссылка для сотрудника', callback_data: press('i', staffId) }], [cancel]],
    );
  }

  /** Записать и отдать сотруднику. `null` — записать нельзя. */
  async give(
    userId: string,
    input: { staffId: string; text: string; due: number | null; key: string | null },
  ): Promise<TaskRow | null> {
    const store = this.deps.store()!;
    const saved = await store.assign(userId, {
      staffId: input.staffId,
      text: input.text,
      dueAt: input.due,
      remindAt: remindAt(input.due, this.now()),
      sourceKey: input.key,
    });
    if (!saved) return null;
    const { task, fresh } = saved;
    return fresh && task.chatId ? { ...task, delivered: await this.deliver(task) } : task;
  }

  private async add(userId: string, name: string): Promise<CommandReply> {
    const secret = newSecret();
    const member = await this.deps.store()!.add(userId, name, secretHash(secret));
    if (!member) return say(`Больше ${STAFF_MAX} сотрудников Ketner не ведёт.`);
    return this.invitation(member.name, secret);
  }

  private invitation(name: string, secret: string): CommandReply {
    const url = inviteLink(this.deps.botUsername(), secret);
    return say(
      `Перешлите ссылку: ${staffName(name)}. Откроет её, нажмёт «Начать» — и сможет получать поручения. Ссылка на одного человека, работает ${INVITE_DAYS} дней.\n\n${url}`,
      [[{ text: '📋 Скопировать ссылку', copy_text: { text: url } }]],
    );
  }

  private async list(userId: string, staffId: string | null): Promise<CommandReply> {
    const store = this.deps.store()!;
    const [all, members, timeZone] = await Promise.all([
      store.open(userId),
      store.members(userId),
      this.deps.timeZoneOf(userId),
    ]);
    const tasks = staffId ? all.filter((task) => task.staffId === staffId) : all;
    const page = this.deps.link('/staff');
    const buttons = page.length > 0 ? [page] : [];
    if (members.length === 0) {
      return say('Сотрудников пока нет. Напишите: «Добавь сотрудника Асель».');
    }
    if (tasks.length === 0) return say('Открытых поручений нет.', buttons);
    return say(
      ['<b>Не сделано</b>', ...this.byStaff(tasks.slice(0, LIST), timeZone)].join('\n') +
        (tasks.length > LIST ? `\n\n…и ещё ${tasks.length - LIST}.` : ''),
      buttons,
    );
  }

  private byStaff(tasks: readonly TaskRow[], timeZone: string): string[] {
    const now = this.now();
    const people = [...new Set(tasks.map(({ staffId }) => staffId))];
    return people.flatMap((id) => {
      const own = tasks.filter((task) => task.staffId === id);
      return [
        `\n${staffName(own[0]!.staff)}:`,
        ...own.map((task) => {
          const mark = isLate(task, now) ? '⏰ ' : task.trouble ? '⚠️ ' : '';
          const note = task.trouble ? ' (не успевает)' : task.delivered ? '' : ' (не передано)';
          return `• ${mark}${taskLine(task, now, timeZone)}${note}`;
        }),
      ];
    });
  }

  /** Кнопка `cm:y:<что>:<id>[:<номер>]`. */
  async button(
    userId: string,
    [what = '', id = '', at = '']: readonly string[],
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const store = this.deps.store()!;
    if (what === 'n' || what === 'p') {
      const wait = this.pending.take(userId, id);
      if (!wait) return OUTDATED;
      if (what === 'p') {
        const staffId = wait.choices[Number(at)];
        return staffId ? this.assign(userId, staffId, wait.task, wait.key) : OUTDATED;
      }
      const member = wait.task.name
        ? await store.add(userId, wait.task.name, secretHash(newSecret()))
        : null;
      return member
        ? this.assign(userId, member.id, wait.task, wait.key)
        : say(`Больше ${STAFF_MAX} сотрудников Ketner не ведёт.`);
    }
    if (what === 'i') {
      const secret = newSecret();
      const member = await store.invite(userId, id, secretHash(secret));
      return member ? this.invitation(member.name, secret) : say('Уже подключён или убран.');
    }
    if (what === 'x' || what === 'd') {
      const task = await this.close(userId, id, what === 'x' ? 'cancelled' : 'done');
      if (!task) return say(CLOSED);
      return say(
        `${what === 'x' ? 'Отменил' : '✅ Отметил как сделанное'}: ${staffName(task.staff)}, ${taskLine({ ...task, dueAt: null }, this.now(), '')}`,
      );
    }
    if (what === 'q' && (id === 'on' || id === 'off')) {
      await store.setEvening(userId, id === 'on');
      return id === 'on'
        ? say('Итог дня снова будет приходить около 19:00.')
        : say('Итог дня больше не пришлю. Напоминания и просроченное — как раньше.', [
            [{ text: 'Присылать снова', callback_data: press('q', 'on') }],
          ]);
    }
    if (what === 'r') {
      const gone = await store.remove(userId, id);
      return say(
        gone
          ? `Убрал: ${staffName(gone.name)}. Бот больше не пишет и не отвечает этому человеку.`
          : 'Такого сотрудника уже нет.',
      );
    }
    return OUTDATED;
  }

  /** Владелец закрыл поручение; отменённое — сказать сотруднику, если тот его получил. */
  async close(userId: string, id: string, status: 'done' | 'cancelled'): Promise<TaskRow | null> {
    const task = await this.deps.store()!.close(userId, id, status);
    if (task && status === 'cancelled' && task.chatId && task.delivered) {
      const line = taskLine({ ...task, dueAt: null }, this.now(), '');
      await this.quietly(() => this.deps.send(task.chatId!, say(`Отменено: ${line}`)));
    }
    return task;
  }

  // ─── Сотрудник ──────────────────────────────────────────────────────────────

  private async deliver(task: TaskRow, title = 'Новое поручение'): Promise<boolean> {
    const store = this.deps.store()!;
    const timeZone = await this.deps.timeZoneOf(task.userId);
    // Другая отправка того же поручения опередила: второе сообщение не нужно.
    if (!task.delivered && !(await store.takeDelivery(task.id))) return true;
    const sent = await this.quietly(() =>
      this.deps.send(
        task.chatId!,
        say(`<b>${title}</b>\n${taskLine(task, this.now(), timeZone, true)}`, [this.answers(task)]),
      ),
    );
    if (!sent && !task.delivered) await store.undelivered(task.id);
    return sent === true;
  }

  private answers({ id, trouble }: Pick<TaskRow, 'id' | 'trouble'>): CommandButton[] {
    return [
      { text: '✅ Сделано', callback_data: `${STAFF_CHAT_BUTTON}d:${id}` },
      ...(trouble ? [] : [{ text: 'Не успеваю', callback_data: `${STAFF_CHAT_BUTTON}t:${id}` }]),
    ];
  }

  /** `/start staff_<секрет>` в личном чате. */
  async join(chatId: string, secret: string, username: string | null): Promise<CommandReply> {
    const store = this.deps.store();
    const joined = store ? await store.join(secretHash(secret), chatId) : null;
    if (joined === 'same') {
      return say('Вы уже подключены к этому бизнесу. Поручения приходят в этот чат.');
    }
    if (!joined || !this.deps.enabledFor(joined.userId)) {
      return say(
        'Ссылка не работает: она на один раз и на неделю. Попросите у руководителя новую.',
      );
    }
    const { userId, member } = joined;
    const business = await this.deps.businessName(userId).catch(() => null);
    const who = username ? ` (${staffName(`@${username}`)})` : '';
    await this.quietly(async () => {
      if (!this.deps.canNotify(userId)) return;
      await this.deps.tell(
        userId,
        say(`✅ ${staffName(member.name)} теперь в боте${who}.`, [
          [{ text: 'Это не тот человек — убрать', callback_data: press('r', member.id) }],
        ]),
      );
    });
    // Поручения, которые ждали подключения, — сразу после приветствия.
    const waiting = (await store!.ofChat(chatId)).filter(
      (task) => task.userId === userId && !task.delivered,
    );
    setImmediate(() => {
      void (async () => {
        for (const task of waiting) await this.deliver(task);
      })().catch((error: unknown) => {
        console.error(`[skills] поручения не переданы: ${errorName(error)}`);
      });
    });
    return say(
      [
        `Здравствуйте, ${staffName(member.name)}! Сюда будут приходить поручения${business ? ` от «${staffName(business)}»` : ' от руководителя'}.`,
        'Отвечайте кнопками: «Сделано» или «Не успеваю». Руководитель видит ваши ответы. Другой вашей переписки он не видит.',
        'Список поручений — напишите сюда что угодно. Отключиться — /stop.',
      ].join('\n\n'),
    );
  }

  /** Любое сообщение сотрудника; `null` — этот чат ни у кого не работает. */
  async message(chatId: string, text: string): Promise<CommandReply | null> {
    const store = this.deps.store();
    // База не ответила — незнакомцу бот всё равно ответит как обычно.
    const places = (store && (await this.quietly(() => store.places(chatId)))) ?? [];
    if (places.length === 0) return null;
    if (/^\/stop\b/u.test(text)) {
      const left = await store!.leave(chatId);
      for (const { userId, name } of left) {
        await this.quietly(async () => {
          if (!this.open(userId) || !this.deps.canNotify(userId)) return;
          await this.deps.tell(
            userId,
            say(`${staffName(name)} больше не получает поручения: бот отключён.`),
          );
        });
      }
      return say('Готово, поручения больше не приходят. Вернуться можно по новой ссылке.');
    }
    const open = places.filter(({ userId }) => this.open(userId)).map(({ userId }) => userId);
    if (open.length === 0) return null;
    const tasks = (await store!.ofChat(chatId)).filter(({ userId }) => open.includes(userId));
    if (tasks.length === 0) {
      return say('Открытых поручений нет. Новое придёт сюда само.\n\nОтключиться — /stop.');
    }
    const zones = new Map<string, string>();
    for (const userId of new Set(tasks.map((task) => task.userId))) {
      zones.set(userId, await this.deps.timeZoneOf(userId));
    }
    const shown = tasks.slice(0, CHOICES);
    return say(
      [
        '<b>Ваши поручения</b>',
        ...shown.map(
          (task, at) => `${at + 1}. ${taskLine(task, this.now(), zones.get(task.userId)!)}`,
        ),
        ...(tasks.length > CHOICES ? [`…и ещё ${tasks.length - CHOICES}.`] : []),
        '',
        'Я передаю руководителю только кнопки, текст — нет.',
      ].join('\n'),
      shown.map((task, at) =>
        this.answers(task).map((button) => ({ ...button, text: `${button.text} · ${at + 1}` })),
      ),
    );
  }

  /** Кнопка сотрудника `sf:d:<id>` или `sf:t:<id>`. */
  async answer(chatId: string, data: string): Promise<CommandReply> {
    const [, what, id = ''] = data.split(':');
    const store = this.deps.store();
    if (!store || (what !== 'd' && what !== 't')) return say(CLOSED);
    const task = await store.answer(chatId, id, what === 'd' ? 'done' : 'trouble');
    if (!task || !this.open(task.userId)) return say('Уже отмечено или поручение отменили.');
    const line = taskLine({ ...task, dueAt: null }, this.now(), '');
    if (what === 'd') return say(`✅ Сделано: ${line}`);
    const timeZone = await this.deps.timeZoneOf(task.userId);
    await this.quietly(async () => {
      if (!this.deps.canNotify(task.userId)) return;
      await this.deps.tell(
        task.userId,
        say(
          `⚠️ ${staffName(task.staff)} не успевает: ${taskLine(task, this.now(), timeZone)}`,
          this.ownerAnswers(task.id),
        ),
      );
    });
    return say(`Передал руководителю, что не успеваете: ${line}`, [
      [{ text: '✅ Сделано', callback_data: `${STAFF_CHAT_BUTTON}d:${task.id}` }],
    ]);
  }

  private ownerAnswers = (id: string): CommandButton[][] => [
    [
      { text: 'Уже сделано', callback_data: press('d', id) },
      { text: 'Отменить поручение', callback_data: press('x', id) },
    ],
  ];

  // ─── По времени ─────────────────────────────────────────────────────────────

  /** За час до срока — сотруднику, в срок — владельцу, вечером — итог. */
  async sweep(): Promise<void> {
    const store = this.deps.store();
    if (!store || this.busy) return;
    this.busy = true;
    try {
      for (const { task, late } of await store.claimDue(DUE_BATCH)) {
        if (!this.open(task.userId)) continue;
        await this.quietly(() => (late ? this.tellLate(task) : this.remind(task)));
      }
      await this.evening(store);
      if (this.now() - this.purgedAt >= PURGE_EVERY_MS) {
        await store.purge();
        this.purgedAt = this.now();
      }
    } finally {
      this.busy = false;
    }
  }

  private async remind(task: TaskRow): Promise<void> {
    // Ещё не подключился: скажем владельцу в срок.
    if (task.chatId) await this.deliver(task, 'Скоро срок');
  }

  private async tellLate(task: TaskRow): Promise<void> {
    if (!this.deps.canNotify(task.userId)) return;
    const timeZone = await this.deps.timeZoneOf(task.userId);
    const why = task.delivered ? '' : ' Поручение до сотрудника не дошло.';
    await this.deps.tell(
      task.userId,
      say(
        `⏰ Не отмечено как сделанное. ${staffName(task.staff)}: ${taskLine(task, this.now(), timeZone)}.${why}`,
        this.ownerAnswers(task.id),
      ),
    );
  }

  private async evening(store: StaffStore): Promise<void> {
    const now = this.now();
    if (now - this.eveningAt < EVENING_EVERY) return;
    this.eveningAt = now;
    for (const userId of await store.accounts(ACCOUNTS)) {
      if (!this.open(userId) || !this.deps.canNotify(userId)) continue;
      await this.quietly(async () => {
        const timeZone = await this.deps.timeZoneOf(userId);
        const today = digestPeriod(now, EVENING_HOUR, timeZone)?.today;
        if (!today) return;
        if (!(await store.evening(userId))) return;
        const [done, open] = await Promise.all([
          store.doneSince(userId, now - DAY),
          store.open(userId),
        ]);
        const doneToday = done.filter(
          ({ finishedAt }) => dayOf(Date.parse(finishedAt!), timeZone) === today,
        );
        const late = open.filter((task) => isLate(task, now));
        // Говорить не о чем: сегодня ничего не сделано и ничего не просрочено.
        if (doneToday.length + late.length === 0) return;
        if (!(await store.claimDay(userId, today))) return;
        await this.deps.tell(userId, this.summary(doneToday, late, open.length, timeZone));
      });
    }
  }

  private summary(
    done: readonly TaskRow[],
    late: readonly TaskRow[],
    open: number,
    timeZone: string,
  ): CommandReply {
    const part = (title: string, tasks: readonly TaskRow[]) =>
      tasks.length > 0
        ? `\n\n<b>${title}: ${tasks.length}</b>${this.byStaff(tasks.slice(0, LIST), timeZone).join('\n')}`
        : '';
    const page = this.deps.link('/staff');
    return say(
      `<b>Поручения за день</b>${part(
        'Сделано',
        done.map((task) => ({ ...task, dueAt: null, trouble: false, delivered: true })),
      )}${part('Просрочено', late)}\n\nВсего не сделано: ${open}`,
      [
        ...(page.length > 0 ? [page] : []),
        [{ text: 'Не присылать итог дня', callback_data: press('q', 'off') }],
      ],
    );
  }

  private async quietly<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (error) {
      console.error(`[skills] сообщение о поручении не ушло: ${errorName(error)}`);
      return null;
    }
  }
}

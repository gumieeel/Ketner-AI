import assert from 'node:assert/strict';
import test from 'node:test';
import type { OwnerNoticeDeps } from '../google/delivery-runtime.js';
import { scenarioTabId } from '../google/scenario-sheet.js';
import { GoogleSheetsError } from '../google/sheets.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { createFakeScenarioSheets } from '../testing/fake-scenario-sheets.js';
import { openTestSql } from '../testing/sql.js';
import {
  AI_REPLIES_PER_DAY,
  ROW_UNDO_MS,
  scenarioActions,
  undoAction,
  undoable,
} from './actions.js';
import type { ScenarioSpec } from './format.js';
import { ScenarioRunner } from './runner.js';
import { ScenarioStore } from './store.js';

/** Настоящие обработчики и исполнитель; Google, Telegram и почта — подставные. */

const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Заявки <сайт>',
  event: { type: 'form.submitted' },
  steps: [
    {
      key: 'row',
      do: 'sheet.append_row',
      values: [
        { column: 'Имя', value: '{event.name}' },
        { column: 'Контакт', value: '{event.contact}' },
      ],
      approval: 'auto',
    },
    { key: 'tell', do: 'owner.notify', include: ['event.name', 'event.contact'] },
  ],
};

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
  );
  const time = { now: Date.parse('2026-12-24T10:00:00.000Z') };
  const store = new ScenarioStore(sql.runner, () => time.now);
  const google = createFakeScenarioSheets();
  const world = {
    /** Код поломки подключения или `null`. */
    broken: null as string | null,
    spreadsheetId: 'sheet-1',
    telegram: 'ok' as 'ok' | 'down' | 'none',
    mail: true,
  };
  const sent: Array<[string, string]> = [];
  const notice: OwnerNoticeDeps = {
    ownerEmail: () => (world.mail ? 'owner@example.com' : null),
    mailer: {
      kind: 'smtp',
      send: async (letter: { subject: string; text: string; html?: string }) => {
        sent.push(['mail', `${letter.subject}\n${letter.text}`]);
      },
    } as unknown as NonNullable<OwnerNoticeDeps['mailer']>,
    telegram: {
      canNotify: () => world.telegram !== 'none',
      notifyOwner: async (_userId, html) => {
        if (world.telegram === 'down') throw new Error('нет связи');
        sent.push(['telegram', html]);
      },
    },
    log: () => undefined,
  };
  const deps = {
    sheets: {
      withSheet: (async (_userId, run) => {
        if (world.broken) return { ok: false, code: world.broken, retry: true };
        try {
          return {
            ok: true,
            value: await run({ accessToken: 'token', spreadsheetId: world.spreadsheetId }),
          };
        } catch (error) {
          if (!(error instanceof GoogleSheetsError)) throw error;
          return { ok: false, code: error.code, retry: true };
        }
      }) as Parameters<typeof scenarioActions>[0]['sheets']['withSheet'],
    },
    notice,
    fetchImpl: google.fetchImpl,
    now: () => time.now,
  };
  const runner = new ScenarioRunner({
    store,
    handlers: scenarioActions(deps),
    languageOf: () => 'ru',
    askOwner: async () => undefined,
    onFailed: async () => undefined,
    now: () => time.now,
  });
  const made = await store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec,
    source: 'described',
    createdBy: 'ai',
  });
  let count = 0;
  const go = async (mode: 'live' | 'trial' = 'live') => {
    count += 1;
    const run = (await store.startRun({
      userId: 'u-a',
      scenarioId: made.id,
      scenarioVersion: 1,
      mode,
      eventKey: `form:${count}`,
      data: { 'event.name': 'Айгерим <b>', 'event.contact': '+7 700 000 00 00' },
    }))!;
    await runner.kick(run.id);
    return run;
  };
  const enable = async () => {
    await store.trialPassed('u-a', made.id, 1);
    await store.enable('u-a', made.id, made.version, 1);
  };
  const action = async (runId: string, stepKey: string) =>
    (await store.actionsOf(runId)).find((item) => item.stepKey === stepKey)!;
  const rows = () => google.tabs.get(scenarioTabId(made.id))?.rows ?? [];
  return { sql, time, store, google, world, sent, deps, runner, made, go, enable, action, rows };
}

test('проба: строка с пометкой и уведомление с пометкой; «убрать строку» её убирает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const run = await env.go('trial');
  assert.deepEqual(env.rows()[1]!.slice(0, 3), ['Айгерим <b>', '+7 700 000 00 00', 'Проба']);
  assert.equal(env.sent.length, 1);
  const [channel, html] = env.sent[0]!;
  assert.equal(channel, 'telegram');
  assert.match(html, /^<b>Проба: Заявки &#60;сайт&#62;<\/b>/);
  assert.ok(html.includes('Айгерим &#60;b&#62;'), 'текст клиента экранирован');
  assert.ok((await env.store.versionOf('u-a', env.made.id, 1))!.trialPassedAt);

  const row = await env.action(run.id, 'row');
  assert.match(row.targetUrl ?? '', /^https:\/\/docs\.google\.com\/.+#gid=\d+$/);
  assert.deepEqual(await undoAction({ ...env.deps, store: env.store }, 'u-b', row.id), {
    result: 'not_available',
  });
  assert.deepEqual(await undoAction({ ...env.deps, store: env.store }, 'u-a', row.id), {
    result: 'undone',
  });
  assert.equal(env.rows().length, 1);
  assert.deepEqual(await undoAction({ ...env.deps, store: env.store }, 'u-a', row.id), {
    result: 'not_available',
  });
});

test('ответ Google потерялся: строка одна, итог верный', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.enable();
  env.google.state.nextWrite = 'lost';
  const written = await env.go();
  assert.equal((await env.action(written.id, 'row')).status, 'done');
  assert.equal(env.rows().length, 2);

  env.google.state.nextWrite = 'lost_before';
  const again = await env.go();
  assert.equal(env.rows().length, 2, 'не записалась');
  env.time.now += 2 * 60_000;
  await env.runner.sweep();
  assert.equal((await env.action(again.id, 'row')).status, 'done');
  assert.equal(env.rows().length, 3);
  assert.equal(env.sent.length, 2, 'уведомление — по одному на заявку');
});

test('таблица отключена: строка ждёт, после починки записывается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.enable();
  env.world.broken = 'reconnect_required';
  const run = await env.go();
  assert.equal(env.rows().length, 0);
  env.world.broken = null;
  env.time.now += 2 * 60_000;
  await env.runner.sweep();
  assert.equal((await env.action(run.id, 'row')).status, 'done');

  env.world.broken = 'sheet_missing';
  const trial = await env.go('trial');
  const failed = await env.action(trial.id, 'row');
  assert.deepEqual([failed.status, failed.errorCode], ['failed', 'sheet_missing'], 'причина видна');
});

test('уведомление: Telegram не принял — письмо; нет ни одного канала — видно в журнале', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.enable();
  env.world.telegram = 'down';
  await env.go();
  assert.equal(env.sent[0]![0], 'mail');
  assert.ok(env.sent[0]![1].includes('Айгерим <b>'), 'в тексте письма — как есть');

  env.world.telegram = 'none';
  env.world.mail = false;
  const run = await env.go();
  const tell = await env.action(run.id, 'tell');
  assert.deepEqual([tell.status, tell.errorCode], ['failed', 'no_channel']);
});

test('отмена: изменённую строку не трогаем, срок — 30 дней, прежняя таблица — своя причина', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.enable();
  const undo = async (runId: string) =>
    undoAction({ ...env.deps, store: env.store }, 'u-a', (await env.action(runId, 'row')).id);
  const run = await env.go();
  env.rows()[1]![1] = 'другой номер';
  const changed = await undo(run.id);
  assert.equal(changed.result, 'changed');
  assert.equal(env.rows().length, 2);

  const second = await env.go();
  env.world.spreadsheetId = 'sheet-2';
  env.google.state.readStatus = 404;
  assert.deepEqual(await undo(second.id), { result: 'failed', code: 'old_sheet' });
  env.google.state.readStatus = 200;
  env.time.now += ROW_UNDO_MS + 1;
  assert.deepEqual(await undo(second.id), { result: 'not_available' });
});

const replySpec: ScenarioSpec = {
  ...spec,
  steps: [
    { key: 'hello', do: 'message.send', write: 'Ответь на вопрос', approval: 'owner' },
    { key: 'tell', do: 'owner.notify', include: ['event.name'] },
  ],
};

async function replies(t: test.TestContext) {
  const env = await setup(t);
  if (!env) return null;
  const state = { buttons: true, composed: 0, ai: true };
  const shown: Array<{ html: string; buttons: ReadonlyArray<{ text: string; url: string }> }> = [];
  const runner = new ScenarioRunner({
    store: env.store,
    handlers: scenarioActions(
      {
        ...env.deps,
        reply: {
          composeReply: async ({ allowModel }) => {
            if (!allowModel) return { text: 'Шаблон', ai: false };
            state.composed += 1;
            return { text: 'Здравствуйте! 2 200 ₽ & удобно?', ai: state.ai };
          },
          sendWithLinks: async (_userId, html, buttons) => {
            if (!state.buttons) throw new Error('BUTTON_URL_INVALID');
            shown.push({ html, buttons });
          },
        },
      },
      () => env.store,
    ),
    languageOf: () => 'ru',
    askOwner: async () => assert.fail('готовый ответ согласия не ждёт'),
    onFailed: async () => undefined,
    now: () => env.time.now,
  });
  const made = await env.store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec: replySpec,
    source: 'starter',
    createdBy: 'starter',
  });
  let count = 0;
  const lead = async (contact: string | null, mode: 'live' | 'trial' = 'live') => {
    count += 1;
    const run = (await env.store.startRun({
      userId: 'u-a',
      scenarioId: made.id,
      scenarioVersion: 1,
      mode,
      eventKey: `lead:${count}`,
      data: {
        'event.name': 'Айгерим <a href="x">',
        ...(contact ? { 'event.contact': contact } : {}),
      },
    }))!;
    await runner.kick(run.id);
    return { run, action: await env.action(run.id, 'hello') };
  };
  await lead(null, 'trial');
  await env.store.enable('u-a', made.id, made.version, 1);
  return { ...env, state, shown, runner, lead };
}

test('готовый ответ: кнопки открывают чат с клиентом, в журнале — черновик, а не отправленное', async (t) => {
  const env = await replies(t);
  if (!env) return;
  assert.match(env.shown[0]!.html, /^<b>Проба: /);
  assert.deepEqual(env.shown[0]!.buttons, [], 'номера нет — и кнопок нет');
  const { action } = await env.lead('8 (700) 000-00-00, a@example.com');
  const { html, buttons } = env.shown.at(-1)!;
  assert.ok(html.includes('Имя: Айгерим &#60;a href=') && !html.includes('<a href="x"'));
  assert.match(html, /<code>Здравствуйте! 2 200 ₽ &#38; удобно\?<\/code>/);
  const text = encodeURIComponent('Здравствуйте! 2 200 ₽ & удобно?');
  assert.deepEqual(buttons, [
    { text: 'WhatsApp', url: `https://wa.me/77000000000?text=${text}` },
    { text: 'Telegram', url: `https://t.me/+77000000000?text=${text}` },
  ]);
  assert.equal(action.action, 'reply.draft');
  assert.equal(action.status, 'done');
  const counted = async (id: string) =>
    (await env.sql.runner.query(`SELECT counted FROM ai_actions WHERE id = $1`, [id]))[0];
  assert.deepEqual(await counted(action.id), { counted: true });
  env.state.ai = false;
  const plain = await env.lead('+77000000001');
  assert.deepEqual(await counted(plain.action.id), { counted: false }, 'шаблон не считаем');
  assert.equal(await env.store.actionsThisMonth('u-a'), 1);
  env.time.now += 31 * 24 * 60 * 60_000;
  assert.equal(await env.store.actionsThisMonth('u-a'), 0, 'новый месяц — с нуля');
});

test('готовый ответ: кнопки не приняты — ссылки в тексте; связи нет — письмо; потом тот же текст', async (t) => {
  const env = await replies(t);
  if (!env) return;
  env.state.buttons = false;
  await env.lead('+7 700 000 00 00');
  const [, html] = env.sent.find(([, body]) => body.includes('Готовый ответ'))!;
  assert.match(html, /<a href="https:&#47;&#47;wa\.me|<a href="https:\/\/wa\.me\/77000000000">/);
  env.world.telegram = 'down';
  env.sent.length = 0;
  await env.lead('+7 700 000 00 01');
  assert.match(env.sent[0]![1], /WhatsApp: https:\/\/wa\.me\/77000000001\?text=/);

  env.world.mail = false;
  const before = env.state.composed;
  const { run } = await env.lead('+7 700 000 00 02');
  assert.equal((await env.action(run.id, 'hello')).status, 'waiting_owner', 'повторим позже');
  env.world.telegram = 'ok';
  env.time.now += 2 * 60_000;
  await env.runner.sweep();
  assert.equal((await env.action(run.id, 'hello')).status, 'done');
  assert.equal(env.state.composed, before + 1, 'модель второй раз не спрашивали');
});

test('длинная заявка: строка и уведомление доходят целиком, журнал хранит сокращённое', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const long = 'ж'.repeat(1_000);
  const wide: ScenarioSpec = {
    ...spec,
    steps: [
      {
        key: 'row',
        do: 'sheet.append_row',
        values: Array.from({ length: 6 }, (_, at) => ({
          column: `Поле ${at}`,
          value: '{event.question}',
        })),
        approval: 'auto',
      },
    ],
  };
  const made = await env.store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec: wide,
    source: 'described',
    createdBy: 'ai',
  });
  const run = (await env.store.startRun({
    userId: 'u-a',
    scenarioId: made.id,
    scenarioVersion: 1,
    mode: 'trial',
    eventKey: 'form:long',
    data: { 'event.question': long },
  }))!;
  await env.runner.kick(run.id);
  const action = await env.action(run.id, 'row');
  assert.equal(action?.status, 'done');
  const cells = env.google.tabs.get(scenarioTabId(made.id))!.rows[1]!;
  assert.equal(cells[0], long);
  const kept = action.details.cells as string[];
  assert.equal(kept.length, 6);
  assert.ok(kept[0]!.startsWith('жжж') && kept[0]!.endsWith('…'));
  // Сверить строку с сокращённой записью нельзя: «вы её меняли» было бы неправдой.
  assert.equal(undoable(action, env.time.now), false);
});

test('готовый ответ: сверх дневного предела — шаблон без модели, заявка доходит', async (t) => {
  const env = await replies(t);
  if (!env) return;
  // Проба из replies() уже заняла одно место.
  await env.sql.runner.query(
    `INSERT INTO ai_actions (id, user_id, agent_id, scenario_id, step_key, action, origin, status, details,
       created_at, updated_at)
     SELECT 'ac' || lpad(n::text, 24, '0'), user_id, agent_id, scenario_id, step_key, action, origin, status, details,
       created_at, updated_at
       FROM ai_actions, generate_series(1, $1::int) n WHERE action = 'reply.draft'`,
    [AI_REPLIES_PER_DAY - 2],
  );
  const before = env.state.composed;
  await env.lead('+77000000000');
  assert.equal(env.state.composed, before + 1);
  const { action } = await env.lead('+77000000001');
  assert.equal(env.state.composed, before + 1);
  assert.equal(action.details.text, 'Шаблон');
  assert.match(env.shown.at(-1)!.html, /77000000001[\s\S]*уже 100 ответов/);
  assert.doesNotMatch(env.shown.at(-2)!.html, /уже 100 ответов/);
  env.time.now += 25 * 60 * 60_000;
  await env.lead('+77000000002');
  assert.equal(env.state.composed, before + 2, 'на следующий день — снова моделью');
});

test('две отмены сразу: удаляется ровно своя строка, соседние целы', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.enable();
  const ids: string[] = [];
  for (let count = 0; count < 3; count += 1) {
    ids.push((await env.action((await env.go()).id, 'row')).id);
  }
  const undo = (id: string) => undoAction({ ...env.deps, store: env.store }, 'u-a', id);
  const left = () =>
    env
      .rows()
      .slice(1)
      .map((row) => row.at(-1));
  assert.deepEqual(left(), ids);
  const extra = (await env.action((await env.go()).id, 'row')).id;
  env.google.state.writeDelayMs = 100;

  // Двойное нажатие на одну строку.
  assert.deepEqual(await Promise.all([undo(ids[0]!), undo(ids[0]!)]), [
    { result: 'undone' },
    { result: 'undone' },
  ]);
  assert.deepEqual(left(), [...ids.slice(1), extra]);

  // Соседние строки одновременно: удаление первой сдвигает вторую.
  await Promise.all([undo(ids[1]!), undo(ids[2]!)]);
  assert.deepEqual(left(), [extra]);
});

test('отмена не удалась — занятое место освобождается, сервер упал — освободится само', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.enable();
  const { id } = await env.action((await env.go()).id, 'row');
  const undo = () => undoAction({ ...env.deps, store: env.store }, 'u-a', id);
  env.world.broken = 'unavailable';
  assert.equal((await undo()).result, 'failed');
  env.world.broken = null;

  assert.equal(await env.store.claimUndo('u-b', id), 'not_available', 'чужое');
  assert.equal(await env.store.claimUndo('u-a', id), 'claimed');
  assert.equal(await env.store.claimUndo('u-a', id), 'busy');
  env.time.now += 4 * 60_000;
  assert.deepEqual(await undo(), { result: 'undone' });
  assert.equal(env.rows().length, 1);
});

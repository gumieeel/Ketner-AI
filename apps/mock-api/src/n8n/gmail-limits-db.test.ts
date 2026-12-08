import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import {
  MESSAGE_SEND_ACTION,
  N8N_DELIVERY,
  PostgresDeliveryJournal,
  type DeliveryEffect,
  type SendLimits,
} from '../google/delivery-journal.js';

// Ограничения писем Gmail в Postgres (docs/N8N_GOOGLE_TEMPLATES.md, 4.1): проверка и отправка под
// блокировкой агента, адрес — из bot_leads. Предложение 0019 тест применяет сам: в списке миграций
// его нет до согласия владельца.
const proposal = readFileSync(
  new URL('../../../../docs/n8n/0019_template_approval.proposal.sql', import.meta.url),
  'utf8',
);
const DEPLOYMENT = 'dep_gmail_aaaaaaaaaaaa';
const USER = 'u-g';
const AGENT = 'sol-g';

test('письма Gmail в Postgres: один адрес — одно письмо, суточный предел, без сверки', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(proposal);
  const q = (text: string, params: unknown[] = []) => sql.runner.query(text, params);
  await q(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ($1, $2, 'customer_bot', 'active', 'Агент', 1, 1, 'customer_bot')`,
    [AGENT, USER],
  );
  const journal = new PostgresDeliveryJournal(sql.runner, N8N_DELIVERY, (run) =>
    sql.db.transaction((tx) => run(tx)),
  );
  const now = Date.now();
  const limits = (recipient: string, dailyLimit = 30): SendLimits => ({
    solutionId: AGENT,
    recipient,
    recipientSince: now - 24 * 3_600_000,
    daySince: now - 3_600_000,
    dailyLimit,
  });
  const lead = async (id: string, contact: string): Promise<DeliveryEffect> => {
    await q(
      `INSERT INTO bot_leads (id, solution_id, user_id, name, contact, status)
             VALUES ($1, $2, $3, 'Анна', $4, 'new')`,
      [id, AGENT, USER, contact],
    );
    const { effect } = await journal.start({
      userId: USER,
      solutionId: AGENT,
      leadId: id,
      subject: `${DEPLOYMENT}:${id}`,
      action: MESSAGE_SEND_ACTION,
      authorizedBy: `template_approval:${DEPLOYMENT}`,
    });
    assert.equal(effect?.status, 'reserved');
    assert.equal(effect?.action, MESSAGE_SEND_ACTION);
    return effect!;
  };

  // Две одновременные заявки на один адрес: под блокировкой уходит одно письмо.
  const [a, b] = await Promise.all([
    lead('l1', 'Anna@example.com'),
    lead('l2', ' anna@example.com '),
  ]);
  const results = await Promise.all([
    journal.dispatchLimited(a, limits('anna@example.com')),
    journal.dispatchLimited(b, limits('anna@example.com')),
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ['dispatched', 'limited']);
  const limited = results.find((result) => result.kind === 'limited');
  assert.equal(limited?.kind === 'limited' && limited.code, 'recipient_recent');
  const rows = await q(
    `SELECT status, failure_stage, result_meta ->> 'code' AS code, authorized_by
       FROM execution_effects ORDER BY status`,
  );
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      {
        status: 'dispatched',
        failure_stage: null,
        code: null,
        authorized_by: `template_approval:${DEPLOYMENT}`,
      },
      {
        status: 'failed',
        failure_stage: 'before_dispatch',
        code: 'recipient_recent',
        authorized_by: `template_approval:${DEPLOYMENT}`,
      },
    ],
  );

  // Суточный предел (здесь 2): третий адрес за сутки — daily_limit.
  const sent = results.find((result) => result.kind === 'dispatched');
  assert.ok(sent?.kind === 'dispatched');
  await journal.markUnknown(sent.effect);
  const c = await lead('l3', 'boris@example.com');
  assert.equal(
    (await journal.dispatchLimited(c, limits('boris@example.com', 2))).kind,
    'dispatched',
  );
  const d = await lead('l4', 'vera@example.com');
  const over = await journal.dispatchLimited(d, limits('vera@example.com', 2));
  assert.equal(over.kind === 'limited' && over.code, 'daily_limit');

  // Письмо с неясным исходом обход не берёт: сверки у Gmail нет.
  const due = await journal.due(now + 3_600_000, 50);
  assert.deepEqual(
    due.filter((effect) => effect.status === 'unknown'),
    [],
  );

  // Владелец: «не дошло» → новый шаг с тем же действием и одобрением.
  const unknown = await journal.latest(USER, `${DEPLOYMENT}:l1`);
  const l1 =
    unknown?.status === 'unknown' ? unknown : await journal.latest(USER, `${DEPLOYMENT}:l2`);
  assert.equal(l1?.status, 'unknown');
  const resolved = await journal.fail(l1!, { code: 'owner_resend', retry: false }, 'owner_resend');
  assert.equal(resolved?.status, 'failed');
  const next = await journal.newStep(resolved!, 'n8n_run_r1');
  assert.equal(next?.stepKey, 'n8n_run_r1');
  assert.equal(next?.action, MESSAGE_SEND_ACTION);
  const authorized = await q(
    `SELECT authorized_by FROM execution_effects WHERE step_key = 'n8n_run_r1'`,
  );
  assert.equal(authorized[0]?.authorized_by, `template_approval:${DEPLOYMENT}`);

  // Без транзакции лимиты не проверить: письмо не уходит, шаг ждёт повтора.
  const bare = new PostgresDeliveryJournal(sql.runner, N8N_DELIVERY);
  const e = await lead('l5', 'gleb@example.com');
  assert.deepEqual(await bare.dispatchLimited(e, limits('gleb@example.com')), { kind: 'lost' });
  const waiting = await journal.latest(USER, `${DEPLOYMENT}:l5`);
  assert.deepEqual(waiting?.resultMeta, { code: 'limits_unavailable', retry: true });
});

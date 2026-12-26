import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0022 (docs/agent-worker/0022_agent_worker.proposal.sql, docs/AGENT_WORKER_V1.md, раздел 10)
// одобрена владельцем 13.12.2026 с правкой «срок решения по ожидающим изменениям». Тест: запись в
// списке дословно совпадает с предложением; в Postgres — что принимается и что отвергается;
// удаление разговора оставляет записи; откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/agent-worker/${name}`, import.meta.url), 'utf8');
const proposal = doc('0022_agent_worker.proposal.sql');
const rollback = doc('0022_agent_worker.rollback.sql');
const later = readFileSync(
  new URL('../../../../docs/online-booking/0032_online_booking.rollback.sql', import.meta.url),
  'utf8',
);
const MARKER = '-- 1. Записи клиентов.';

test('0022: после 0021, перед 0023, текст после заголовка дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0022_agent_worker');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0021_amocrm_provider');
  assert.equal(MIGRATIONS[index + 1]?.id, '0023_conversation_takeover');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // Раздел 10 документа показывает тот же текст — документ и миграция не расходятся.
  const design = readFileSync(
    new URL('../../../../docs/AGENT_WORKER_V1.md', import.meta.url),
    'utf8',
  );
  assert.ok(design.includes(proposal.replace(/\n+$/, '')), 'AGENT_WORKER_V1.md, раздел 10');
  // String.raw: обратная косая черта в регулярном выражении authorized_by не потерялась.
  assert.ok(entry.sql.includes(String.raw`^standing_permission:booking\.(change|reminder)$`));
});

const id = (letter: string) => `bk${letter.repeat(24)}`;

test('0022 в Postgres: записи, сроки решения, контакт на сайте, журнал по записи; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  const rejects = async (label: string, text: string, constraint: string) => {
    await assert.rejects(
      () => q(text),
      (error: Error) => error.message.includes(constraint),
      `${label}: ожидалось ${constraint}`,
    );
  };

  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-w', 'u-w', 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-w', 'sol-w', 'u-w', 'v_visitor0000001')`);
  const booking = (columns: Record<string, string>) => {
    const row: Record<string, string> = {
      user_id: `'u-w'`,
      solution_id: `'sol-w'`,
      channel: `'telegram'`,
      service_key: `'cut'`,
      service_name: `'Стрижка'`,
      starts_at: `now() + interval '1 day'`,
      ends_at: `now() + interval '1 day 1 hour'`,
      customer_name: `'Анна'`,
      ...columns,
    };
    return `INSERT INTO agent_bookings (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
  };

  // Допустимые состояния.
  await q(
    booking({
      id: `'${id('a')}'`,
      conversation_id: `'conv-w'`,
      channel: `'web'`,
      customer_contact: `'+79000000000'`,
      status: `'confirmed'`,
      confirmed_by: `'auto'`,
    }),
  );
  await q(
    booking({
      id: `'${id('b')}'`,
      conversation_id: `'conv-w'`,
      status: `'awaiting_owner'`,
      pending_change: `'create'`,
      decision_until: `now() + interval '2 hours'`,
    }),
  );
  // Ожидающая отмена подтверждённой записи и ожидающий перенос — со сроком решения.
  await q(
    `UPDATE agent_bookings SET pending_change = 'cancel', decision_until = now() + interval '2 hours'
     WHERE id = '${id('a')}'`,
  );
  await q(
    booking({
      id: `'${id('c')}'`,
      status: `'awaiting_owner'`,
      pending_change: `'reschedule'`,
      decision_until: `now() + interval '2 hours'`,
      rescheduled_from: `'${id('a')}'`,
    }),
  );
  // Срок истёк: отмена не применена — изменение снято, запись подтверждена как была.
  await q(
    `UPDATE agent_bookings SET pending_change = NULL, decision_until = NULL WHERE id = '${id('a')}'`,
  );
  await q(
    `UPDATE agent_bookings SET status = 'expired', pending_change = NULL, decision_until = NULL
     WHERE id = '${id('c')}'`,
  );

  // Недопустимые состояния — каждое своим ограничением.
  await rejects(
    'запись с сайта без контакта',
    booking({
      id: `'${id('d')}'`,
      channel: `'web'`,
      status: `'confirmed'`,
      confirmed_by: `'auto'`,
    }),
    'agent_bookings_web_contact',
  );
  await rejects(
    'ожидающее изменение без срока',
    booking({ id: `'${id('d')}'`, status: `'awaiting_owner'`, pending_change: `'create'` }),
    'agent_bookings_decision',
  );
  await rejects(
    'срок без ожидающего изменения',
    `UPDATE agent_bookings SET decision_until = now() WHERE id = '${id('a')}'`,
    'agent_bookings_decision',
  );
  await rejects(
    'ждёт владельца без изменения',
    `UPDATE agent_bookings SET pending_change = NULL, decision_until = NULL WHERE id = '${id('b')}'`,
    'agent_bookings_awaiting',
  );
  await rejects(
    'подтверждённая запись с ожидающим созданием',
    `UPDATE agent_bookings SET status = 'confirmed', confirmed_by = 'owner' WHERE id = '${id('b')}'`,
    'agent_bookings_awaiting',
  );
  await rejects(
    'отмена ждёт у неподтверждённой',
    `UPDATE agent_bookings SET status = 'cancelled', pending_change = 'cancel', decision_until = now()
     WHERE id = '${id('a')}'`,
    'agent_bookings_pending_cancel',
  );
  await rejects(
    'перенос без прежней записи',
    booking({
      id: `'${id('d')}'`,
      status: `'awaiting_owner'`,
      pending_change: `'reschedule'`,
      decision_until: `now()`,
    }),
    'agent_bookings_pending_reschedule',
  );
  await rejects(
    'подтверждена без «кто подтвердил»',
    booking({ id: `'${id('d')}'`, status: `'confirmed'` }),
    'agent_bookings_confirmed_by',
  );
  await rejects(
    'id не годится в id события Google',
    booking({ id: `'bk_${'w'.repeat(23)}'`, status: `'declined'` }),
    'agent_bookings_id_check',
  );
  await rejects(
    'запись длиннее 8 часов',
    booking({
      id: `'${id('d')}'`,
      status: `'declined'`,
      ends_at: `now() + interval '1 day 9 hours'`,
    }),
    'agent_bookings_span',
  );
  await rejects(
    'напоминание без времени',
    booking({ id: `'${id('d')}'`, status: `'declined'`, reminder_status: `'scheduled'` }),
    'agent_bookings_reminder',
  );
  // Чужое решение: user_id не совпадает с владельцем решения.
  await rejects(
    'запись под чужим владельцем',
    booking({ id: `'${id('d')}'`, user_id: `'u-other'`, status: `'declined'` }),
    'agent_bookings_solution_id_user_id_fkey',
  );

  // Отменённая автозапись остаётся в дневном пределе: «кто подтвердил» не стирается.
  await q(`UPDATE agent_bookings SET status = 'cancelled' WHERE id = '${id('a')}'`);
  const auto = await q(
    `SELECT count(*)::int AS n FROM agent_bookings
     WHERE solution_id = 'sol-w' AND confirmed_by = 'auto' AND rescheduled_from IS NULL`,
  );
  assert.equal((auto[0] as { n: number }).n, 1);

  // Ожидающий перенос: прямое удаление прежней записи отвергается (SET NULL у новой строки нарушил бы
  // проверку переноса) — ядро сначала отклоняет перенос или удаляет обе строки одним запросом.
  await q(booking({ id: `'${id('f')}'`, status: `'confirmed'`, confirmed_by: `'owner'` }));
  await q(
    booking({
      id: `'${id('g')}'`,
      status: `'awaiting_owner'`,
      pending_change: `'reschedule'`,
      decision_until: `now() + interval '2 hours'`,
      rescheduled_from: `'${id('f')}'`,
    }),
  );
  await rejects(
    'удаление прежней записи при ожидающем переносе',
    `DELETE FROM agent_bookings WHERE id = '${id('f')}'`,
    'agent_bookings_pending_reschedule',
  );
  await q(`DELETE FROM agent_bookings WHERE id IN ('${id('f')}', '${id('g')}')`);

  // Удаление разговора оставляет записи без разговора.
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-w'`);
  const left = await q(`SELECT id, conversation_id FROM agent_bookings ORDER BY id`);
  assert.deepEqual(
    left.map((row) => (row as { conversation_id: string | null }).conversation_id),
    [null, null, null],
  );

  // Индекс у самоссылки переноса: удаление строки не просматривает всю таблицу. Только своя схема:
  // соседние тесты параллельно создают и удаляют свои схемы с той же таблицей.
  const indexes = await q(
    `SELECT indexdef FROM pg_indexes
     WHERE schemaname = current_schema() AND indexname = 'agent_bookings_rescheduled_from'`,
  );
  assert.match(
    String((indexes[0] as { indexdef: string } | undefined)?.indexdef),
    /\(rescheduled_from\) WHERE \(rescheduled_from IS NOT NULL\)/,
  );

  // Доступ только серверу.
  const rls = await q(`SELECT relrowsecurity FROM pg_class WHERE oid = 'agent_bookings'::regclass`);
  assert.equal((rls[0] as { relrowsecurity: boolean }).relrowsecurity, true);

  // Журнал по записи: свой вид, свой триггер, без среды агента и только по записи.
  const execution = (values: string) =>
    `INSERT INTO executions (id, user_id, solution_id, kind, runtime, trigger_kind, trigger_ref, status, trace_id, idempotency_key)
     VALUES ${values}`;
  await q(
    execution(
      `('booking:${id('b')}:confirm', 'u-w', 'sol-w', 'booking', NULL, 'booking_event', 'booking:${id('b')}', 'running', 't1', 'booking:${id('b')}:confirm')`,
    ),
  );
  await rejects(
    'исполнение по записи с другим триггером',
    execution(
      `('booking:x1', 'u-w', 'sol-w', 'booking', NULL, 'schedule', 'booking:${id('b')}', 'running', 't2', NULL)`,
    ),
    'executions_booking_shape',
  );
  await rejects(
    'агент с триггером записи',
    execution(
      `('agent-x', 'u-w', 'sol-w', 'agent', 'agent_gateway', 'booking_event', 'conversation:c', 'running', 't3', NULL)`,
    ),
    'executions_booking_shape',
  );
  await rejects(
    'исполнение по записи не по записи',
    execution(
      `('booking:x2', 'u-w', 'sol-w', 'booking', NULL, 'booking_event', 'lead:l1', 'running', 't4', NULL)`,
    ),
    'executions_booking_shape',
  );
  // Доставка заявки — как была.
  await q(
    execution(
      `('delivery:l1', 'u-w', 'sol-w', 'delivery', NULL, 'lead_created', 'lead:l1', 'running', 't5', 'sheet:l1')`,
    ),
  );

  const effect = (step: string, authorizedBy: string) =>
    `INSERT INTO execution_effects (execution_id, user_id, step_key, action, external, status, authorized_by, lease_expires_at)
     VALUES ('booking:${id('b')}:confirm', 'u-w', '${step}', 'booking.create', true, 'reserved', '${authorizedBy}', now() + interval '2 minutes')`;
  await q(effect('booking_create', `owner_approval:${id('b')}`));
  await q(effect('booking_change', 'standing_permission:booking.change'));
  await q(effect('booking_reminder', 'standing_permission:booking.reminder'));
  await rejects(
    'одобрение не записи',
    effect('booking_x1', 'owner_approval:lead-1'),
    'execution_effects_authorized_by_check',
  );
  await rejects(
    'разрешение на чужое действие',
    effect('booking_x2', 'standing_permission:payment.refund'),
    'execution_effects_authorized_by_check',
  );

  // Откат: пока есть журнал по записи — останавливается, схема та же.
  await assert.rejects(() => q(rollback), /violates|check constraint/);
  await q(`SELECT 1 FROM agent_bookings LIMIT 1`);
  await q(`DELETE FROM execution_effects WHERE execution_id = 'booking:${id('b')}:confirm'`);
  await q(`DELETE FROM executions WHERE kind = 'booking'`);
  // 0032 ссылается на agent_bookings: миграции откатываются в обратном порядке.
  await q(later);
  await q(rollback);
  await assert.rejects(() => q(`SELECT 1 FROM agent_bookings`), /does not exist/);
  await assert.rejects(
    () =>
      q(
        execution(
          `('booking:y', 'u-w', 'sol-w', 'booking', NULL, 'booking_event', 'booking:y', 'running', 't6', NULL)`,
        ),
      ),
    /violates/,
  );
  // Повторное применение после отката.
  await q(proposal);
  await q(
    booking({
      id: `'${id('e')}'`,
      channel: `'whatsapp'`,
      status: `'confirmed'`,
      confirmed_by: `'owner'`,
    }),
  );
});

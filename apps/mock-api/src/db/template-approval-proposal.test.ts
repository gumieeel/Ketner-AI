import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0019 (docs/n8n/0019_template_approval.proposal.sql): одобрение владельцем письма клиенту для шаблона
// Gmail — новое значение execution_effects.authorized_by. Запись в migration-list.ts — дословно текст,
// одобренный владельцем (с раздела «1.»). Тест применяет миграции до 0019, затем весь список, откат и
// повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/n8n/${name}`, import.meta.url), 'utf8');
const proposal = doc('0019_template_approval.proposal.sql');
const rollback = doc('0019_template_approval.rollback.sql');

const MARKER = '-- 1. Источник разрешения эффекта';

const DEPLOYMENT = 'dep_gmail_aaaaaaaaaaaa';

test('0019: последняя запись, текст после заголовка дословно совпадает с одобренным', () => {
  const last = MIGRATIONS.at(-1)!;
  assert.equal(last.id, '0019_template_approval');
  assert.equal(MIGRATIONS.at(-2)?.id, '0018_n8n_templates');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(last.sql.slice(last.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
});

test('0019 в Postgres: template_approval принимается, прочее — нет; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  // Сначала — база как сейчас в работе (до 0019).
  const before = MIGRATIONS.filter((migration) => migration.id !== '0019_template_approval');
  assert.equal(before.length, MIGRATIONS.length - 1);
  await runMigrations(sql.db, before);
  const q = (text: string) => sql.runner.query(text, []);
  const rejects = async (label: string, text: string) => {
    await assert.rejects(() => q(text), /violates/, label);
  };

  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-g', 'u-g', 'customer_bot', 'active', 'Агент', 1, 1, 'customer_bot')`);
  for (const lead of ['l1', 'l2', 'l3', 'l4', 'l5']) {
    await q(`INSERT INTO executions (id, user_id, solution_id, kind, runtime, trigger_kind, trigger_ref, status, trace_id, idempotency_key)
             VALUES ('delivery:${lead}', 'u-g', 'sol-g', 'delivery', NULL, 'lead_created', 'lead:${lead}', 'running', 't-${lead}', 'n8n:${DEPLOYMENT}:${lead}')`);
  }
  const effect = (lead: string, action: string, authorizedBy: string) =>
    `INSERT INTO execution_effects (execution_id, user_id, step_key, action, external, status, authorized_by)
     VALUES ('delivery:${lead}', 'u-g', 'n8n_run', '${action}', true, 'reserved', '${authorizedBy}')`;

  // До 0019: письмо по одобренному шаблону записать нельзя.
  await rejects(
    'template_approval до 0019',
    effect('l1', 'message.send', `template_approval:${DEPLOYMENT}`),
  );
  // Эффект с прежним значением — строка, которую проверка 0019 должна принять без изменений.
  await q(effect('l1', 'calendar.create_event', 'risk_low'));

  // 0019 — тем же путём, что при запуске сервера: применяется только она.
  const result = await runMigrations(sql.db, MIGRATIONS);
  assert.deepEqual(result.applied, ['0019_template_approval']);

  await q(effect('l2', 'message.send', `template_approval:${DEPLOYMENT}`));
  await q(effect('l3', 'reply.send_in_session', 'legacy_bot_enablement:sol-g'));
  await rejects('template_approval без id', effect('l4', 'message.send', 'template_approval:'));
  await rejects(
    'template_approval с коротким id',
    effect('l4', 'message.send', 'template_approval:short'),
  );
  await rejects(
    'template_approval с чужими символами',
    effect('l4', 'message.send', `template_approval:${DEPLOYMENT}/../x`),
  );
  await rejects('неизвестный источник', effect('l4', 'message.send', 'owner_said_ok'));
  await rejects('grant: ещё не введён', effect('l4', 'message.send', `grant:${DEPLOYMENT}`));

  // Откат: прежняя строка с template_approval остаётся (журнал только дописывается), новые — нет.
  await q(rollback);
  const kept = (await q(
    `SELECT authorized_by FROM execution_effects WHERE execution_id = 'delivery:l2'`,
  )) as { authorized_by: string }[];
  assert.equal(kept[0]?.authorized_by, `template_approval:${DEPLOYMENT}`);
  await rejects(
    'template_approval после отката',
    effect('l5', 'message.send', `template_approval:${DEPLOYMENT}`),
  );
  await q(effect('l5', 'calendar.create_event', 'risk_low'));

  // Повторное применение после отката снова проходит: проверка всех строк, включая l2, — успешна.
  await q(proposal);
});

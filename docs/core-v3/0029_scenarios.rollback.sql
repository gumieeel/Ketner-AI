-- Откат 0029_scenarios. Удаляет сценарии, их запуски, журнал действий и адреса форм. Агенты, их
-- знания, разговоры, заявки и записи не затрагиваются. Перед откатом в продакшене — выключить
-- сценарии (SCENARIOS=off) и сделать резервную копию.
-- Строки технического журнала сценариев удаляются: прежние ограничения их не принимают.

DELETE FROM executions WHERE kind = 'scenario';

ALTER TABLE execution_effects DROP CONSTRAINT execution_effects_authorized_by_check;
ALTER TABLE execution_effects ADD CONSTRAINT execution_effects_authorized_by_check CHECK (
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$|^template_approval:[A-Za-z0-9_-]{16,64}$|^owner_approval:bk[0-9a-v]{24}$|^standing_permission:booking\.(change|reminder)$'
);

ALTER TABLE executions DROP CONSTRAINT executions_scenario_shape;
ALTER TABLE executions DROP CONSTRAINT executions_trigger_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_trigger_kind_check
  CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event',
                          'lead_created', 'booking_event'));
ALTER TABLE executions DROP CONSTRAINT executions_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_kind_check
  CHECK (kind IN ('agent', 'delivery', 'booking'));

DROP TABLE inbound_hooks;
DROP TABLE ai_actions;
DROP TABLE scenario_runs;
DROP TABLE scenario_versions;
DROP TABLE scenarios;

-- Откат 0022_agent_worker (docs/agent-worker/0022_agent_worker.proposal.sql).
-- Выполнять только вместе с удалением кода агента-работника. Сначала — снять исполнения и эффекты по
-- записям: иначе возврат прежних ограничений остановится на проверке (так и задумано).
--   DELETE FROM execution_effects WHERE authorized_by ~ '^owner_approval:|^standing_permission:';
--   DELETE FROM executions WHERE kind = 'booking';
ALTER TABLE execution_effects DROP CONSTRAINT execution_effects_authorized_by_check;
ALTER TABLE execution_effects ADD CONSTRAINT execution_effects_authorized_by_check CHECK (
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$|^template_approval:[A-Za-z0-9_-]{16,64}$'
);
ALTER TABLE executions DROP CONSTRAINT executions_booking_shape;
ALTER TABLE executions DROP CONSTRAINT executions_trigger_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_trigger_kind_check
  CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event', 'lead_created'));
ALTER TABLE executions DROP CONSTRAINT executions_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_kind_check CHECK (kind IN ('agent', 'delivery'));
DROP TABLE agent_bookings;

-- Откат 0027_sales_followups. Напоминания перестают уходить; этапы продажи пропадают из
-- «Входящих» и отчёта (разговоры и сообщения остаются).

DROP TABLE IF EXISTS conversation_followups;
ALTER TABLE bot_conversations DROP CONSTRAINT IF EXISTS bot_conversations_sales_stage;
ALTER TABLE bot_conversations
  DROP COLUMN IF EXISTS followups_opt_out_at,
  DROP COLUMN IF EXISTS sales_stage_at,
  DROP COLUMN IF EXISTS sales_stage;

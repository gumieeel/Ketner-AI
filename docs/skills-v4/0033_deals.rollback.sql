-- Откат 0033_deals. Удаляет сделки и настройки бизнеса: только по решению владельца.
-- Строки журнала с происхождением «skill» прежний CHECK не пропустит — они становятся «agent».
UPDATE ai_actions SET origin = 'agent' WHERE origin = 'skill';
ALTER TABLE ai_actions DROP CONSTRAINT ai_actions_origin_check;
ALTER TABLE ai_actions ADD CONSTRAINT ai_actions_origin_check
  CHECK (origin IN ('scenario', 'command', 'agent'));
ALTER TABLE ai_actions DROP COLUMN deal_id;
DROP TABLE deals;
DROP TABLE business_profiles;

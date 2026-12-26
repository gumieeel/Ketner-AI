-- Откат 0030_business_facts. Удаляет подтверждённые факты и правила: агент снова знает только
-- «Знания» и исправленные ответы. Перед откатом в продакшене — резервная копия: список фактов
-- восстановить больше неоткуда.

ALTER TABLE agent_bookings DROP CONSTRAINT agent_bookings_visit_outcome;
ALTER TABLE agent_bookings DROP COLUMN visit_outcome, DROP COLUMN visit_outcome_at;
DROP TABLE business_facts;

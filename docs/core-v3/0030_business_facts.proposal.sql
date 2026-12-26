-- =================================================================================================
-- 0030_business_facts — «Что знает агент»: факты и правила, подтверждённые владельцем; отметка
-- «пришёл / не пришёл» у записи (docs/CORE_V3.md, разделы 4, 5 и 9). Перенесено дословно в
-- migration-list.ts (PR «migration 0030»). Только добавление: строк не меняет и не удаляет.
-- Тест на Postgres: apps/mock-api/src/db/business-facts-migration.test.ts.
-- =================================================================================================

-- 1. Факты и правила. Прежние «Знания» и исправленные ответы остаются на месте и показываются там же.
CREATE TABLE business_facts (
  id text PRIMARY KEY CHECK (id ~ '^bf[0-9a-v]{24}$'),
  user_id text NOT NULL,
  agent_id text NOT NULL,
  -- 'fact' — «стрижка стоит 5000»; 'rule' — «по субботам не записываем».
  kind text NOT NULL CHECK (kind IN ('fact', 'rule')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 300),
  -- 'proposed' — ИИ предложил, агент этого ещё не знает; 'active' — владелец подтвердил.
  status text NOT NULL CHECK (status IN ('proposed', 'active', 'dismissed', 'replaced')),
  source text NOT NULL CHECK (source IN ('draft_edit', 'owner_reply', 'letter_edit', 'command', 'manual')),
  -- Откуда взялось: id черновика, сообщения или письма. Текста клиента здесь нет.
  source_ref text CHECK (char_length(source_ref) <= 100),
  -- Какой факт заменяет («стрижка 4500» → «стрижка 5000»).
  replaces text REFERENCES business_facts (id) ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_facts_decided CHECK ((status = 'proposed') = (decided_at IS NULL)),
  CONSTRAINT business_facts_replaces CHECK (replaces IS NULL OR replaces <> id),
  FOREIGN KEY (agent_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);
-- Одно и то же не предлагается дважды: ни пока ждёт, ни после «Нет».
CREATE UNIQUE INDEX business_facts_text ON business_facts (agent_id, lower(text))
  WHERE status IN ('proposed', 'active', 'dismissed');
CREATE INDEX business_facts_owner ON business_facts (user_id, created_at DESC);
CREATE INDEX business_facts_replaces_ref ON business_facts (replaces) WHERE replaces IS NOT NULL;

-- 2. Чем кончился визит — для команды «напиши всем, кто не пришёл». Ставит владелец.
ALTER TABLE agent_bookings
  ADD COLUMN visit_outcome text CHECK (visit_outcome IN ('came', 'no_show')),
  ADD COLUMN visit_outcome_at timestamptz;
-- От статуса отметка не зависит: иначе отмена или перенос отмеченной записи падали бы на ограничении.
ALTER TABLE agent_bookings ADD CONSTRAINT agent_bookings_visit_outcome CHECK (
  (visit_outcome IS NULL) = (visit_outcome_at IS NULL)
);

-- 3. Доступ только серверу.
ALTER TABLE business_facts ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE business_facts FROM %I', role_name);
    END IF;
  END LOOP;
END $$;

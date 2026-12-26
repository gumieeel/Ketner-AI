# SQL-предложения для Ketner v3 (0029, 0030)

К [CORE_V3.md](CORE_V3.md), раздел 9.1. **0030 — черновик и не применён:** в `migration-list.ts` он
попадёт отдельным PR «migration 0030» после одобрения, с тестом на Postgres. Проверен 24.12.2026 на
локальном Postgres: применение, ограничения, откат и повторное применение.

## 0029: сценарии, запуски, журнал, приём форм

Одобрено 24.12.2026 ([#276](https://github.com/gumieeel/Ketner-AI/pull/276)), перенесено в
`migration-list.ts`. Текст: [0029_scenarios.proposal.sql](core-v3/0029_scenarios.proposal.sql), откат:
[0029_scenarios.rollback.sql](core-v3/0029_scenarios.rollback.sql).

## 0030: факты и отметка о визите

```sql
-- =================================================================================================
-- 0030_business_facts — «Что знает агент»: факты и правила, подтверждённые владельцем; отметка
-- «пришёл / не пришёл» у записи (docs/CORE_V3.md, разделы 4, 5 и 9). ПРЕДЛОЖЕНИЕ: в
-- migration-list.ts — отдельным PR «migration 0030» после одобрения владельца и резервной копии.
-- Только добавление.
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
ALTER TABLE agent_bookings ADD CONSTRAINT agent_bookings_visit_outcome CHECK (
  (visit_outcome IS NULL) = (visit_outcome_at IS NULL)
  AND (visit_outcome IS NULL OR status = 'confirmed')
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
```

## Откат 0030

```sql
-- Откат 0030_business_facts. Удаляет подтверждённые факты и правила: агент снова знает только
-- «Знания» и исправленные ответы. Перед откатом в продакшене — резервная копия: список фактов
-- восстановить больше неоткуда.

ALTER TABLE agent_bookings DROP CONSTRAINT agent_bookings_visit_outcome;
ALTER TABLE agent_bookings DROP COLUMN visit_outcome, DROP COLUMN visit_outcome_at;
DROP TABLE business_facts;
```

import type { Migration } from './migrate.js';

/**
 * Версионные миграции по порядку (правила — в `db/migrate.ts`). Применённую миграцию не меняют и
 * не удаляют: изменение схемы — всегда новая запись в конце списка.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    // Платформа решений, этап 2 (docs/MIGRATION_PLAN.md): анализы задач, найденные возможности
    // и суточный бюджет бесплатных анализов (docs/discovery-models.md, раздел 3).
    id: '0001_discovery',
    sql: `
      CREATE TABLE discovery_analyses (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        guest boolean NOT NULL DEFAULT false,
        ip_hash text,
        ip_limited boolean NOT NULL DEFAULT false,
        mode text NOT NULL CHECK (mode IN ('free', 'paid', 'deep')),
        language text NOT NULL CHECK (language IN ('ru', 'en')),
        status text NOT NULL,
        input_text text NOT NULL,
        context jsonb,
        questions jsonb NOT NULL DEFAULT '[]'::jsonb,
        answers jsonb NOT NULL DEFAULT '{}'::jsonb,
        summary text,
        stage_runs jsonb NOT NULL DEFAULT '{}'::jsonb,
        budget_day date NOT NULL,
        idempotency_key text,
        saved boolean NOT NULL DEFAULT false,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX discovery_analyses_idempotency
        ON discovery_analyses (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX discovery_analyses_user ON discovery_analyses (user_id, created_at DESC);
      CREATE INDEX discovery_analyses_day ON discovery_analyses (budget_day, mode);
      CREATE INDEX discovery_analyses_ip ON discovery_analyses (ip_hash, budget_day)
        WHERE ip_hash IS NOT NULL;

      CREATE TABLE discovery_opportunities (
        id text PRIMARY KEY,
        analysis_id text NOT NULL REFERENCES discovery_analyses (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        position integer NOT NULL,
        title text NOT NULL,
        feasibility_status text NOT NULL
          CHECK (feasibility_status IN ('ready', 'needs_setup', 'needs_integration', 'not_supported')),
        priority integer NOT NULL DEFAULT 0,
        data jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX discovery_opportunities_analysis
        ON discovery_opportunities (analysis_id, user_id, position);

      CREATE TABLE discovery_budget_days (
        day date PRIMARY KEY,
        limit_usd numeric(12, 6) NOT NULL,
        spent_usd numeric(12, 6) NOT NULL DEFAULT 0,
        reserved_usd numeric(12, 6) NOT NULL DEFAULT 0
      );

      CREATE TABLE discovery_budget_reservations (
        id text PRIMARY KEY,
        day date NOT NULL REFERENCES discovery_budget_days (day),
        analysis_id text NOT NULL,
        stage text NOT NULL,
        cap_usd numeric(12, 6) NOT NULL,
        actual_usd numeric(12, 6),
        status text NOT NULL CHECK (status IN ('held', 'running', 'settled', 'released')),
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX discovery_budget_reservations_open
        ON discovery_budget_reservations (expires_at) WHERE status IN ('held', 'running');
      CREATE INDEX discovery_budget_reservations_analysis
        ON discovery_budget_reservations (analysis_id);
    `,
  },
  {
    // Этап 4: удаление анализа. Запись остаётся без содержимого (текст, контекст, ответы, отчёт
    // стираются, возможности удаляются), чтобы удаление не обнуляло суточные лимиты бесплатных
    // анализов: они считают и удалённые анализы.
    id: '0002_discovery_deleted',
    sql: `
      ALTER TABLE discovery_analyses ADD COLUMN deleted_at timestamptz;
      CREATE INDEX discovery_analyses_saved ON discovery_analyses (user_id, saved)
        WHERE deleted_at IS NULL;
    `,
  },
  {
    // Этап 5: планы внедрения. Один план на возможность (уникальный индекс защищает от двойного
    // запуска); план удаляется вместе с возможностью (повторный поиск возможностей, удаление
    // анализа). Шаги со статусами — в `data`, запись защищена версией, как анализ.
    id: '0003_discovery_plans',
    sql: `
      CREATE TABLE discovery_plans (
        id text PRIMARY KEY,
        analysis_id text NOT NULL REFERENCES discovery_analyses (id) ON DELETE CASCADE,
        opportunity_id text NOT NULL REFERENCES discovery_opportunities (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('brief', 'full')),
        mode text NOT NULL CHECK (mode IN ('free', 'paid', 'deep')),
        sponsored boolean NOT NULL DEFAULT false,
        status text NOT NULL CHECK (status IN ('generating', 'ready', 'failed')),
        data jsonb NOT NULL,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX discovery_plans_opportunity ON discovery_plans (opportunity_id);
      CREATE INDEX discovery_plans_analysis ON discovery_plans (analysis_id, user_id);
    `,
  },
  {
    // Этап 6: Builder — персональные помощники. Настройки хранятся версиями, тест-кейсы и прогоны
    // привязаны к версии, у помощника свой чат. Всё удаляется вместе с помощником.
    id: '0004_solutions',
    sql: `
      CREATE TABLE solutions (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        type text NOT NULL CHECK (type IN ('assistant')),
        status text NOT NULL CHECK (status IN ('draft', 'active', 'paused')),
        name text NOT NULL,
        current_version integer NOT NULL,
        active_version integer,
        source jsonb,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX solutions_user ON solutions (user_id, updated_at DESC);

      CREATE TABLE solution_versions (
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        number integer NOT NULL,
        config jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (solution_id, number)
      );

      CREATE TABLE solution_test_cases (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        position integer NOT NULL,
        input text NOT NULL,
        criteria jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX solution_test_cases_solution ON solution_test_cases (solution_id, position);

      CREATE TABLE solution_test_runs (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        version_number integer NOT NULL,
        cases_hash text NOT NULL,
        status text NOT NULL CHECK (status IN ('running', 'done')),
        results jsonb NOT NULL,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz
      );
      CREATE INDEX solution_test_runs_solution ON solution_test_runs (solution_id, created_at DESC);

      CREATE TABLE solution_threads (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        title text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX solution_threads_solution ON solution_threads (solution_id, updated_at DESC);

      CREATE TABLE solution_messages (
        id text PRIMARY KEY,
        thread_id text NOT NULL REFERENCES solution_threads (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        role text NOT NULL CHECK (role IN ('user', 'assistant')),
        content text NOT NULL,
        data jsonb NOT NULL DEFAULT '{}'::jsonb,
        status text NOT NULL CHECK (status IN ('complete', 'error')),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX solution_messages_thread ON solution_messages (thread_id, created_at);
    `,
  },
  {
    // Анализ по плану (docs/AUTOMATION_PLAN.md, этап A): карта из пяти областей и прочитанный
    // сайт из описания. Область и рецепт возможности лежат в её `data`.
    id: '0005_discovery_coverage',
    sql: `
      ALTER TABLE discovery_analyses ADD COLUMN coverage jsonb;
      ALTER TABLE discovery_analyses ADD COLUMN source jsonb;
    `,
  },
  {
    // Бот для клиентов (docs/AUTOMATION_PLAN.md, этап B): тип решения `customer_bot`, его
    // настройки и адрес страницы, диалоги посетителей и заявки владельцу.
    id: '0006_customer_bots',
    sql: `
      ALTER TABLE solutions DROP CONSTRAINT IF EXISTS solutions_type_check;
      ALTER TABLE solutions ADD CONSTRAINT solutions_type_check
        CHECK (type IN ('assistant', 'customer_bot'));
      ALTER TABLE solutions ADD COLUMN bot jsonb;
      ALTER TABLE solutions ADD COLUMN slug text;
      CREATE UNIQUE INDEX solutions_slug ON solutions (slug) WHERE slug IS NOT NULL;

      CREATE TABLE bot_conversations (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        visitor_id text NOT NULL,
        message_count integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX bot_conversations_solution ON bot_conversations (solution_id, updated_at DESC);

      CREATE TABLE bot_messages (
        id text PRIMARY KEY,
        conversation_id text NOT NULL REFERENCES bot_conversations (id) ON DELETE CASCADE,
        solution_id text NOT NULL,
        user_id text NOT NULL,
        role text NOT NULL CHECK (role IN ('user', 'assistant')),
        content text NOT NULL,
        data jsonb NOT NULL DEFAULT '{}'::jsonb,
        credits_usd numeric(12, 6) NOT NULL DEFAULT 0,
        status text NOT NULL CHECK (status IN ('complete', 'error')),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX bot_messages_conversation ON bot_messages (conversation_id, created_at);
      CREATE INDEX bot_messages_solution_day ON bot_messages (solution_id, created_at);

      CREATE TABLE bot_leads (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        conversation_id text,
        name text NOT NULL,
        contact text NOT NULL,
        question text NOT NULL DEFAULT '',
        status text NOT NULL CHECK (status IN ('new', 'done')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX bot_leads_solution ON bot_leads (solution_id, created_at DESC);
    `,
  },
  {
    // Builder: виды решений (помощник, инструмент, процесс) и шаблон из реестра
    // builder/templates.ts. Существующие решения получают шаблон по своему типу и работают как раньше.
    id: '0007_solution_templates',
    sql: `
      ALTER TABLE solutions DROP CONSTRAINT IF EXISTS solutions_type_check;
      ALTER TABLE solutions ADD CONSTRAINT solutions_type_check
        CHECK (type IN ('assistant', 'customer_bot', 'tool', 'workflow'));
      ALTER TABLE solutions ADD COLUMN template text;
      UPDATE solutions
        SET template = CASE type WHEN 'customer_bot' THEN 'customer_bot' ELSE 'personal_assistant' END
        WHERE template IS NULL;
      ALTER TABLE solutions ALTER COLUMN template SET NOT NULL;
    `,
  },
  {
    // Материалы инструментов (учебный помощник): извлечённый браузером текст документа по частям.
    // Исходный файл не хранится. outline — части без текста, для списков.
    id: '0008_solution_materials',
    sql: `
      CREATE TABLE solution_materials (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        name text NOT NULL,
        format text NOT NULL CHECK (format IN ('pdf', 'docx', 'pptx', 'xlsx', 'txt')),
        size_bytes integer NOT NULL CHECK (size_bytes > 0),
        char_count integer NOT NULL CHECK (char_count > 0),
        outline jsonb NOT NULL,
        sections jsonb NOT NULL,
        content_hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX solution_materials_content ON solution_materials (solution_id, content_hash);
      CREATE INDEX solution_materials_owner ON solution_materials (user_id, solution_id, created_at DESC);
    `,
  },
  {
    // Запуски операций инструментов (конспект, таблица…): вход, источники без текста, цена до запуска,
    // результат и фактическое списание. Идемпотентность — уникальный ключ пользователя; в одном
    // инструменте одновременно идёт не больше одного запуска (частичный уникальный индекс).
    id: '0009_solution_runs',
    sql: `
      CREATE TABLE solution_runs (
        id text PRIMARY KEY,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        operation text NOT NULL,
        status text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
        version_number integer NOT NULL,
        input jsonb NOT NULL,
        input_hash text NOT NULL,
        sources jsonb NOT NULL,
        quote jsonb NOT NULL,
        result jsonb,
        result_schema integer NOT NULL DEFAULT 1,
        model jsonb,
        cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
        credits_usd numeric(12, 6) NOT NULL DEFAULT 0,
        error jsonb,
        idempotency_key text NOT NULL,
        claim_token text,
        lease_expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        finished_at timestamptz
      );
      CREATE UNIQUE INDEX solution_runs_idempotency ON solution_runs (user_id, idempotency_key);
      CREATE UNIQUE INDEX solution_runs_one_active ON solution_runs (solution_id)
        WHERE status IN ('queued', 'running');
      CREATE INDEX solution_runs_solution ON solution_runs (solution_id, user_id, created_at DESC);
      CREATE INDEX solution_runs_active_owner ON solution_runs (user_id)
        WHERE status IN ('queued', 'running');
    `,
  },
  {
    // Попытки прохождения вопросов (тест, самопроверка): ответы, проверка и баллы. Удаляются вместе
    // с запуском, из которого взяты вопросы. По ним считается прогресс по темам.
    id: '0010_solution_attempts',
    sql: `
      CREATE TABLE solution_attempts (
        id text PRIMARY KEY,
        run_id text NOT NULL REFERENCES solution_runs (id) ON DELETE CASCADE,
        solution_id text NOT NULL REFERENCES solutions (id) ON DELETE CASCADE,
        user_id text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('quiz', 'self_check')),
        status text NOT NULL CHECK (status IN ('in_progress', 'submitted', 'graded')),
        question_ids jsonb NOT NULL,
        answers jsonb NOT NULL DEFAULT '{}'::jsonb,
        results jsonb,
        score numeric(8, 2),
        max_score numeric(8, 2) NOT NULL,
        retry_of text,
        grade_run_id text,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        submitted_at timestamptz,
        graded_at timestamptz
      );
      CREATE INDEX solution_attempts_owner ON solution_attempts (user_id, solution_id, created_at DESC);
      CREATE INDEX solution_attempts_run ON solution_attempts (run_id);
    `,
  },
  {
    // Совместимость с кодом до 0007 (откат приложения): он вставляет решения без колонки template.
    // Для его типов шаблон выводится из типа; явно указанный шаблон не меняется. Инструмент,
    // процесс или неизвестный тип без шаблона по-прежнему отклоняется (NOT NULL) — без подмены
    // помощником.
    id: '0011_solution_template_legacy_insert',
    sql: `
      CREATE OR REPLACE FUNCTION solutions_legacy_template() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.template IS NULL THEN
          IF NEW.type = 'assistant' THEN
            NEW.template := 'personal_assistant';
          ELSIF NEW.type = 'customer_bot' THEN
            NEW.template := 'customer_bot';
          END IF;
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER solutions_legacy_template
        BEFORE INSERT ON solutions
        FOR EACH ROW EXECUTE FUNCTION solutions_legacy_template();
    `,
  },
  {
    // Смета внедрения (docs/BUSINESS_DISCOVERY_PRICING_PLAN.md): версии настроек и каталога работ,
    // сметы анализов со снимком расчёта, заявки на внедрение и журнал действий администраторов.
    // Только добавление таблиц. RLS включается без политик: сервер работает владельцем таблиц и
    // его не касается, а прямой доступ ролей anon/authenticated через API Supabase закрыт.
    id: '0012_implementation_pricing',
    sql: `
      CREATE TABLE pricing_versions (
        version integer PRIMARY KEY CHECK (version > 0),
        config jsonb NOT NULL,
        catalog jsonb NOT NULL,
        note text NOT NULL DEFAULT '',
        created_by text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE implementation_estimates (
        id text PRIMARY KEY,
        analysis_id text NOT NULL REFERENCES discovery_analyses (id) ON DELETE CASCADE,
        generation integer NOT NULL CHECK (generation > 0),
        scope text NOT NULL CHECK (scope IN ('opportunity', 'combined')),
        scope_key text NOT NULL,
        opportunity_ids jsonb NOT NULL,
        pricing_version integer NOT NULL REFERENCES pricing_versions (version),
        fingerprint text NOT NULL,
        data jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX implementation_estimates_scope
        ON implementation_estimates (analysis_id, generation, scope_key);
      CREATE INDEX implementation_estimates_created ON implementation_estimates (created_at DESC);

      CREATE TABLE implementation_requests (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        analysis_id text REFERENCES discovery_analyses (id) ON DELETE SET NULL,
        estimate_id text NOT NULL,
        scope text NOT NULL CHECK (scope IN ('opportunity', 'combined')),
        status text NOT NULL CHECK (status IN ('new', 'reviewing', 'clarification_needed',
          'technical_review', 'proposal_preparing', 'proposal_sent', 'approved', 'in_progress',
          'testing', 'completed', 'rejected', 'cancelled')),
        pricing_version integer NOT NULL REFERENCES pricing_versions (version),
        data jsonb NOT NULL,
        idempotency_key text,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX implementation_requests_idempotency
        ON implementation_requests (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX implementation_requests_user ON implementation_requests (user_id, created_at DESC);
      CREATE INDEX implementation_requests_status ON implementation_requests (status, updated_at DESC);

      CREATE TABLE pricing_audit_log (
        id text PRIMARY KEY,
        entity_type text NOT NULL CHECK (entity_type IN ('pricing_version', 'estimate', 'request')),
        entity_id text NOT NULL,
        actor_id text NOT NULL,
        action text NOT NULL,
        previous jsonb,
        next jsonb,
        reason text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX pricing_audit_log_entity ON pricing_audit_log (entity_type, entity_id, created_at);

      ALTER TABLE pricing_versions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE implementation_estimates ENABLE ROW LEVEL SECURITY;
      ALTER TABLE implementation_requests ENABLE ROW LEVEL SECURITY;
      ALTER TABLE pricing_audit_log ENABLE ROW LEVEL SECURITY;
    `,
  },
  {
    // Платформа агентов, Slice A (docs/PERSISTENCE_SLICE_A.sql): ключ владения у решений, снимок
    // спецификации версии, служебные функции (сигнальная проверка секретов, «только добавление»).
    // ТОЛЬКО В ВЕТКЕ claude/great-euler-rppwsj: в main не переносить до одобрения выката владельцем.
    // Текст дословно совпадает с разделом docs/PERSISTENCE_SLICE_A.sql (тест db/slice-a-migrations.test.ts).
    // String.raw: в регулярных выражениях SQL есть обратные косые черты.
    id: '0013_platform_agent_specs',
    sql: String.raw`
-- =================================================================================================
-- 0013_platform_agent_specs — ключ владения у решений, снимок спецификации, служебные функции
-- =================================================================================================

ALTER TABLE solutions ADD CONSTRAINT solutions_id_user_key UNIQUE (id, user_id);

-- Сигнальная проверка (tripwire) «в метаданных журнала похоже на секрет». НЕ граница безопасности:
-- код очищает метаданные до записи (apps/mock-api/src/platform/secrets.ts — те же правила), а эта
-- проверка срабатывает, только если правила кода и базы разошлись. Правила:
--   1) поле с секретным именем (…token, …secret, password, apiKey, privateKey, cookie, …TokenData;
--      без учёта регистра, «_», «-») и СТРОКОВЫМ значением от 4 символов — имя поля в JSON-схеме
--      (значение — объект) и пустая строка не срабатывают;
--   2) поле authorization со значением вида «Bearer|Basic|Token|Digest <8+ символов>»;
--   3) известные форматы токенов в любой строке, включая текст; «Bearer» — только с токеном от 20
--      символов с цифрой, поэтому «The bearer certificate is valid» не срабатывает;
--   отметка об очистке «[redacted]» / «[redacted:<причина>]» секретом не считается.
CREATE FUNCTION platform_contains_secret(doc jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  WITH RECURSIVE walk(key, value, depth) AS (
    SELECT NULL::text, doc, 0 WHERE doc IS NOT NULL
    UNION ALL
    SELECT c.key, c.value, w.depth + 1
    FROM walk w
    CROSS JOIN LATERAL (
      SELECT e.key, e.value
        FROM jsonb_each(CASE WHEN jsonb_typeof(w.value) = 'object' THEN w.value ELSE '{}'::jsonb END) e
      UNION ALL
      SELECT NULL::text, a.value
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.value) = 'array' THEN w.value ELSE '[]'::jsonb END) a
    ) c
    WHERE w.depth < 32
  ), strings AS (
    SELECT key, lower(regexp_replace(coalesce(key, ''), '[^A-Za-z0-9]', '', 'g')) AS nkey, value #>> '{}' AS s
    FROM walk
    WHERE jsonb_typeof(value) = 'string'
  )
  SELECT EXISTS (
    SELECT 1 FROM strings
    WHERE s !~ '^\[redacted(:[a-z_]+)?\]$'
      AND (
        (key IS NOT NULL AND nkey = 'authorization' AND s ~* '^(bearer|basic|token|digest)\s+\S{8,}')
        OR (key IS NOT NULL AND nkey ~ '(token|secret|password|passwd|apikey|privatekey|cookie|tokendata)$'
            AND length(s) >= 4)
        OR s ~ '\msk-[A-Za-z0-9][A-Za-z0-9_-]{19,}'
        OR s ~ '\m[rs]k_(live|test)_[A-Za-z0-9]{10,}'
        OR s ~ '\m(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})'
        OR s ~ '\mxox[abprs]-[A-Za-z0-9-]{10,}'
        OR s ~ '\mAKIA[0-9A-Z]{16}\M'
        OR s ~ 'eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}'
        OR s ~ '-----BEGIN [A-Z ]*PRIVATE KEY-----'
        OR s ~ '\m[0-9]{8,10}:[A-Za-z0-9_-]{35}'
        OR s ~ '[Bb][Ee][Aa][Rr][Ee][Rr]\s+(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{20,}'
      )
  )
$$;
REVOKE EXECUTE ON FUNCTION platform_contains_secret(jsonb) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE EXECUTE ON FUNCTION platform_contains_secret(jsonb) FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE EXECUTE ON FUNCTION platform_contains_secret(jsonb) FROM authenticated; END IF;
END $$;

CREATE FUNCTION platform_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;
REVOKE EXECUTE ON FUNCTION platform_append_only() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE EXECUTE ON FUNCTION platform_append_only() FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE EXECUTE ON FUNCTION platform_append_only() FROM authenticated; END IF;
END $$;

-- Снимок AgentSpec/SolutionSpec у версии решения; существующая solution_versions не меняется. Нет
-- строки — спецификация выводится из настроек версии (platform/agent-spec.ts → agentSpecFromLegacy).
-- Проверки секретов здесь НЕТ: спецификация — свободный текст и имена полей (инструкции, знания,
-- схемы входа и выхода), и сигнальная проверка давала бы ложные отказы. Спецификацию проверяет Zod.
CREATE TABLE solution_version_specs (
  solution_id text NOT NULL,
  version_number integer NOT NULL,
  user_id text NOT NULL,
  -- Объект с версией спецификации 1. JSON-строка и массив отклоняются; отсутствие версии — тоже
  -- (IS NOT DISTINCT FROM не пропускает NULL, в отличие от прежнего сравнения через =).
  spec jsonb NOT NULL CONSTRAINT solution_version_specs_spec_object
    CHECK (jsonb_typeof(spec) = 'object' AND (spec ->> 'specVersion') IS NOT DISTINCT FROM '1'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (solution_id, version_number),
  FOREIGN KEY (solution_id, version_number) REFERENCES solution_versions (solution_id, number) ON DELETE CASCADE,
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);

-- RLS без политик (в production событийный триггер rls_auto_enable включит его и сам; явно — чтобы
-- поведение не зависело от настройки проекта Supabase). Роли API Supabase прав не получают.
ALTER TABLE solution_version_specs ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['solution_version_specs'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Slice A: включения агента и рантайм (только 'agent_gateway' — собственный цикл поверх AIGateway).
    // ТОЛЬКО В ВЕТКЕ claude/great-euler-rppwsj: в main не переносить до одобрения выката владельцем.
    // Текст дословно совпадает с разделом docs/PERSISTENCE_SLICE_A.sql (тест db/slice-a-migrations.test.ts).
    // String.raw: в регулярных выражениях SQL есть обратные косые черты.
    id: '0014_platform_agent_deployments',
    sql: String.raw`
-- =================================================================================================
-- 0014_platform_agent_deployments — включения агента и рантайм
-- =================================================================================================

-- История включений агента. solutions.status и solutions.active_version остаются источником истины о
-- том, что работает сейчас; здесь — привязка версии к рантайму и история. Открытая строка
-- (ended_at IS NULL) — одна на решение, пишется в той же транзакции, что и solutions.
-- Рантайм — только 'agent_gateway': собственный цикл агента поверх AIGateway (решение 12.11.2026,
-- docs/MASTRA_SPIKE.md, docs/AGENT_LOOP_CONVERGENCE.md). 'mastra' в ограничение не входит.
CREATE TABLE agent_deployments (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  solution_id text NOT NULL,
  agent_version integer NOT NULL,
  runtime text NOT NULL CHECK (runtime IN ('agent_gateway')),
  binding_version integer NOT NULL DEFAULT 1 CHECK (binding_version = 1),
  state text NOT NULL CHECK (state IN ('active', 'paused', 'failed', 'ended')),
  activated_by text NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('new_version', 'paused_by_owner', 'paused_by_limit', 'deleted', 'runtime_changed')),
  CONSTRAINT agent_deployments_id_user_key UNIQUE (id, user_id),
  CONSTRAINT agent_deployments_ended CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (solution_id, agent_version) REFERENCES solution_versions (solution_id, number) ON DELETE CASCADE
);
CREATE UNIQUE INDEX agent_deployments_open ON agent_deployments (solution_id) WHERE ended_at IS NULL;
CREATE INDEX agent_deployments_owner ON agent_deployments (user_id, activated_at DESC);

-- RLS без политик (в production событийный триггер rls_auto_enable включит его и сам; явно — чтобы
-- поведение не зависело от настройки проекта Supabase). Роли API Supabase прав не получают.
ALTER TABLE agent_deployments ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['agent_deployments'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Slice A: журнал исполнений агента — исполнение, события, эффекты (docs/PERSISTENCE_DESIGN.md, 4.1, 9).
    // ТОЛЬКО В ВЕТКЕ claude/great-euler-rppwsj: в main не переносить до одобрения выката владельцем.
    // Текст дословно совпадает с разделом docs/PERSISTENCE_SLICE_A.sql (тест db/slice-a-migrations.test.ts).
    // String.raw: в регулярных выражениях SQL есть обратные косые черты.
    id: '0015_platform_agent_executions',
    sql: String.raw`
-- =================================================================================================
-- 0015_platform_agent_executions — журнал исполнений агента: исполнение, события, эффекты
-- =================================================================================================

-- Исполнение агента. Ссылок на разрешения, одобрения, процессы и исполнителей n8n в Slice A нет:
-- их добавят следующие срезы (ALTER TABLE ADD COLUMN — новые пустые колонки, без перезаписи).
CREATE TABLE executions (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  -- NULL только после удаления решения: строка журнала остаётся (итог и стоимость), см. триггер ниже.
  solution_id text,
  solution_version integer,
  kind text NOT NULL CHECK (kind = 'agent'),
  agent_deployment_id text,
  runtime text CHECK (runtime IN ('agent_gateway')),
  trigger_kind text NOT NULL
    CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event')),
  -- Ссылка на источник без данных: 'conversation:<id>', 'route:<id>', 'test_run:<id>'.
  trigger_ref text NOT NULL,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'retrying', 'cancelled', 'timed_out')),
  -- Причина остановки цикла (docs/AGENT_LOOP_CONVERGENCE.md): answer, escalated, max_steps, …
  stop_reason text CHECK (stop_reason IN ('answer', 'escalated', 'max_steps', 'max_tool_calls', 'budget',
    'timeout', 'cancelled', 'failures', 'error')),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries integer NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 3),
  queued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  cost_usd numeric(12, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  credits_usd numeric(12, 6) NOT NULL DEFAULT 0 CHECK (credits_usd >= 0),
  -- Связь с учётом шлюза (UsageRecord.runId): расход считает AIGateway, здесь — итог.
  usage_run_id text,
  -- Очищенные метаданные (platform/secrets.ts → sanitizeForJournal): размеры, имена полей, отпечатки.
  input_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  error jsonb,
  idempotency_key text,
  parent_execution_id text,
  trace_id text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT executions_id_user_key UNIQUE (id, user_id),
  CONSTRAINT executions_retry_limit CHECK (retry_count <= max_retries),
  CONSTRAINT executions_timing CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at),
  CONSTRAINT executions_finished_reason CHECK (stop_reason IS NULL OR finished_at IS NOT NULL),
  -- Метаданные — только JSON-объекты: строка с JSON внутри (двойное кодирование) или массив — отказ.
  CONSTRAINT executions_context_object CHECK (jsonb_typeof(context) = 'object'),
  CONSTRAINT executions_input_meta_object CHECK (jsonb_typeof(input_meta) = 'object'),
  CONSTRAINT executions_output_meta_object CHECK (jsonb_typeof(output_meta) = 'object'),
  CONSTRAINT executions_error_object CHECK (error IS NULL OR jsonb_typeof(error) = 'object'),
  -- Сигнальная проверка (не граница безопасности): код очищает метаданные до записи.
  CONSTRAINT executions_no_secrets CHECK (
    NOT platform_contains_secret(context) AND NOT platform_contains_secret(input_meta)
    AND NOT platform_contains_secret(output_meta) AND NOT platform_contains_secret(error)
  ),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE SET NULL (solution_id),
  FOREIGN KEY (agent_deployment_id, user_id) REFERENCES agent_deployments (id, user_id)
    ON DELETE SET NULL (agent_deployment_id),
  FOREIGN KEY (parent_execution_id, user_id) REFERENCES executions (id, user_id) ON DELETE SET NULL (parent_execution_id)
);

-- При создании исполнение обязано указывать решение; пустой ссылка становится только при удалении решения.
CREATE FUNCTION executions_insert_refs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.solution_id IS NULL THEN
    RAISE EXCEPTION 'execution % must reference a solution', NEW.id USING ERRCODE = '23502';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION executions_insert_refs() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE EXECUTE ON FUNCTION executions_insert_refs() FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE EXECUTE ON FUNCTION executions_insert_refs() FROM authenticated; END IF;
END $$;
CREATE TRIGGER executions_insert_refs BEFORE INSERT ON executions
  FOR EACH ROW EXECUTE FUNCTION executions_insert_refs();
CREATE UNIQUE INDEX executions_idempotency ON executions (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX executions_owner ON executions (user_id, created_at DESC);
CREATE INDEX executions_solution ON executions (solution_id, created_at DESC) WHERE solution_id IS NOT NULL;
CREATE INDEX executions_active ON executions (status, queued_at) WHERE status IN ('queued', 'running', 'retrying');

-- События исполнения: шаги, проверки прав, повторы, ошибки, расход. Только добавление.
CREATE TABLE execution_events (
  execution_id text NOT NULL,
  user_id text NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  type text NOT NULL CHECK (type IN ('status', 'step', 'authorization', 'retry', 'error', 'cost')),
  action text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (execution_id, seq),
  FOREIGN KEY (execution_id, user_id) REFERENCES executions (id, user_id) ON DELETE CASCADE,
  CONSTRAINT execution_events_data_object CHECK (jsonb_typeof(data) = 'object'),
  CONSTRAINT execution_events_no_secrets CHECK (NOT platform_contains_secret(data))
);
CREATE TRIGGER execution_events_append_only
  BEFORE UPDATE ON execution_events FOR EACH ROW EXECUTE FUNCTION platform_append_only();

-- Эффекты исполнения: не больше одного действия на логический шаг (execution_id, step_key).
-- Машина состояний — docs/PERSISTENCE_DESIGN.md, 4.1 (reserved → dispatched → committed | failed | unknown;
-- внутреннее действие Ketner — reserved → committed | failed). Источник авторизации в Slice A —
-- 'risk_low' или 'legacy_bot_enablement:<solution id>' (все действия бота: platform/risk.ts +
-- legacyApprovalPolicy('customer_bot')). 'grant:' и 'approval:' добавит срез разрешений.
CREATE TABLE execution_effects (
  execution_id text NOT NULL,
  user_id text NOT NULL,
  step_key text NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  action text NOT NULL,
  external boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved', 'dispatched', 'committed', 'failed', 'unknown', 'denied')),
  authorized_by text NOT NULL CHECK (authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$'),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 4),
  provider_idempotency_key text GENERATED ALWAYS AS ('ketner:' || execution_id || ':' || step_key) STORED,
  provider_supports_idempotency boolean NOT NULL DEFAULT false,
  idempotency_expires_at timestamptz,
  lease_expires_at timestamptz,
  dispatched_at timestamptz,
  failure_stage text CHECK (failure_stage IN ('before_dispatch', 'provider_rejected', 'reconciled_not_done')),
  resolved_by text,
  result_ref text,
  usage_run_id text,
  result_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (execution_id, step_key),
  FOREIGN KEY (execution_id, user_id) REFERENCES executions (id, user_id) ON DELETE CASCADE,
  CONSTRAINT execution_effects_open CHECK ((status IN ('reserved', 'dispatched')) = (finished_at IS NULL)),
  CONSTRAINT execution_effects_lease CHECK ((status IN ('reserved', 'dispatched')) = (lease_expires_at IS NOT NULL)),
  CONSTRAINT execution_effects_internal CHECK (external OR (status NOT IN ('dispatched', 'unknown') AND dispatched_at IS NULL)),
  CONSTRAINT execution_effects_dispatch_time CHECK ((status = 'dispatched') <= (dispatched_at IS NOT NULL)),
  CONSTRAINT execution_effects_key_retention
    CHECK (dispatched_at IS NULL OR NOT provider_supports_idempotency OR idempotency_expires_at IS NOT NULL),
  CONSTRAINT execution_effects_failure_stage CHECK ((status = 'failed') = (failure_stage IS NOT NULL)),
  CONSTRAINT execution_effects_result_meta_object CHECK (jsonb_typeof(result_meta) = 'object'),
  CONSTRAINT execution_effects_no_secrets CHECK (NOT platform_contains_secret(result_meta))
);
CREATE INDEX execution_effects_owner ON execution_effects (user_id, reserved_at DESC);
CREATE INDEX execution_effects_open_leases ON execution_effects (lease_expires_at) WHERE status IN ('reserved', 'dispatched');
CREATE INDEX execution_effects_unknown ON execution_effects (user_id, finished_at) WHERE status = 'unknown';

CREATE FUNCTION execution_effects_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ok boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('reserved', 'denied') OR NEW.attempts <> 1 OR NEW.dispatched_at IS NOT NULL THEN
      RAISE EXCEPTION 'execution effect must start as reserved or denied' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'reserved' AND NEW.lease_expires_at IS NULL THEN
      NEW.lease_expires_at := now() + interval '5 minutes';
    ELSIF NEW.status = 'denied' THEN
      NEW.lease_expires_at := NULL;
      NEW.finished_at := coalesce(NEW.finished_at, now());
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.execution_id <> OLD.execution_id OR NEW.user_id <> OLD.user_id OR NEW.step_key <> OLD.step_key
     OR NEW.action <> OLD.action OR NEW.external <> OLD.external OR NEW.authorized_by <> OLD.authorized_by
     OR NEW.provider_supports_idempotency <> OLD.provider_supports_idempotency
     OR NEW.reserved_at <> OLD.reserved_at THEN
    RAISE EXCEPTION 'execution effect identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.idempotency_expires_at IS NOT NULL AND NEW.idempotency_expires_at IS DISTINCT FROM OLD.idempotency_expires_at THEN
    RAISE EXCEPTION 'idempotency key retention cannot be changed' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = OLD.status THEN
    IF (NEW.result_ref, NEW.result_meta, NEW.usage_run_id, NEW.attempts, NEW.finished_at, NEW.dispatched_at,
        NEW.failure_stage, NEW.resolved_by)
       IS DISTINCT FROM (OLD.result_ref, OLD.result_meta, OLD.usage_run_id, OLD.attempts, OLD.finished_at,
        OLD.dispatched_at, OLD.failure_stage, OLD.resolved_by)
       OR (OLD.status NOT IN ('reserved', 'dispatched') AND NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at) THEN
      RAISE EXCEPTION 'execution effect in status % cannot be modified', OLD.status USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  ok := CASE
    WHEN OLD.status = 'reserved' AND NEW.status = 'dispatched' THEN
      OLD.external AND NEW.dispatched_at IS NOT NULL AND NEW.attempts = OLD.attempts
    WHEN OLD.status = 'reserved' AND NEW.status = 'failed' THEN
      NEW.failure_stage = 'before_dispatch' AND NEW.attempts = OLD.attempts
    WHEN OLD.status = 'reserved' AND NEW.status = 'denied' THEN NEW.attempts = OLD.attempts
    WHEN OLD.status = 'reserved' AND NEW.status = 'committed' THEN NOT OLD.external AND NEW.attempts = OLD.attempts
    WHEN OLD.status = 'dispatched' AND NEW.status = 'committed' THEN NEW.attempts = OLD.attempts
    WHEN OLD.status = 'dispatched' AND NEW.status = 'failed' THEN
      NEW.failure_stage = 'provider_rejected' AND NEW.attempts = OLD.attempts
    WHEN OLD.status = 'dispatched' AND NEW.status = 'unknown' THEN NEW.attempts = OLD.attempts
    WHEN OLD.status = 'unknown' AND NEW.status IN ('committed', 'failed') THEN
      NEW.resolved_by IS NOT NULL AND NEW.attempts = OLD.attempts
      AND (NEW.status = 'committed' OR NEW.failure_stage = 'reconciled_not_done')
    WHEN OLD.status = 'unknown' AND NEW.status = 'reserved' THEN
      OLD.provider_supports_idempotency AND OLD.idempotency_expires_at > now() AND NEW.attempts = OLD.attempts + 1
    WHEN OLD.status = 'failed' AND NEW.status = 'reserved' THEN NEW.attempts = OLD.attempts + 1
    ELSE false
  END;
  IF NOT ok THEN
    RAISE EXCEPTION 'execution effect: % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF NEW.status NOT IN ('reserved', 'dispatched') THEN
    NEW.lease_expires_at := NULL;
  END IF;
  IF NEW.status = 'reserved' THEN
    NEW.failure_stage := NULL;
    NEW.finished_at := NULL;
    NEW.result_ref := NULL;
    IF NEW.lease_expires_at IS NULL OR NEW.lease_expires_at <= now() THEN
      RAISE EXCEPTION 'retry needs a fresh lease' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION execution_effects_guard() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE EXECUTE ON FUNCTION execution_effects_guard() FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE EXECUTE ON FUNCTION execution_effects_guard() FROM authenticated; END IF;
END $$;
CREATE TRIGGER execution_effects_guard BEFORE INSERT OR UPDATE ON execution_effects
  FOR EACH ROW EXECUTE FUNCTION execution_effects_guard();

-- RLS без политик (в production событийный триггер rls_auto_enable включит его и сам; явно — чтобы
-- поведение не зависело от настройки проекта Supabase). Роли API Supabase прав не получают.
ALTER TABLE executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE execution_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE execution_effects ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['executions', 'execution_events', 'execution_effects'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Этап F: подключение Google и доставка заявок в таблицу (docs/STAGE_F_SHEETS.md). Текст после
    // заголовка дословно совпадает с docs/stage-f/0016_google_sheets.proposal.sql (тест
    // db/stage-f-migration.test.ts). String.raw: в регулярных выражениях SQL есть обратные косые черты.
    id: '0016_google_sheets',
    sql: String.raw`
-- =================================================================================================
-- 0016_google_sheets — подключение Google (drive.file) и доставка заявок в таблицу владельца
-- =================================================================================================

-- 1. Подключение Google одного аккаунта Ketner: refresh-токен только в зашифрованном виде
--    (AES-256-GCM, platform/token-crypto.ts, метка 'google-token'). Access-токен не хранится.
CREATE TABLE google_connections (
  user_id text PRIMARY KEY,
  google_sub text NOT NULL,
  google_email text,
  scopes text NOT NULL,
  refresh_token_enc text,
  spreadsheet_id text,
  spreadsheet_url text,
  status text NOT NULL CHECK (status IN ('connected', 'reconnect_required', 'sheet_missing', 'disconnected')),
  -- Только код сбоя (invalid_grant, not_found, trashed, quota, http_5xx, …), без текста ответа Google.
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_error_at timestamptz,
  last_ok_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Подключено — значит есть чем ходить в Google; отключено — токена нет.
  CONSTRAINT google_connections_token CHECK (
    (status = 'disconnected' AND refresh_token_enc IS NULL)
    OR (status <> 'disconnected' AND refresh_token_enc IS NOT NULL)
  ),
  -- Зашифрованная форма: v1.<iv>.<tag>.<body> (base64url). Открытый токен Google сюда не пройдёт.
  CONSTRAINT google_connections_token_format CHECK (
    refresh_token_enc IS NULL OR refresh_token_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  CONSTRAINT google_connections_drive_file CHECK (scopes LIKE '%https://www.googleapis.com/auth/drive.file%')
);

-- Доступ только серверу (как у таблиц журнала в 0015): роли API Supabase прав не получают.
ALTER TABLE google_connections ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE google_connections FROM %I', role_name);
    END IF;
  END LOOP;
END $$;

-- 2. Журнал: доставка заявки — отдельный вид исполнения со своим триггером.
--    'lead_created' не входит в COUNTED_TRIGGERS (platform/request-count.ts): доставка в таблицу не
--    засчитывается обращением тарифа. Имена ограничений — те, что Postgres дал встроенным CHECK в 0015
--    (<таблица>_<колонка>_check): executions_kind_check и executions_trigger_kind_check — сверено на
--    локальной тестовой схеме после 0000–0015 (20.11.2026).
ALTER TABLE executions DROP CONSTRAINT executions_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_kind_check CHECK (kind IN ('agent', 'delivery'));

ALTER TABLE executions DROP CONSTRAINT executions_trigger_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_trigger_kind_check
  CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event', 'lead_created'));

-- Доставка не исполняется агентом: у неё нет развёртывания и среды исполнения агента. Триггер
-- 'lead_created' — только у доставки, у агента его быть не может.
ALTER TABLE executions ADD CONSTRAINT executions_delivery_shape CHECK (
  (kind = 'delivery') = (trigger_kind = 'lead_created')
  AND (kind <> 'delivery' OR (agent_deployment_id IS NULL AND runtime IS NULL AND trigger_ref LIKE 'lead:%'))
);

-- Эффекты: шаг доставки — 'sheet_append' (первые 4 попытки) или 'sheet_append_r<n>' (ручной повтор);
-- существующие CHECK на step_key ('^[a-z][a-z0-9_-]{0,63}$') и authorized_by ('risk_low') уже подходят,
-- менять execution_effects не нужно.

-- Откат (для ревью; выполнять только вместе с удалением кода доставки):
--   DELETE FROM executions WHERE kind = 'delivery';
--   ALTER TABLE executions DROP CONSTRAINT executions_delivery_shape;
--   ALTER TABLE executions DROP CONSTRAINT executions_trigger_kind_check;
--   ALTER TABLE executions ADD CONSTRAINT executions_trigger_kind_check
--     CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event'));
--   ALTER TABLE executions DROP CONSTRAINT executions_kind_check;
--   ALTER TABLE executions ADD CONSTRAINT executions_kind_check CHECK (kind = 'agent');
--   DROP TABLE google_connections;
`,
  },
  {
    // Канал Telegram для клиентов бизнеса (docs/TELEGRAM_CHANNEL.md). Одобрено владельцем 30.11.2026
    // (вместе с таблицей telegram_chats и одним каналом на решение). Текст после заголовка дословно
    // совпадает с docs/telegram-channel/0017_telegram_channels.proposal.sql (тест
    // db/telegram-channel-migration.test.ts). String.raw: в регулярных выражениях SQL есть обратные
    // косые черты.
    id: '0017_telegram_channels',
    sql: String.raw`
-- =================================================================================================
-- 0017_telegram_channels — канал Telegram для клиентов бизнеса: бот владельца и чаты клиентов
-- =================================================================================================

-- 1. Канал: один бот Telegram владельца — одно решение Ketner. Токен бота — только в зашифрованном
--    виде (AES-256-GCM, platform/token-crypto.ts, метка 'telegram-bot-token'); секрет вебхука —
--    только sha256.
CREATE TABLE telegram_channels (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  user_id text NOT NULL,
  -- Одно решение — не больше одного канала Telegram (v1).
  solution_id text NOT NULL UNIQUE,
  -- Числовой id бота из getMe; занят только подключённым или сломанным каналом (индекс ниже).
  telegram_bot_id bigint NOT NULL CHECK (telegram_bot_id > 0),
  username text NOT NULL CHECK (username ~ '^[A-Za-z][A-Za-z0-9_]{3,31}$'),
  token_enc text,
  webhook_secret_hash text,
  status text NOT NULL CHECK (status IN ('connected', 'token_invalid', 'disconnected')),
  -- Только код сбоя (unauthorized, webhook_taken, http_5xx, …), без текста ответа Telegram.
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_error_at timestamptz,
  last_ok_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Отключён — ни токена, ни секрета; иначе есть оба (token_invalid хранит токен: «вернуть вебхук»).
  CONSTRAINT telegram_channels_token CHECK (
    (status = 'disconnected' AND token_enc IS NULL AND webhook_secret_hash IS NULL)
    OR (status <> 'disconnected' AND token_enc IS NOT NULL AND webhook_secret_hash IS NOT NULL)
  ),
  -- Зашифрованная форма: v1.<iv>.<tag>.<body> (base64url). Открытый токен (123456:AA…) сюда не пройдёт.
  CONSTRAINT telegram_channels_token_format CHECK (
    token_enc IS NULL OR token_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  CONSTRAINT telegram_channels_secret_format CHECK (
    webhook_secret_hash IS NULL OR webhook_secret_hash ~ '^[0-9a-f]{64}$'
  ),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);

-- Тот же бот — не больше чем у одного действующего канала; отключённый канал бота не держит.
CREATE UNIQUE INDEX telegram_channels_bot ON telegram_channels (telegram_bot_id)
  WHERE status <> 'disconnected';
CREATE INDEX telegram_channels_owner ON telegram_channels (user_id);

-- 2. Чат клиента в канале: текущий разговор, отметка «заблокировал бота» (403) и шаг диалога
--    заявки. chat.id хранится, пока есть разговор (TELEGRAM_CHANNEL.md, раздел 10): строка удаляется
--    вместе с разговором, каналом или решением.
CREATE TABLE telegram_chats (
  channel_id text NOT NULL REFERENCES telegram_channels (id) ON DELETE CASCADE,
  chat_id bigint NOT NULL CHECK (chat_id > 0),
  -- «Новый диалог» (/start) переключает на новый разговор; разговор посетителя 'tg:<chat.id>'.
  conversation_id text NOT NULL REFERENCES bot_conversations (id) ON DELETE CASCADE,
  -- 403 bot was blocked / user is deactivated: в этот чат не пишем; новое сообщение снимает отметку.
  blocked_at timestamptz,
  -- Диалог заявки: какой вопрос задан последним; имя — до вопроса о контакте.
  lead_step text CHECK (lead_step IN ('name', 'contact')),
  lead_name text CHECK (lead_name IS NULL OR char_length(lead_name) <= 200),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, chat_id),
  CONSTRAINT telegram_chats_lead CHECK (lead_name IS NULL OR lead_step = 'contact')
);

CREATE INDEX telegram_chats_conversation ON telegram_chats (conversation_id);

-- Доступ только серверу (как у google_connections в 0016): роли API Supabase прав не получают.
ALTER TABLE telegram_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_chats ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['telegram_channels', 'telegram_chats'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Шаблоны n8n, вариант A (docs/N8N_TEMPLATES.md, раздел 8): подключения аккаунтов провайдеров,
    // шаблоны у агентов и очередь очистки n8n. Текст с раздела «1.» — дословно предложение, одобренное
    // владельцем (docs/n8n/0018_n8n_templates.proposal.sql; проверка — db/n8n-templates-proposal.test.ts),
    // откат — docs/n8n/0018_n8n_templates.rollback.sql. String.raw: в регулярных выражениях SQL есть
    // обратные косые черты.
    id: '0018_n8n_templates',
    sql: String.raw`
-- =================================================================================================
-- 0018_n8n_templates — шаблоны на n8n, вариант A: подключения аккаунтов и шаблоны у агентов
-- =================================================================================================

-- 1. Подключение аккаунта провайдера (N8N_TEMPLATES.md, 3.2). Одна строка — один аккаунт одного
--    провайдера у одного аккаунта Ketner; подключение принадлежит аккаунту, а не агенту.
CREATE TABLE integration_connections (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  user_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('notion', 'slack', 'trello', 'google')),
  -- Постоянный id аккаунта у провайдера: рабочее пространство Notion, команда Slack, участник Trello,
  -- sub Google. По нему видно, тот ли аккаунт подключён снова, и считается место в тарифе:
  -- один аккаунт Google — одно место вместе с Таблицей (google_connections.google_sub).
  account_ref text NOT NULL CHECK (char_length(account_ref) BETWEEN 1 AND 200),
  -- Название для кабинета (рабочее пространство, команда); без почты, если провайдер её не показывает.
  account_label text CHECK (account_label IS NULL OR char_length(account_label) <= 200),
  scopes text NOT NULL CHECK (char_length(scopes) <= 2000),
  -- Учётные данные в n8n. Нет у отключённого подключения: их удаляют в n8n при отключении.
  n8n_credential_id text UNIQUE CHECK (n8n_credential_id IS NULL OR n8n_credential_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Зашифрованные токены (N8N_TEMPLATES.md, 3.3): копия долгоживущего токена (решение владельца
  -- 03.12.2026) или, у Notion, пара access и refresh — Ketner её единственный держатель, потому что
  -- Notion ротирует refresh-токен (решение владельца 04.12.2026). NULL у отключённого подключения.
  token_enc text,
  status text NOT NULL CHECK (status IN ('connected', 'reconnect_required', 'disconnected')),
  -- Только код сбоя (unauthorized, revoked, http_5xx, …), без текста ответа провайдера или n8n.
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_error_at timestamptz,
  last_ok_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_connections_id_user_key UNIQUE (id, user_id),
  -- Отключено — ни учётных данных в n8n, ни копии токена; иначе учётные данные в n8n есть.
  CONSTRAINT integration_connections_state CHECK (
    (status = 'disconnected' AND n8n_credential_id IS NULL AND token_enc IS NULL)
    OR (status <> 'disconnected' AND n8n_credential_id IS NOT NULL)
  ),
  -- Зашифрованная форма: v1.<iv>.<tag>.<body> (base64url). Открытый токен сюда не пройдёт.
  CONSTRAINT integration_connections_token_format CHECK (
    token_enc IS NULL OR token_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  )
);

-- Тот же аккаунт провайдера — одно действующее подключение на аккаунт Ketner; отключённые строки
-- остаются для истории до удаления аккаунта.
CREATE UNIQUE INDEX integration_connections_account ON integration_connections (user_id, provider, account_ref)
  WHERE status <> 'disconnected';
CREATE INDEX integration_connections_owner ON integration_connections (user_id);

-- 2. Шаблон, включённый у агента (N8N_TEMPLATES.md, 1.3 и 8.2): копия одобренного процесса в n8n,
--    отличается от исходника только ссылкой на учётные данные и секретом вебхука.
CREATE TABLE automation_deployments (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  user_id text NOT NULL,
  solution_id text NOT NULL,
  -- Шаблон из каталога в коде Ketner и его одобренная версия (JSON процесса в репозитории).
  template_id text NOT NULL CHECK (template_id ~ '^[a-z][a-z0-9_]{1,63}$'),
  template_version integer NOT NULL CHECK (template_version > 0),
  connection_id text NOT NULL,
  -- Поля шаблона — только данные по схеме шаблона (база, канал, список, число часов). Не логика.
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Копия процесса в n8n и её вебхук: адрес и секрет одной зашифрованной строкой (метка
  -- 'n8n-webhook-secret'). Нет у ещё не созданной (pending) и у снятой (removed).
  n8n_workflow_id text UNIQUE CHECK (n8n_workflow_id IS NULL OR n8n_workflow_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  webhook_secret_enc text,
  status text NOT NULL CHECK (status IN ('pending', 'active', 'paused', 'needs_attention', 'removed')),
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_error_at timestamptz,
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT automation_deployments_fields_object CHECK (jsonb_typeof(fields) = 'object'),
  -- Сигнальная проверка (как в журнале): код проверяет поля по схеме до записи.
  CONSTRAINT automation_deployments_no_secrets CHECK (NOT platform_contains_secret(fields)),
  CONSTRAINT automation_deployments_fields_size CHECK (octet_length(fields::text) <= 8192),
  -- Работающая или приостановленная копия есть в n8n и имеет секрет; созданная или снятая — нет.
  CONSTRAINT automation_deployments_state CHECK (
    (status IN ('pending', 'removed') AND n8n_workflow_id IS NULL AND webhook_secret_enc IS NULL)
    OR (status IN ('active', 'paused', 'needs_attention') AND n8n_workflow_id IS NOT NULL AND webhook_secret_enc IS NOT NULL)
  ),
  CONSTRAINT automation_deployments_secret_format CHECK (
    webhook_secret_enc IS NULL OR webhook_secret_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  -- Удаление агента удаляет его шаблоны (копии в n8n уходят в очередь очистки — раздел 3).
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE,
  -- Подключение того же владельца. Удалить подключение, пока на него ссылаются шаблоны, нельзя:
  -- код сначала снимает шаблоны (N8N_TEMPLATES.md, 3.4). Чужое подключение не подставить.
  FOREIGN KEY (connection_id, user_id) REFERENCES integration_connections (id, user_id) ON DELETE RESTRICT
);

-- Один включённый экземпляр шаблона у агента; снятые остаются для истории.
CREATE UNIQUE INDEX automation_deployments_template ON automation_deployments (solution_id, template_id)
  WHERE status <> 'removed';
CREATE INDEX automation_deployments_owner ON automation_deployments (user_id);
CREATE INDEX automation_deployments_connection ON automation_deployments (connection_id);

-- 3. Очередь очистки n8n (N8N_TEMPLATES.md, 2.2 и 3.4): объекты, которые нужно удалить в n8n, а
--    строка Ketner уже удалена — агент удалён (каскад), аккаунт стёрт, или n8n был недоступен.
--    Без user_id и других персональных данных: только непрозрачные id объектов n8n. Обход удаляет
--    объект в n8n и строку очереди; 404 от n8n — тоже успех.
CREATE TABLE n8n_purge_queue (
  object_kind text NOT NULL CHECK (object_kind IN ('workflow', 'credential', 'execution')),
  n8n_id text NOT NULL CHECK (n8n_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  reason text NOT NULL CHECK (reason IN ('solution_deleted', 'connection_deleted', 'account_erased', 'n8n_unavailable')),
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  PRIMARY KEY (object_kind, n8n_id)
);

-- Удалили строку с живым объектом n8n (каскад от решения, стирание аккаунта) — объект в очередь.
-- Обычный путь (код сначала удаляет в n8n, потом обнуляет id) сюда ничего не кладёт. Две функции, а
-- не одна: plpgsql не обращается к полю, которого нет у строки другой таблицы.
CREATE FUNCTION automation_deployments_purge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.n8n_workflow_id IS NOT NULL THEN
    INSERT INTO n8n_purge_queue (object_kind, n8n_id, reason)
    VALUES ('workflow', OLD.n8n_workflow_id, 'solution_deleted')
    ON CONFLICT (object_kind, n8n_id) DO NOTHING;
  END IF;
  RETURN OLD;
END $$;

CREATE FUNCTION integration_connections_purge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.n8n_credential_id IS NOT NULL THEN
    INSERT INTO n8n_purge_queue (object_kind, n8n_id, reason)
    VALUES ('credential', OLD.n8n_credential_id, 'connection_deleted')
    ON CONFLICT (object_kind, n8n_id) DO NOTHING;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER automation_deployments_purge AFTER DELETE ON automation_deployments
  FOR EACH ROW EXECUTE FUNCTION automation_deployments_purge();
CREATE TRIGGER integration_connections_purge AFTER DELETE ON integration_connections
  FOR EACH ROW EXECUTE FUNCTION integration_connections_purge();

-- Доступ только серверу (как у google_connections и telegram_channels): роли API Supabase прав не
-- получают.
ALTER TABLE integration_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE n8n_purge_queue ENABLE ROW LEVEL SECURITY;
REVOKE EXECUTE ON FUNCTION automation_deployments_purge() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION integration_connections_purge() FROM PUBLIC;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['integration_connections', 'automation_deployments', 'n8n_purge_queue'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Одобрение владельцем письма клиенту для шаблона «Подтверждение клиенту из Gmail»
    // (docs/N8N_GOOGLE_TEMPLATES.md, 5): execution_effects.authorized_by принимает
    // 'template_approval:<id шаблона у агента>'. Текст с раздела «1.» — дословно предложение, одобренное
    // владельцем (docs/n8n/0019_template_approval.proposal.sql; проверка —
    // db/template-approval-proposal.test.ts), откат — docs/n8n/0019_template_approval.rollback.sql.
    // String.raw: в регулярном выражении SQL могут быть обратные косые черты.
    id: '0019_template_approval',
    sql: String.raw`
-- =================================================================================================
-- 0019_template_approval — одобрение владельцем письма клиенту для шаблона Gmail
-- =================================================================================================

-- 1. Источник разрешения эффекта: добавлено одобрение шаблона владельцем.
ALTER TABLE execution_effects DROP CONSTRAINT execution_effects_authorized_by_check;
ALTER TABLE execution_effects ADD CONSTRAINT execution_effects_authorized_by_check CHECK (
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$|^template_approval:[A-Za-z0-9_-]{16,64}$'
);
`,
  },
  {
    // Канал WhatsApp для клиентов бизнеса (docs/WHATSAPP_CHANNEL.md). Одобрено владельцем 09.12.2026
    // («согласен на 0020», резервная копия от 09.12.2026). Текст после заголовка дословно совпадает с
    // docs/whatsapp-channel/0020_whatsapp_channels.proposal.sql (тест db/whatsapp-channel-proposal.test.ts),
    // откат — docs/whatsapp-channel/0020_whatsapp_channels.rollback.sql. String.raw: в регулярных
    // выражениях SQL есть обратные косые черты.
    id: '0020_whatsapp_channels',
    sql: String.raw`
-- =================================================================================================
-- 0020_whatsapp_channels — канал WhatsApp для клиентов бизнеса: номера и чаты клиентов
-- =================================================================================================

-- 1. Канал: один номер WhatsApp Business — одно решение Ketner.
--    access = 'platform' — номер в аккаунте WhatsApp самого Ketner (пилот): токен системного
--    пользователя Ketner лежит в окружении (WHATSAPP_ACCESS_TOKEN), в базе токена нет.
--    access = 'embedded' — номер владельца, подключённый через Embedded Signup (после App Review):
--    токен бизнеса — только в зашифрованном виде (AES-256-GCM, platform/token-crypto.ts,
--    метка 'whatsapp-business-token').
CREATE TABLE whatsapp_channels (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  user_id text NOT NULL,
  -- Одно решение — не больше одного канала WhatsApp (v1).
  solution_id text NOT NULL UNIQUE,
  -- id номера и аккаунта WhatsApp Business (WABA) в Meta — числа, храним строкой.
  phone_number_id text NOT NULL CHECK (phone_number_id ~ '^[0-9]{5,30}$'),
  waba_id text NOT NULL CHECK (waba_id ~ '^[0-9]{5,30}$'),
  -- Номер, как его показывает Meta («+7 701 000-00-00»), и одобренное Meta имя — для карточки.
  display_phone text NOT NULL CHECK (char_length(display_phone) BETWEEN 4 AND 32),
  verified_name text CHECK (verified_name IS NULL OR char_length(verified_name) <= 200),
  access text NOT NULL CHECK (access IN ('platform', 'embedded')),
  token_enc text,
  status text NOT NULL CHECK (status IN ('connected', 'token_invalid', 'disconnected')),
  -- Только код сбоя (unauthorized, number_unregistered, http_5xx, …), без текста ответа Meta.
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_error_at timestamptz,
  last_ok_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- platform — токена в базе нет никогда; embedded — токен есть, пока канал не отключён.
  CONSTRAINT whatsapp_channels_token CHECK (
    (access = 'platform' AND token_enc IS NULL)
    OR (access = 'embedded' AND status = 'disconnected' AND token_enc IS NULL)
    OR (access = 'embedded' AND status <> 'disconnected' AND token_enc IS NOT NULL)
  ),
  -- Зашифрованная форма: v1.<iv>.<tag>.<body> (base64url). Открытый токен (EAA…) сюда не пройдёт.
  CONSTRAINT whatsapp_channels_token_format CHECK (
    token_enc IS NULL OR token_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);

-- Тот же номер — не больше чем у одного действующего канала: вебхук находит канал по phone_number_id.
CREATE UNIQUE INDEX whatsapp_channels_number ON whatsapp_channels (phone_number_id)
  WHERE status <> 'disconnected';
CREATE INDEX whatsapp_channels_owner ON whatsapp_channels (user_id);

-- 2. Чат клиента в канале: текущий разговор, окно обслуживания 24 часа, «стоп» и шаг диалога
--    заявки. Адрес клиента хранится, пока есть разговор (WHATSAPP_CHANNEL.md, раздел 9): строка
--    удаляется вместе с разговором, каналом или решением.
CREATE TABLE whatsapp_chats (
  channel_id text NOT NULL REFERENCES whatsapp_channels (id) ON DELETE CASCADE,
  -- Кому отвечать: wa_id (номер в международном формате, только цифры) или BSUID — id клиента в
  -- рамках бизнеса, который Meta присылает вместо номера, если клиент скрыл номер.
  wa_user text NOT NULL CHECK (wa_user ~ '^[A-Za-z0-9._:-]{3,128}$'),
  conversation_id text NOT NULL REFERENCES bot_conversations (id) ON DELETE CASCADE,
  -- Последнее входящее сообщение: окно обслуживания (24 часа) считается от него. Вне окна Ketner
  -- не пишет — шаблонов в v1 нет.
  last_inbound_at timestamptz NOT NULL,
  -- Клиент написал «стоп»: больше не отвечаем, пока не напишет снова (раздел 5).
  stopped_at timestamptz,
  -- Диалог заявки: какой вопрос задан последним; имя — до вопроса о контакте.
  lead_step text CHECK (lead_step IN ('name', 'contact')),
  lead_name text CHECK (lead_name IS NULL OR char_length(lead_name) <= 200),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, wa_user),
  CONSTRAINT whatsapp_chats_lead CHECK (lead_name IS NULL OR lead_step = 'contact')
);

CREATE INDEX whatsapp_chats_conversation ON whatsapp_chats (conversation_id);

-- Доступ только серверу (как у telegram_channels в 0017): роли API Supabase прав не получают.
ALTER TABLE whatsapp_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_chats ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['whatsapp_channels', 'whatsapp_chats'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Провайдер amoCRM для шаблона «Заявка → amoCRM» (docs/N8N_AMOCRM.md). Одобрено владельцем
    // 09.12.2026 (копия базы от 09.12.2026). Текст — как в предложении
    // docs/amocrm/0021_amocrm_provider.proposal.sql (тест db/amocrm-provider-proposal.test.ts),
    // откат — docs/amocrm/0021_amocrm_provider.rollback.sql.
    id: '0021_amocrm_provider',
    sql: `
-- =================================================================================================
-- 0021_amocrm_provider — подключение amoCRM для шаблона «Заявка → amoCRM»
-- =================================================================================================

-- 1. Провайдер amoCRM.
ALTER TABLE integration_connections DROP CONSTRAINT integration_connections_provider_check;
ALTER TABLE integration_connections ADD CONSTRAINT integration_connections_provider_check
  CHECK (provider IN ('notion', 'slack', 'trello', 'google', 'amocrm'));
`,
  },
  {
    // Агент-работник v1: записи клиентов и журнал по записи (docs/AGENT_WORKER_V1.md). SQL одобрен
    // владельцем 13.12.2026 с правкой «срок решения по ожидающим изменениям» (внесена); запись в
    // список — PR на ревью владельца. Текст дословно совпадает с
    // docs/agent-worker/0022_agent_worker.proposal.sql (тест db/agent-worker-migration.test.ts),
    // откат — docs/agent-worker/0022_agent_worker.rollback.sql. String.raw: в регулярных выражениях
    // SQL есть обратные косые черты.
    id: '0022_agent_worker',
    sql: String.raw`
-- =================================================================================================
-- 0022_agent_worker — агент-работник v1: записи клиентов и журнал по записи
-- (docs/AGENT_WORKER_V1.md, разделы 5.2, 6, 7, 10)
-- =================================================================================================

-- 1. Записи клиентов. Запись в Ketner — источник правды; событие в Google Календаре — её копия.
CREATE TABLE agent_bookings (
  -- 'bk' + 24 символа base32hex: этот же id — id события Google Календаря (идемпотентная вставка).
  id text PRIMARY KEY CHECK (id ~ '^bk[0-9a-v]{24}$'),
  user_id text NOT NULL,
  solution_id text NOT NULL,
  -- Удаление разговора запись не удаляет: она остаётся без разговора (окно удаления это говорит).
  conversation_id text REFERENCES bot_conversations (id) ON DELETE SET NULL,
  channel text NOT NULL CHECK (channel IN ('web', 'telegram', 'whatsapp')),
  service_key text NOT NULL CHECK (service_key ~ '^[a-z0-9_-]{1,40}$'),
  service_name text NOT NULL CHECK (char_length(service_name) BETWEEN 1 AND 120),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  customer_name text NOT NULL CHECK (char_length(customer_name) BETWEEN 1 AND 200),
  customer_contact text CHECK (customer_contact IS NULL OR char_length(customer_contact) BETWEEN 3 AND 200),
  status text NOT NULL
    CHECK (status IN ('awaiting_owner', 'confirmed', 'declined', 'expired', 'cancelled', 'rescheduled')),
  -- Кто подтвердил: сам агент (в пределах дневного предела) или владелец. Остаётся и после отмены:
  -- отменённая автозапись не освобождает место в дневном пределе.
  confirmed_by text CHECK (confirmed_by IN ('auto', 'owner')),
  -- Перенос: новая строка, у прежней статус 'rescheduled'.
  rescheduled_from text REFERENCES agent_bookings (id) ON DELETE SET NULL,
  -- Что ждёт владельца: создание, перенос (новая строка) или отмена (у подтверждённой записи).
  pending_change text CHECK (pending_change IN ('create', 'reschedule', 'cancel')),
  -- Срок решения владельца по ожидающему изменению. Истёк — изменение не применяется, запись
  -- остаётся как была, клиенту сообщение (AGENT_WORKER_V1, 6.1 и 6.2).
  decision_until timestamptz,
  calendar_synced boolean NOT NULL DEFAULT false,
  reminder_status text NOT NULL DEFAULT 'none'
    CHECK (reminder_status IN ('none', 'scheduled', 'sent', 'skipped_late', 'skipped_no_channel', 'skipped_window', 'failed')),
  remind_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_bookings_span CHECK (ends_at > starts_at AND ends_at - starts_at <= interval '8 hours'),
  -- У любого ожидающего изменения есть срок решения, и только у него.
  CONSTRAINT agent_bookings_decision CHECK ((pending_change IS NOT NULL) = (decision_until IS NOT NULL)),
  -- Ждёт владельца ровно то, что создаёт или переносит; отмена ждёт у подтверждённой записи.
  CONSTRAINT agent_bookings_awaiting CHECK (
    (status = 'awaiting_owner') = COALESCE(pending_change IN ('create', 'reschedule'), false)
  ),
  CONSTRAINT agent_bookings_pending_cancel CHECK (pending_change IS DISTINCT FROM 'cancel' OR status = 'confirmed'),
  CONSTRAINT agent_bookings_pending_reschedule CHECK (
    pending_change IS DISTINCT FROM 'reschedule' OR rescheduled_from IS NOT NULL
  ),
  CONSTRAINT agent_bookings_confirmed_by CHECK (status <> 'confirmed' OR confirmed_by IS NOT NULL),
  -- Запись с сайта — только с контактом: id посетителя создаёт сам браузер.
  CONSTRAINT agent_bookings_web_contact CHECK (channel <> 'web' OR customer_contact IS NOT NULL),
  CONSTRAINT agent_bookings_reminder CHECK ((reminder_status = 'scheduled') = (remind_at IS NOT NULL)),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);

-- Занятое время решения: подтверждённые и ждущие владельца.
CREATE INDEX agent_bookings_busy ON agent_bookings (solution_id, starts_at)
  WHERE status IN ('awaiting_owner', 'confirmed');
CREATE INDEX agent_bookings_conversation ON agent_bookings (conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX agent_bookings_owner ON agent_bookings (user_id);
-- Фоновый обход: напоминания и истёкшие сроки решения.
CREATE INDEX agent_bookings_remind ON agent_bookings (remind_at) WHERE reminder_status = 'scheduled';
CREATE INDEX agent_bookings_decision ON agent_bookings (decision_until) WHERE decision_until IS NOT NULL;
-- Дневной предел автозаписей: созданные агентом сами, без переносов.
CREATE INDEX agent_bookings_auto_day ON agent_bookings (solution_id, created_at)
  WHERE confirmed_by = 'auto' AND rescheduled_from IS NULL;
-- Ссылка переноса: ON DELETE SET NULL у самоссылки иначе просматривал бы всю таблицу на каждую
-- удалённую строку (удаление по сроку хранения идёт пачками).
CREATE INDEX agent_bookings_rescheduled_from ON agent_bookings (rescheduled_from)
  WHERE rescheduled_from IS NOT NULL;
-- Срок хранения: 180 дней после визита.
CREATE INDEX agent_bookings_retention ON agent_bookings (ends_at);

-- 2. Журнал: исполнение по записи (решение владельца, напоминание, срок решения). Триггер
--    'booking_event' — только у него, и его нет в COUNTED_TRIGGERS: обращением тарифа не считается.
ALTER TABLE executions DROP CONSTRAINT executions_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_kind_check CHECK (kind IN ('agent', 'delivery', 'booking'));
ALTER TABLE executions DROP CONSTRAINT executions_trigger_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_trigger_kind_check
  CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event',
                          'lead_created', 'booking_event'));
ALTER TABLE executions ADD CONSTRAINT executions_booking_shape CHECK (
  (kind = 'booking') = (trigger_kind = 'booking_event')
  AND (kind <> 'booking' OR (agent_deployment_id IS NULL AND runtime IS NULL AND trigger_ref LIKE 'booking:%'))
);

-- 3. Кто разрешил внешнее действие: одобрение владельцем конкретной записи и заранее выданное
--    разрешение (перенос и отмена до срока, напоминание).
ALTER TABLE execution_effects DROP CONSTRAINT execution_effects_authorized_by_check;
ALTER TABLE execution_effects ADD CONSTRAINT execution_effects_authorized_by_check CHECK (
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$|^template_approval:[A-Za-z0-9_-]{16,64}$|^owner_approval:bk[0-9a-v]{24}$|^standing_permission:booking\.(change|reminder)$'
);

-- 4. Доступ только серверу (как у whatsapp_channels в 0020): роли API Supabase прав не получают.
ALTER TABLE agent_bookings ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE agent_bookings FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // «Ответить самому» (docs/OWNER_TAKEOVER.md): владелец ведёт разговор сам. SQL одобрен владельцем
    // 14.12.2026; текст дословно совпадает с docs/owner-takeover/0023_conversation_takeover.proposal.sql
    // (тест db/owner-takeover-migration.test.ts), откат — …rollback.sql рядом.
    id: '0023_conversation_takeover',
    sql: `
ALTER TABLE bot_conversations
  -- Кто ведёт разговор: id пользователя Ketner (сейчас всегда владелец решения).
  ADD COLUMN taken_over_by text,
  -- С какого момента агент молчит.
  ADD COLUMN taken_over_at timestamptz,
  -- Последнее действие владельца в разговоре (взял разговор, ответил). Через 30 минут без
  -- действий разговор сам возвращается агенту (проверка при следующем сообщении клиента).
  ADD COLUMN owner_active_at timestamptz;

ALTER TABLE bot_conversations ADD CONSTRAINT bot_conversations_takeover CHECK (
  (taken_over_by IS NULL AND taken_over_at IS NULL AND owner_active_at IS NULL)
  OR (
    taken_over_by IS NOT NULL
    AND taken_over_at IS NOT NULL
    AND owner_active_at IS NOT NULL
    AND owner_active_at >= taken_over_at
  )
);
`,
  },
  {
    // «Черновик» (docs/DRAFT_MODE.md): ответ агента ждёт владельца. SQL одобрен владельцем
    // 14.12.2026; текст дословно совпадает с docs/draft-mode/0024_bot_reply_drafts.proposal.sql
    // (тест db/draft-mode-migration.test.ts), откат — …rollback.sql рядом.
    id: '0024_bot_reply_drafts',
    sql: `
CREATE TABLE bot_reply_drafts (
  -- 'dr' + 24 символа base32hex: id в кнопках Telegram (\`dr:s:<id>\`, 31 байт из 64).
  id text PRIMARY KEY CHECK (id ~ '^dr[0-9a-v]{24}$'),
  user_id text NOT NULL,
  solution_id text NOT NULL,
  conversation_id text NOT NULL REFERENCES bot_conversations (id) ON DELETE CASCADE,
  -- Последнее сообщение клиента, на которое отвечает черновик.
  question_message_id text NOT NULL,
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
  -- Агент предложил оставить контакт: после «Отправить» клиент увидит форму заявки, как сейчас.
  offer_contact boolean NOT NULL DEFAULT false,
  status text NOT NULL
    CHECK (status IN ('pending', 'sent', 'edited', 'expired', 'superseded', 'cancelled')),
  -- Срок решения владельца. Истёк — клиенту предложение оставить контакт, кнопки не действуют.
  decide_until timestamptz NOT NULL,
  decided_at timestamptz,
  -- Ответ, ушедший клиенту (bot_messages.id), — только у sent и edited.
  sent_message_id text,
  -- Сообщение владельцу в Telegram (бот Ketner): снять кнопки после решения или срока.
  owner_chat_id bigint,
  owner_message_id bigint,
  -- «Исправить» в Telegram: вопрос «напишите ответ» — ответ владельца на него и есть исправление.
  edit_prompt_message_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bot_reply_drafts_decided CHECK ((status = 'pending') = (decided_at IS NULL)),
  CONSTRAINT bot_reply_drafts_sent CHECK ((status IN ('sent', 'edited')) = (sent_message_id IS NOT NULL)),
  CONSTRAINT bot_reply_drafts_owner_message CHECK ((owner_chat_id IS NULL) = (owner_message_id IS NULL)),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);

-- В разговоре ждёт не больше одного черновика: новый вопрос клиента заменяет прежний черновик.
CREATE UNIQUE INDEX bot_reply_drafts_one_pending
  ON bot_reply_drafts (conversation_id) WHERE status = 'pending';
-- Обход сроков (раз в минуту): только ждущие.
CREATE INDEX bot_reply_drafts_due ON bot_reply_drafts (decide_until) WHERE status = 'pending';
-- «Исправить» в Telegram: ответ владельца находит черновик по вопросу бота.
CREATE INDEX bot_reply_drafts_edit_prompt
  ON bot_reply_drafts (owner_chat_id, edit_prompt_message_id)
  WHERE status = 'pending' AND edit_prompt_message_id IS NOT NULL;
-- Кабинет: черновики решения, новые сверху.
CREATE INDEX bot_reply_drafts_solution ON bot_reply_drafts (solution_id, created_at DESC);

-- 2. Доступ только серверу (как у agent_bookings в 0022): роли API Supabase прав не получают.
ALTER TABLE bot_reply_drafts ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE bot_reply_drafts FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // docs/PAYMENTS_CORE.md, раздел 4; одобрена владельцем 17.12.2026 (как предложено).
    id: '0025_payments',
    sql: `
-- 1. Подписка у провайдера: одна строка на подписку. Состояние — как у провайдера; доступ к тарифу
--    вычисляет сервер (раздел 5 проекта), в базе не хранится.
CREATE TABLE payment_subscriptions (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  provider text NOT NULL CHECK (provider IN ('dodo')),
  -- Из какого режима пришла: тестовые подписки дают тариф только в песочнице.
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  user_id text NOT NULL,
  customer_id text NOT NULL CHECK (char_length(customer_id) BETWEEN 1 AND 128),
  tier text NOT NULL CHECK (tier IN ('start', 'growth', 'business', 'scale')),
  status text NOT NULL CHECK (
    status IN ('pending', 'active', 'past_due', 'on_hold', 'paused', 'cancelled', 'failed', 'expired')
  ),
  -- До какого числа оплачено (next_billing_date провайдера).
  current_period_end timestamptz,
  -- Конец льготного периода после неудачного платежа; NULL — платежи в порядке.
  grace_until timestamptz,
  -- Время последнего применённого события: более старые события состояние не меняют.
  last_event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Тариф аккаунта: подписки аккаунта.
CREATE INDEX payment_subscriptions_user ON payment_subscriptions (user_id);
-- Обход раз в час: льготные периоды, которые кончились или скоро кончатся.
CREATE INDEX payment_subscriptions_grace
  ON payment_subscriptions (grace_until) WHERE grace_until IS NOT NULL;

-- 2. Журнал вебхуков. Первичный ключ — id события провайдера (webhook-id): повтор не применяется.
--    Без личных данных: summary — только статус, продукт и даты.
CREATE TABLE payment_events (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  provider text NOT NULL CHECK (provider IN ('dodo')),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  type text NOT NULL CHECK (char_length(type) BETWEEN 1 AND 64),
  occurred_at timestamptz NOT NULL,
  subscription_id text,
  -- NULL — не сопоставлено с аккаунтом (outcome = 'unmatched') или стёрто при удалении аккаунта.
  user_id text,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored', 'unmatched')),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_events_subscription
  ON payment_events (subscription_id, occurred_at DESC) WHERE subscription_id IS NOT NULL;
-- «Состояние» и /admin: несопоставленные события.
CREATE INDEX payment_events_unmatched
  ON payment_events (received_at DESC) WHERE outcome = 'unmatched';

-- 3. Выданные ссылки на оплату: сопоставление подписки с аккаунтом и предел частоты.
CREATE TABLE payment_checkouts (
  session_id text PRIMARY KEY CHECK (char_length(session_id) BETWEEN 1 AND 128),
  provider text NOT NULL CHECK (provider IN ('dodo')),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  user_id text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('start', 'growth', 'business', 'scale')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_checkouts_user ON payment_checkouts (user_id, created_at DESC);

-- 4. Доступ только серверу (как у 0022–0024): роли API Supabase прав не получают.
ALTER TABLE payment_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_checkouts ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['payment_subscriptions', 'payment_events', 'payment_checkouts'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // docs/PRODUCT_V2.md, часть 1, раздел 1.3 (Telegram Business); одобрена владельцем 19.12.2026
    // (PR #228, #230), резервная копия базы — 19.12.2026.
    id: '0026_telegram_business',
    sql: `
-- 1. Подключение бота Ketner к аккаунту владельца. Строка на каждый business_connection_id.
CREATE TABLE telegram_business_connections (
  -- business_connection_id из Telegram (строка, формат Telegram не обещает).
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  -- Пользователь Ketner: найден по users.telegramChatId = tg_user_id. NULL — владелец ещё не
  -- привязал Telegram к Ketner (status = 'pending_link'); бот пишет ему, как привязать.
  user_id text,
  -- Какой агент отвечает. NULL — не выбран (агент молчит, владельцу — просьба выбрать).
  solution_id text REFERENCES solutions (id) ON DELETE SET NULL,
  -- Telegram-аккаунт владельца (BusinessConnection.user.id).
  tg_user_id bigint NOT NULL,
  -- Личный чат владельца с ботом Ketner (BusinessConnection.user_chat_id): сюда черновики, кнопки
  -- и подсказки, в том числе при 'pending_link', когда пользователя Ketner ещё нет.
  user_chat_id bigint NOT NULL,
  -- Права из BusinessConnection.rights на момент последнего обновления.
  can_reply boolean NOT NULL DEFAULT false,
  can_read_messages boolean NOT NULL DEFAULT false,
  -- BusinessConnection.is_enabled: владелец не отключил бота в Telegram.
  is_enabled boolean NOT NULL,
  -- Как агент отвечает в этих чатах: 'draft' — только черновик владельцу (по умолчанию),
  -- 'auto' — сам, 'off' — молчит (подключение остаётся).
  mode text NOT NULL DEFAULT 'draft' CHECK (mode IN ('off', 'draft', 'auto')),
  status text NOT NULL CHECK (status IN ('pending_link', 'connected', 'disconnected')),
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT telegram_business_connections_link CHECK ((status = 'pending_link') = (user_id IS NULL)),
  CONSTRAINT telegram_business_connections_solution CHECK (solution_id IS NULL OR user_id IS NOT NULL)
);
-- У одного Telegram-аккаунта — одно действующее подключение к боту Ketner.
CREATE UNIQUE INDEX telegram_business_connections_account
  ON telegram_business_connections (tg_user_id) WHERE status <> 'disconnected';
CREATE INDEX telegram_business_connections_user ON telegram_business_connections (user_id);

-- 2. Чат клиента с владельцем → разговор Ketner (bot_conversations, visitor_id 'tgb:<chat_id>').
CREATE TABLE telegram_business_chats (
  connection_id text NOT NULL REFERENCES telegram_business_connections (id) ON DELETE CASCADE,
  chat_id bigint NOT NULL,
  -- Разговор создаётся, только когда агент взялся за чат (раздел 1.6): до этого текста нет.
  conversation_id text REFERENCES bot_conversations (id) ON DELETE CASCADE,
  -- Последнее входящее от клиента: окно 24 часа права can_reply (раздел 1.2).
  last_inbound_at timestamptz,
  -- Последнее сообщение, которое владелец написал сам (если Telegram их присылает, 1.2, п. 8 —
  -- проверка 1b). Владелец написал — агент молчит в чате 30 минут (1.6, п. 5).
  owner_outbound_at timestamptz,
  -- Первый ответ бота в этом чате ушёл с подписью «— ИИ-помощник <бизнес>» (решение владельца
  -- 19.12.2026, раздел 7, п. 1). Ставится тем же UPDATE … WHERE ai_signed_at IS NULL, что решает,
  -- добавлять ли подпись: повторная отправка подписи не дублирует.
  ai_signed_at timestamptz,
  -- «Не отвечать в этом чате»: владелец исключил чат или агент решил, что чат личный.
  ignored_at timestamptz,
  ignore_reason text CHECK (ignore_reason IN ('owner', 'personal')),
  -- Шаг текстового диалога заявки, как в telegram_chats (0017).
  lead_step text CHECK (lead_step IN ('name', 'contact')),
  lead_name text CHECK (lead_name IS NULL OR char_length(lead_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, chat_id),
  CONSTRAINT telegram_business_chats_ignored CHECK ((ignored_at IS NULL) = (ignore_reason IS NULL)),
  CONSTRAINT telegram_business_chats_lead CHECK (lead_name IS NULL OR lead_step = 'contact')
);
CREATE UNIQUE INDEX telegram_business_chats_conversation
  ON telegram_business_chats (conversation_id) WHERE conversation_id IS NOT NULL;

-- 3. Запись клиента из личного чата владельца: новый канал у agent_bookings (0022).
ALTER TABLE agent_bookings DROP CONSTRAINT IF EXISTS agent_bookings_channel_check;
ALTER TABLE agent_bookings ADD CONSTRAINT agent_bookings_channel_check
  CHECK (channel IN ('web', 'telegram', 'whatsapp', 'telegram_business'));

-- 4. Доступ только серверу (как у agent_bookings в 0022): роли API Supabase прав не получают.
ALTER TABLE telegram_business_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_business_chats ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['telegram_business_connections', 'telegram_business_chats'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Этапы продажи и напоминания замолчавшему клиенту (docs/PRODUCT_V2.md, 1.4, шаг 1e). Текст —
    // дословно из docs/product-v2/0027_sales_followups.proposal.sql; одобрен владельцем в принципе
    // 19.12.2026 (PR #228). Слияние — после резервной копии базы, подтверждённой владельцем.
    id: '0027_sales_followups',
    sql: `
-- 1. Этап продажи и отказ клиента от напоминаний — у разговора.
ALTER TABLE bot_conversations
  -- Где разговор: выясняем задачу → назвали цену → записали → передали владельцу → закрыт.
  -- NULL — разговор не продажный (вопрос-ответ) или старый.
  ADD COLUMN sales_stage text
    CHECK (sales_stage IN ('qualify', 'price', 'booked', 'handed_over', 'closed')),
  ADD COLUMN sales_stage_at timestamptz,
  -- Клиент попросил не писать («не пишите», «не актуально», «стоп»): напоминаний больше нет —
  -- ждущие шаги снимаются тем же обработчиком сообщения (skip_reason 'opt_out').
  ADD COLUMN followups_opt_out_at timestamptz;
ALTER TABLE bot_conversations ADD CONSTRAINT bot_conversations_sales_stage
  CHECK ((sales_stage IS NULL) = (sales_stage_at IS NULL));

-- 2. Напоминания. Строка на шаг цепочки; цепочка привязана к последнему сообщению клиента
-- (anchor_message_id): новое сообщение клиента отменяет оставшиеся шаги и начинает новую.
CREATE TABLE conversation_followups (
  -- 'fu' + 24 символа base32hex: id в кнопках бота Ketner (\`fu:s:<id>\`).
  id text PRIMARY KEY CHECK (id ~ '^fu[0-9a-v]{24}$'),
  user_id text NOT NULL,
  solution_id text NOT NULL,
  conversation_id text NOT NULL REFERENCES bot_conversations (id) ON DELETE CASCADE,
  anchor_message_id text NOT NULL,
  -- 1 — через сутки, 2 — через 3 дня, 3 — через 7 дней (сроки — в настройках агента).
  step smallint NOT NULL CHECK (step IN (1, 2, 3)),
  due_at timestamptz NOT NULL,
  -- Кто отправляет: бот (окно канала открыто) или владелец сам (окно закрыто, раздел 1.4).
  -- Бот — только шаг 1 (решение владельца: не больше одного автоматического напоминания).
  delivery text NOT NULL CHECK (delivery IN ('bot', 'owner')),
  status text NOT NULL CHECK (status IN (
    'scheduled',      -- ждёт срока
    'drafted',        -- текст готов, ждёт владельца (режим «Черновик» или delivery = 'owner')
    'sent',           -- бот отправил
    'owner_sent',     -- владелец отметил «отправил сам»
    'skipped',        -- не нужно (skip_reason)
    'cancelled',      -- клиент написал раньше срока
    'failed'          -- отправка не удалась или исход неизвестен (повторов нет)
  )),
  skip_reason text CHECK (skip_reason IN (
    'opt_out', 'closed', 'handed_over', 'booked', 'taken_over', 'window_closed', 'quiet_hours',
    'disabled', 'expired'
  )),
  content text CHECK (content IS NULL OR char_length(content) BETWEEN 1 AND 1000),
  -- Ушедшее сообщение (bot_messages.id) — только у sent.
  sent_message_id text,
  -- Клиент ответил после этого напоминания (до следующего шага): «вернул замолчавшего» в отчёте.
  replied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_followups_bot_step CHECK (delivery = 'owner' OR step = 1),
  -- «Бот отправил» — только у шага бота, «отправил сам» — только у шага владельца.
  CONSTRAINT conversation_followups_delivery_status CHECK (
    (status <> 'sent' OR delivery = 'bot') AND (status <> 'owner_sent' OR delivery = 'owner')
  ),
  CONSTRAINT conversation_followups_skip CHECK ((status = 'skipped') = (skip_reason IS NOT NULL)),
  CONSTRAINT conversation_followups_sent CHECK ((status = 'sent') = (sent_message_id IS NOT NULL)),
  CONSTRAINT conversation_followups_content CHECK (
    status NOT IN ('drafted', 'sent', 'owner_sent') OR content IS NOT NULL
  ),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);
-- Один шаг цепочки — одна строка: два обхода не создадут два напоминания.
CREATE UNIQUE INDEX conversation_followups_step
  ON conversation_followups (conversation_id, anchor_message_id, step);
-- Обход раз в минуту: только ждущие срока.
CREATE INDEX conversation_followups_due ON conversation_followups (due_at) WHERE status = 'scheduled';
-- «Входящие» и отчёт: напоминания владельца, новые сверху.
CREATE INDEX conversation_followups_user ON conversation_followups (user_id, created_at DESC);

-- 3. Доступ только серверу.
ALTER TABLE conversation_followups ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE conversation_followups FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0028_email_triage — разбор почты владельца (docs/PRODUCT_V2.md, 2.4, шаг 2a). Одобрено
    // владельцем в принципе 19.12.2026 (#228); дословно из
    // docs/product-v2/0028_email_triage.proposal.sql. Только новые таблицы.
    id: '0028_email_triage',
    sql: `
-- 1. Ящики владельца.
CREATE TABLE email_accounts (
  -- 'ma' + 24 символа base32hex.
  id text PRIMARY KEY CHECK (id ~ '^ma[0-9a-v]{24}$'),
  user_id text NOT NULL,
  -- 'forward' — владелец пересылает почту на <inbound_local>@in.ketner.org (раздел 2.2);
  -- 'imap' — Ketner читает ящик по IMAP с паролем приложения (раздел 2.3).
  kind text NOT NULL CHECK (kind IN ('forward', 'imap')),
  -- Локальная часть адреса пересылки: '<slug>-<8 случайных символов>', угадать нельзя.
  inbound_local text UNIQUE CHECK (inbound_local IS NULL OR inbound_local ~ '^[a-z0-9][a-z0-9-]{9,62}$'),
  provider text CHECK (provider IN ('gmail', 'yandex', 'mailru')),
  -- Адрес ящика владельца: для imap — логин и адрес ответа; для forward — адрес, с которого
  -- пересылают (подтверждается письмом-подтверждением провайдера, раздел 2.2).
  address text CHECK (address IS NULL OR char_length(address) BETWEEN 3 AND 320),
  -- Чьими данными (знания, тон) пишется черновик: агент владельца. NULL — не выбран; агент удалён —
  -- ящик остаётся.
  solution_id text REFERENCES solutions (id) ON DELETE SET NULL,
  -- Пароль приложения: sealToken(…, 'mail-app-password'), формат как у google_connections.
  secret_enc text CHECK (
    secret_enc IS NULL OR secret_enc ~ '^v1\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$'
  ),
  -- Курсор IMAP: письма INBOX с UID больше last_uid при той же UIDVALIDITY.
  imap_uidvalidity bigint,
  imap_last_uid bigint,
  status text NOT NULL CHECK (status IN ('connected', 'auth_failed', 'disconnected')),
  last_error_code text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 64),
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_accounts_forward CHECK ((kind = 'forward') = (inbound_local IS NOT NULL)),
  CONSTRAINT email_accounts_imap CHECK (
    kind <> 'imap' OR (provider IS NOT NULL AND address IS NOT NULL)
  ),
  -- Пароль есть у подключённого IMAP-ящика и стирается при отключении.
  CONSTRAINT email_accounts_secret CHECK (
    (kind = 'imap' AND status <> 'disconnected') = (secret_enc IS NOT NULL)
  )
);
CREATE INDEX email_accounts_user ON email_accounts (user_id);
-- Один ящик у владельца подключён один раз (две вкладки, повторное нажатие): иначе каждое письмо
-- разбиралось бы и считалось обращением дважды. Отключённые строки не мешают подключить снова.
CREATE UNIQUE INDEX email_accounts_address ON email_accounts (user_id, lower(address))
  WHERE kind = 'imap' AND status <> 'disconnected';
-- Обход IMAP: только подключённые.
CREATE INDEX email_accounts_poll ON email_accounts (last_ok_at) WHERE kind = 'imap' AND status = 'connected';

-- 2. Письма. Сроки хранения — решение владельца 19.12.2026 (раздел 7, п. 5): текст письма
-- (урезанный) стирается через 30 дней (body_purged_at); разбор (категория, суть, задачи, суммы,
-- черновик) — 180 дней, затем строка письма удаляется целиком. Обход раз в сутки, индексы ниже.
-- Каждое разобранное письмо — 1 обращение тарифа (раздел 7, п. 3): считается один раз, тем же
-- UPDATE … WHERE triage_status = 'queued' RETURNING, который переводит письмо в 'done'.
CREATE TABLE email_messages (
  -- 'em' + 24 символа base32hex.
  id text PRIMARY KEY CHECK (id ~ '^em[0-9a-v]{24}$'),
  account_id text NOT NULL REFERENCES email_accounts (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  -- sha256 заголовка Message-ID (без него — sha256 отправителя, темы и даты): повторная доставка
  -- и повторный обход дают одну строку.
  message_key text NOT NULL CHECK (message_key ~ '^[0-9a-f]{64}$'),
  -- Для ответа: Message-ID исходного письма (In-Reply-To и References ответа).
  header_message_id text CHECK (header_message_id IS NULL OR char_length(header_message_id) <= 998),
  received_at timestamptz NOT NULL,
  from_address text NOT NULL CHECK (char_length(from_address) BETWEEN 3 AND 320),
  from_name text CHECK (from_name IS NULL OR char_length(from_name) <= 200),
  -- Reply-To, если он есть и отличается от отправителя: форма сайта шлёт заявку с no-reply@, а почту
  -- клиента кладёт сюда. Ответ уходит на reply_to, без него — на from_address.
  reply_to text CHECK (reply_to IS NULL OR char_length(reply_to) BETWEEN 3 AND 320),
  subject text CHECK (subject IS NULL OR char_length(subject) <= 500),
  -- Текст письма без цитат и подписи, не длиннее 8 000 символов (раздел 2.5).
  body_text text CHECK (body_text IS NULL OR char_length(body_text) <= 8000),
  body_purged_at timestamptz,
  -- Разбор.
  triage_status text NOT NULL CHECK (triage_status IN ('queued', 'done', 'skipped', 'failed')),
  category text CHECK (category IN (
    'lead', 'customer', 'invoice', 'supplier', 'newsletter', 'notification', 'spam', 'personal', 'other'
  )),
  summary text CHECK (summary IS NULL OR char_length(summary) <= 400),
  -- [{"text": "…", "due": "2026-12-20"|null}], не больше 10.
  tasks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tasks) = 'array'),
  -- [{"value": 15000, "currency": "KZT", "what": "…"}], не больше 10.
  amounts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(amounts) = 'array'),
  needs_reply boolean NOT NULL DEFAULT false,
  -- Черновик ответа в тоне владельца. Уходит только по нажатию владельца (раздел 2.6).
  draft text CHECK (draft IS NULL OR char_length(draft) BETWEEN 1 AND 6000),
  reply_status text NOT NULL DEFAULT 'none'
    CHECK (reply_status IN ('none', 'pending', 'sending', 'sent', 'edited', 'dismissed', 'failed')),
  replied_at timestamptz,
  -- Владелец открыл письмо во «Входящих» или в утренней сводке.
  seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, message_key),
  CONSTRAINT email_messages_draft CHECK ((reply_status = 'none') = (draft IS NULL)),
  CONSTRAINT email_messages_replied CHECK ((reply_status IN ('sent', 'edited')) = (replied_at IS NOT NULL)),
  CONSTRAINT email_messages_purged CHECK (body_purged_at IS NULL OR body_text IS NULL)
);
CREATE INDEX email_messages_user ON email_messages (user_id, received_at DESC);
-- Разбор по очереди (обход раз в минуту).
CREATE INDEX email_messages_queued ON email_messages (created_at) WHERE triage_status = 'queued';
-- Стирание текста через 30 дней.
CREATE INDEX email_messages_purge ON email_messages (received_at) WHERE body_text IS NOT NULL;
-- Удаление строки через 180 дней (по всем ящикам).
CREATE INDEX email_messages_expiry ON email_messages (received_at);

-- 3. Доступ только серверу.
ALTER TABLE email_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_messages ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['email_accounts', 'email_messages'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0029_scenarios — сценарии, запуски, журнал действий ИИ, приём форм (docs/CORE_V3.md, 9.1).
    // Одобрено 24.12.2026 (#276); дословно из docs/core-v3/0029_scenarios.proposal.sql. Новые
    // таблицы; CHECK журнала исполнений расширяются.
    id: '0029_scenarios',
    sql: `
-- 1. Сценарий: событие → шаги. Говорит с клиентом и хранит знания агент (solutions), сценарий на
-- него ссылается: у одного агента несколько сценариев с общими знаниями.
CREATE TABLE scenarios (
  id text PRIMARY KEY CHECK (id ~ '^sc[0-9a-v]{24}$'),
  user_id text NOT NULL,
  agent_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  status text NOT NULL CHECK (status IN ('draft', 'active', 'paused')),
  -- Почему на паузе: владелец, тариф, сломалось подключение, сбои подряд.
  paused_reason text CHECK (paused_reason IN ('owner', 'tier', 'connection', 'failures')),
  source text NOT NULL CHECK (source IN ('described', 'analysis', 'starter')),
  current_version integer NOT NULL CHECK (current_version > 0),
  active_version integer CHECK (active_version > 0),
  -- Событие включённой версии (из spec): по нему ищутся сценарии, когда что-то произошло.
  active_event text CHECK (active_event ~ '^[a-z]+\\.[a-z_]+$'),
  -- Только у сценариев по времени: ближайший запуск.
  next_fire_at timestamptz,
  -- Версия строки (оптимистичная блокировка), не версия сценария.
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scenarios_id_user_key UNIQUE (id, user_id),
  CONSTRAINT scenarios_active CHECK (status <> 'active' OR active_version IS NOT NULL),
  CONSTRAINT scenarios_event CHECK ((active_version IS NULL) = (active_event IS NULL)),
  CONSTRAINT scenarios_paused CHECK ((status = 'paused') = (paused_reason IS NOT NULL)),
  CONSTRAINT scenarios_fire CHECK (next_fire_at IS NULL OR status = 'active'),
  FOREIGN KEY (agent_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);
CREATE INDEX scenarios_owner ON scenarios (user_id, created_at DESC);
CREATE INDEX scenarios_match ON scenarios (agent_id, active_event) WHERE status = 'active';
CREATE INDEX scenarios_due ON scenarios (next_fire_at) WHERE next_fire_at IS NOT NULL;

-- 2. Версии. Правка сценария — новая версия; начатый запуск доходит по своей.
CREATE TABLE scenario_versions (
  scenario_id text NOT NULL REFERENCES scenarios (id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  spec jsonb NOT NULL,
  -- Слова владельца, по которым собрана версия; у заготовки и ручной правки — нет.
  request text CHECK (char_length(request) <= 2000),
  created_by text NOT NULL CHECK (created_by IN ('ai', 'owner', 'starter')),
  -- Прогон на примере прошёл до конца. Без него версию нельзя включить.
  trial_passed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scenario_id, number),
  CONSTRAINT scenario_versions_spec CHECK (
    jsonb_typeof(spec) = 'object' AND octet_length(spec::text) <= 32768
  ),
  CONSTRAINT scenario_versions_no_secrets CHECK (NOT platform_contains_secret(spec))
);

-- 3. Запуск: одно событие по одному сценарию. Живёт от секунд до недель (ждёт клиента, владельца
-- или срок), поэтому это не executions: там — отдельный вызов модели или внешнее действие.
CREATE TABLE scenario_runs (
  id text PRIMARY KEY CHECK (id ~ '^sr[0-9a-v]{24}$'),
  user_id text NOT NULL,
  scenario_id text NOT NULL,
  scenario_version integer NOT NULL,
  mode text NOT NULL CHECK (mode IN ('live', 'trial')),
  -- Ключ события без данных клиента: 'conversation:<id>', 'form:<hook>:<sha256>', 'letter:<id>',
  -- 'time:<дата>'. Повтор события вторым запуском не становится.
  event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 200),
  -- Разговор удалён владельцем — удаляется и запуск: в data имя, контакт и ответы клиента.
  conversation_id text REFERENCES bot_conversations (id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN (
    'queued', 'running', 'waiting_customer', 'waiting_owner', 'waiting_time',
    'done', 'failed', 'cancelled'
  )),
  step_key text CHECK (step_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  -- Поля события и то, что извлекли шаги.
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  wake_at timestamptz,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  error_code text CHECK (error_code ~ '^[a-z0-9_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT scenario_runs_event UNIQUE (scenario_id, mode, event_key),
  CONSTRAINT scenario_runs_data CHECK (
    jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 32768
  ),
  CONSTRAINT scenario_runs_lease CHECK ((status = 'running') = (lease_until IS NOT NULL)),
  CONSTRAINT scenario_runs_wake CHECK (status <> 'waiting_time' OR wake_at IS NOT NULL),
  CONSTRAINT scenario_runs_finished CHECK (
    (status IN ('done', 'failed', 'cancelled')) = (finished_at IS NOT NULL)
  ),
  FOREIGN KEY (scenario_id, user_id) REFERENCES scenarios (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (scenario_id, scenario_version) REFERENCES scenario_versions (scenario_id, number)
);
CREATE INDEX scenario_runs_queue ON scenario_runs (created_at) WHERE status = 'queued';
CREATE INDEX scenario_runs_leases ON scenario_runs (lease_until) WHERE status = 'running';
CREATE INDEX scenario_runs_wake_due ON scenario_runs (wake_at) WHERE wake_at IS NOT NULL;
CREATE INDEX scenario_runs_conversation ON scenario_runs (conversation_id)
  WHERE conversation_id IS NOT NULL;
CREATE INDEX scenario_runs_owner ON scenario_runs (user_id, created_at DESC);
CREATE INDEX scenario_runs_retention ON scenario_runs (finished_at) WHERE finished_at IS NOT NULL;

-- 4. Журнал действий для владельца: одна строка — одно действие ИИ, в том числе ждущее решения.
-- Техническая сторона (повторы, неясный исход) остаётся в execution_effects.
CREATE TABLE ai_actions (
  id text PRIMARY KEY CHECK (id ~ '^ac[0-9a-v]{24}$'),
  user_id text NOT NULL,
  -- Агент, сценарий, запуск или разговор удалены — строка остаётся без деталей (их стирает код в
  -- той же транзакции): по ней считается объём тарифа.
  agent_id text REFERENCES solutions (id) ON DELETE SET NULL,
  scenario_id text REFERENCES scenarios (id) ON DELETE SET NULL,
  run_id text REFERENCES scenario_runs (id) ON DELETE SET NULL,
  conversation_id text REFERENCES bot_conversations (id) ON DELETE SET NULL,
  origin text NOT NULL CHECK (origin IN ('scenario', 'command', 'agent')),
  -- Шаг запуска; у шага, который повторяется (вопросы клиенту), — с номером: 'ask:3'.
  step_key text CHECK (step_key ~ '^[a-z][a-z0-9_]{0,39}(:[0-9]{1,3})?$'),
  -- Несколько действий по одной команде («напиши всем, кто не пришёл»): решение — на все сразу.
  batch_id text CHECK (batch_id ~ '^ab[0-9a-v]{24}$'),
  -- Действие из словаря platform/risk.ts.
  action text NOT NULL CHECK (action ~ '^[a-z]+(\\.[a-z_]+)+$'),
  trial boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN (
    'waiting_owner', 'running', 'done', 'failed', 'unknown', 'declined', 'expired', 'undone'
  )),
  -- Данные фразы журнала (кто, что, куда). Фразу собирает код, а не модель.
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  target_url text CHECK (target_url ~ '^https://' AND char_length(target_url) <= 500),
  -- Id созданной записи у сервиса — для отмены.
  target_ref text CHECK (char_length(target_ref) <= 200),
  execution_id text,
  decision_until timestamptz,
  decided_at timestamptz,
  undo text NOT NULL DEFAULT 'none' CHECK (undo IN ('none', 'full', 'partial')),
  undo_until timestamptz,
  undone_at timestamptz,
  error_code text CHECK (error_code ~ '^[a-z0-9_]{1,40}$'),
  -- Засчитано в объём тарифа.
  counted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_actions_details CHECK (
    jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 8192
  ),
  CONSTRAINT ai_actions_waiting CHECK ((status = 'waiting_owner') <= (decision_until IS NOT NULL)),
  CONSTRAINT ai_actions_undo CHECK ((undo = 'none') = (undo_until IS NULL)),
  CONSTRAINT ai_actions_undone CHECK ((status = 'undone') = (undone_at IS NOT NULL)),
  CONSTRAINT ai_actions_counted CHECK (NOT (counted AND trial))
);
-- Один шаг запуска — одно действие: повтор обработки второго не создаст.
CREATE UNIQUE INDEX ai_actions_step ON ai_actions (run_id, step_key)
  WHERE run_id IS NOT NULL AND step_key IS NOT NULL;
CREATE INDEX ai_actions_owner ON ai_actions (user_id, created_at DESC);
CREATE INDEX ai_actions_waiting_due ON ai_actions (decision_until) WHERE status = 'waiting_owner';
CREATE INDEX ai_actions_batch ON ai_actions (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX ai_actions_scenario ON ai_actions (scenario_id, created_at DESC)
  WHERE scenario_id IS NOT NULL;
CREATE INDEX ai_actions_agent ON ai_actions (agent_id) WHERE agent_id IS NOT NULL;
CREATE INDEX ai_actions_conversation ON ai_actions (conversation_id)
  WHERE conversation_id IS NOT NULL;
CREATE INDEX ai_actions_month ON ai_actions (user_id, created_at) WHERE counted;

-- 5. Адрес для заявок с форм сайта (Tilda, любой вебхук). В адресе — секрет; в базе — его sha256.
CREATE TABLE inbound_hooks (
  id text PRIMARY KEY CHECK (id ~ '^wh[0-9a-v]{24}$'),
  user_id text NOT NULL,
  agent_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('tilda', 'other')),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('waiting', 'connected', 'disabled')),
  -- Какое поле формы — имя, телефон, почта, вопрос: подобрано по первой заявке, владелец правит.
  field_map jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inbound_hooks_field_map CHECK (
    jsonb_typeof(field_map) = 'object' AND octet_length(field_map::text) <= 4096
  ),
  CONSTRAINT inbound_hooks_connected CHECK (status <> 'connected' OR last_ok_at IS NOT NULL),
  FOREIGN KEY (agent_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);
CREATE INDEX inbound_hooks_owner ON inbound_hooks (user_id);

-- 6. Технический журнал: исполнение шага сценария. 'scenario_event' нет в COUNTED_TRIGGERS.
ALTER TABLE executions DROP CONSTRAINT executions_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_kind_check
  CHECK (kind IN ('agent', 'delivery', 'booking', 'scenario'));
ALTER TABLE executions DROP CONSTRAINT executions_trigger_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_trigger_kind_check
  CHECK (trigger_kind IN ('chat_message', 'public_page', 'webhook', 'schedule', 'manual', 'channel_event',
                          'lead_created', 'booking_event', 'scenario_event'));
ALTER TABLE executions ADD CONSTRAINT executions_scenario_shape CHECK (
  (kind = 'scenario') = (trigger_kind = 'scenario_event')
  AND (kind <> 'scenario' OR (agent_deployment_id IS NULL AND runtime IS NULL AND trigger_ref LIKE 'action:%'))
);

-- 7. Кто разрешил действие: владелец — это действие или эту версию сценария при включении.
ALTER TABLE execution_effects DROP CONSTRAINT execution_effects_authorized_by_check;
ALTER TABLE execution_effects ADD CONSTRAINT execution_effects_authorized_by_check CHECK (
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$|^template_approval:[A-Za-z0-9_-]{16,64}$|^owner_approval:(bk|ac)[0-9a-v]{24}$|^standing_permission:booking\\.(change|reminder)$|^scenario_enablement:sc[0-9a-v]{24}@[0-9]{1,6}$'
);

-- 8. Доступ только серверу.
ALTER TABLE scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE scenario_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE scenario_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbound_hooks ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['scenarios', 'scenario_versions', 'scenario_runs', 'ai_actions', 'inbound_hooks'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0030_business_facts — факты и правила агента, отметка о визите (docs/CORE_V3.md, 9.1).
    // Дословно из docs/core-v3/0030_business_facts.proposal.sql. Только добавление.
    id: '0030_business_facts',
    sql: `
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
`,
  },
  {
    // 0031_bitrix24 — подключение Bitrix24 владельца (docs/BITRIX24.md, 3). Дословно из
    // docs/bitrix24/0031_bitrix24.proposal.sql. Только добавление. String.raw: в регулярных
    // выражениях SQL есть обратные косые черты.
    id: '0031_bitrix24',
    sql: String.raw`
-- 1. Подключения Bitrix24.
CREATE TABLE bitrix24_connections (
  id text PRIMARY KEY CHECK (id ~ '^bx[0-9a-v]{24}$'),
  user_id text NOT NULL,
  -- Адрес облачного Bitrix24: '<имя>.bitrix24.ru'. Точный список зон проверяет код.
  portal_host text NOT NULL CHECK (portal_host ~ '^[a-z0-9][a-z0-9-]{0,62}\.bitrix24\.[a-z]{2,6}$'),
  -- Номер сотрудника и секрет вебхука: sealToken(…, 'bitrix24-webhook'), формат как у google_connections.
  webhook_enc text CHECK (
    webhook_enc IS NULL OR webhook_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  status text NOT NULL CHECK (status IN ('connected', 'reconnect_required', 'disconnected')),
  -- Только код сбоя, без текста ответа Bitrix24.
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Секрет есть у действующего подключения и стирается при отключении.
  CONSTRAINT bitrix24_connections_secret CHECK ((status = 'disconnected') = (webhook_enc IS NULL))
);
-- Один действующий Bitrix24 у владельца; отключённые строки не мешают подключить снова.
CREATE UNIQUE INDEX bitrix24_connections_active ON bitrix24_connections (user_id)
  WHERE status <> 'disconnected';
CREATE INDEX bitrix24_connections_owner ON bitrix24_connections (user_id);

-- 2. Доступ только серверу.
ALTER TABLE bitrix24_connections ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE bitrix24_connections FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0032_online_booking — запись в систему бизнеса, Altegio и YCLIENTS (docs/ONLINE_BOOKING.md, 4).
    // Дословно из docs/online-booking/0032_online_booking.proposal.sql. Только добавление.
    // String.raw: в регулярных выражениях SQL есть обратные косые черты.
    id: '0032_online_booking',
    sql: String.raw`
-- 1. Подключение агента к системе записи.
CREATE TABLE booking_connections (
  id text PRIMARY KEY CHECK (id ~ '^bc[0-9a-v]{24}$'),
  user_id text NOT NULL,
  solution_id text NOT NULL,
  system text NOT NULL CHECK (system IN ('altegio', 'yclients')),
  -- Номера филиала и формы записи в этой системе. Адрес сервера в базе не хранится: он в коде.
  location_id bigint NOT NULL CHECK (location_id > 0),
  form_id bigint CHECK (form_id > 0),
  -- Ключ формы Altegio: sealToken(…, 'booking-key'), формат как у google_connections. У YCLIENTS
  -- ключ один на Ketner, он в окружении сервера.
  key_enc text CHECK (
    key_enc IS NULL OR key_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  status text NOT NULL CHECK (status IN ('connected', 'reconnect_required', 'disconnected')),
  -- Только код сбоя, без текста ответа.
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Ключ Altegio есть у действующего подключения и стирается при отключении.
  CONSTRAINT booking_connections_key CHECK (
    (key_enc IS NOT NULL) = (system = 'altegio' AND status <> 'disconnected')
  ),
  CONSTRAINT booking_connections_id_solution_key UNIQUE (id, solution_id),
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);
-- Одно действующее подключение у агента; отключённые строки не мешают подключить снова.
CREATE UNIQUE INDEX booking_connections_active ON booking_connections (solution_id)
  WHERE status <> 'disconnected';
CREATE INDEX booking_connections_solution ON booking_connections (solution_id);
CREATE INDEX booking_connections_owner ON booking_connections (user_id);

-- 2. Запись Ketner в системе бизнеса.
CREATE TABLE booking_external (
  booking_id text PRIMARY KEY REFERENCES agent_bookings (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  solution_id text NOT NULL,
  connection_id text NOT NULL,
  -- 'creating' — строка пишется до запроса: после обрыва видно, что запись могла создаться;
  -- 'unknown' — ответа нет, запрос не повторяем, решает человек; 'moved' — запись перенесли, её номер
  -- теперь у новой строки agent_bookings.
  state text NOT NULL CHECK (state IN ('creating', 'created', 'unknown', 'cancelled', 'moved')),
  record_id bigint CHECK (record_id > 0),
  -- Код записи: по нему её можно перенести или отменить. sealToken(…, 'booking-record').
  record_code_enc text CHECK (
    record_code_enc IS NULL OR record_code_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  -- Сотрудник, к которому записан клиент.
  staff_id bigint CHECK (staff_id > 0),
  staff_name text CHECK (char_length(staff_name) BETWEEN 1 AND 200),
  -- Начатые перенос или отмена: ставится до запроса, снимается после ответа. После обрыва код читает
  -- запись в системе и узнаёт, чем кончилось.
  pending_op text CHECK (pending_op IN ('move', 'cancel')),
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Номер появляется вместе с записью; код — секрет, он есть, только пока запись действует.
  CONSTRAINT booking_external_record CHECK (
    (record_id IS NULL) = (state IN ('creating', 'unknown'))
  ),
  CONSTRAINT booking_external_code CHECK ((record_code_enc IS NOT NULL) = (state = 'created')),
  CONSTRAINT booking_external_pending CHECK (pending_op IS NULL OR state = 'created'),
  -- Подключение того же агента.
  FOREIGN KEY (connection_id, solution_id)
    REFERENCES booking_connections (id, solution_id) ON DELETE CASCADE,
  FOREIGN KEY (solution_id, user_id) REFERENCES solutions (id, user_id) ON DELETE CASCADE
);
-- Одна запись в системе — одна действующая строка у нас.
CREATE UNIQUE INDEX booking_external_live ON booking_external (connection_id, record_id)
  WHERE state = 'created';
CREATE INDEX booking_external_connection ON booking_external (connection_id);
CREATE INDEX booking_external_solution ON booking_external (solution_id);
CREATE INDEX booking_external_owner ON booking_external (user_id);
-- Обход: оборванные запросы.
CREATE INDEX booking_external_unfinished ON booking_external (updated_at)
  WHERE state = 'creating' OR pending_op IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE booking_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_external ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE booking_connections, booking_external FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0033_deals — своя воронка продаж и настройки бизнеса (docs/SKILLS_V4.md, раздел 7). Дословно из
    // docs/skills-v4/0033_deals.proposal.sql. Только добавление; CHECK происхождения в журнале шире.
    id: '0033_deals',
    sql: `
-- 1. Настройки бизнеса: валюта, пределы скидки, ссылки на отзывы, срок возврата, час утреннего списка,
-- реквизиты для документов. Проверяет код (zod); одна строка на аккаунт.
CREATE TABLE business_profiles (
  user_id text PRIMARY KEY,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- За какой день утренний список уже собран: второй раз за день он не уходит.
  last_digest_on date,
  -- До какого времени заявки, разговоры и записи уже разложены по сделкам; NULL — ещё ни разу.
  synced_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_profiles_settings CHECK (
    jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 16384
  )
);

-- 2. Сделка: один интерес одного клиента. Агент или разговор удалены — сделка остаётся (это учёт
-- бизнеса), как записи клиентов.
CREATE TABLE deals (
  id text PRIMARY KEY CHECK (id ~ '^dl[0-9a-v]{24}$'),
  user_id text NOT NULL,
  agent_id text REFERENCES solutions (id) ON DELETE SET NULL,
  conversation_id text REFERENCES bot_conversations (id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN (
    'web', 'telegram', 'telegram_personal', 'whatsapp', 'form', 'mail', 'manual'
  )),
  -- Событие без разговора ('form:<запуск>', 'letter:<id>'): повтор второй сделки не создаёт.
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  customer_name text CHECK (char_length(customer_name) BETWEEN 1 AND 200),
  customer_contact text CHECK (char_length(customer_contact) BETWEEN 1 AND 200),
  -- Телефон или почта в одном виде: по нему видно, что клиент уже покупал.
  contact_key text CHECK (char_length(contact_key) BETWEEN 3 AND 200),
  stage text NOT NULL CHECK (stage IN ('new', 'talking', 'offered', 'agreed', 'won', 'lost')),
  stage_by text NOT NULL CHECK (stage_by IN ('code', 'ai', 'owner')),
  stage_at timestamptz NOT NULL DEFAULT now(),
  -- Когда сделка впервые дошла до этапа: {"offered": "2027-01-10T…"}. По ним считается конверсия.
  reached jsonb NOT NULL DEFAULT '{}'::jsonb,
  amount numeric(14, 2),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  -- Что исправил владелец: эти поля ИИ больше не меняет.
  owner_fields text[] NOT NULL DEFAULT '{}'
    CHECK (owner_fields <@ ARRAY['title', 'customer', 'amount', 'next_step']),
  next_step text CHECK (char_length(next_step) BETWEEN 1 AND 200),
  next_step_on date,
  lost_reason text CHECK (lost_reason IN (
    'price', 'timing', 'competitor', 'no_reply', 'not_available', 'opt_out', 'other',
    -- Владелец сказал «это не сделка»: на доске и в итогах её нет, второй раз она не появится.
    'not_a_deal'
  )),
  -- До какого сообщения разговор прочитан моделью.
  read_until timestamptz,
  -- «Не писать до …»: сделка не попадает в утренний список.
  snoozed_until timestamptz,
  -- Та же сделка в CRM владельца.
  crm text CHECK (crm IN ('amocrm', 'bitrix24')),
  crm_ref text CHECK (char_length(crm_ref) BETWEEN 1 AND 200),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CONSTRAINT deals_id_user_key UNIQUE (id, user_id),
  CONSTRAINT deals_amount CHECK (
    (amount IS NULL) = (currency IS NULL) AND amount >= 0
  ),
  CONSTRAINT deals_reached CHECK (
    jsonb_typeof(reached) = 'object' AND octet_length(reached::text) <= 1024
  ),
  CONSTRAINT deals_closed CHECK ((stage IN ('won', 'lost')) = (closed_at IS NOT NULL)),
  CONSTRAINT deals_lost CHECK (lost_reason IS NULL OR stage = 'lost'),
  CONSTRAINT deals_crm CHECK ((crm IS NULL) = (crm_ref IS NULL))
);
-- В одном разговоре — одна открытая сделка; следующая покупка — новая сделка.
CREATE UNIQUE INDEX deals_open_conversation ON deals (conversation_id)
  WHERE conversation_id IS NOT NULL AND closed_at IS NULL;
CREATE UNIQUE INDEX deals_source ON deals (user_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX deals_board ON deals (user_id, stage, updated_at DESC);
CREATE INDEX deals_period ON deals (user_id, created_at DESC);
CREATE INDEX deals_contact ON deals (user_id, contact_key) WHERE contact_key IS NOT NULL;
CREATE INDEX deals_conversation ON deals (conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX deals_agent ON deals (agent_id) WHERE agent_id IS NOT NULL;

-- 3. Журнал действий: к какой сделке относится строка; новое происхождение — «умение».
ALTER TABLE ai_actions ADD COLUMN deal_id text REFERENCES deals (id) ON DELETE SET NULL;
CREATE INDEX ai_actions_deal ON ai_actions (deal_id, created_at DESC) WHERE deal_id IS NOT NULL;
ALTER TABLE ai_actions DROP CONSTRAINT ai_actions_origin_check;
ALTER TABLE ai_actions ADD CONSTRAINT ai_actions_origin_check
  CHECK (origin IN ('scenario', 'command', 'agent', 'skill'));

-- 4. Доступ только серверу.
ALTER TABLE business_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE deals ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['business_profiles', 'deals'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0034_ledger — доходы и расходы, входящие документы (docs/SKILLS_V4.md, разделы 3 и 4). Дословно
    // из docs/skills-v4/0034_ledger.proposal.sql. Только новые таблицы.
    id: '0034_ledger',
    sql: `
-- 1. Входящий документ: поля, которые прочитал ИИ. Самого файла здесь нет — он остаётся в чате Telegram.
CREATE TABLE incoming_documents (
  id text PRIMARY KEY CHECK (id ~ '^bd[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receipt', 'invoice', 'waybill', 'act', 'contract', 'other')),
  status text NOT NULL CHECK (status IN ('review', 'saved', 'dismissed')),
  source text NOT NULL CHECK (source IN ('telegram', 'web')),
  -- sha256 файла: тот же файл второй раз модель не читает и второй записи не создаёт.
  file_hash text NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  telegram_file_id text CHECK (char_length(telegram_file_id) <= 250),
  counterparty text CHECK (char_length(counterparty) BETWEEN 1 AND 200),
  doc_number text CHECK (char_length(doc_number) BETWEEN 1 AND 60),
  doc_date date,
  due_on date,
  amount numeric(14, 2),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  -- Позиции и поля, в которых ИИ не уверен.
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incoming_documents_file UNIQUE (user_id, file_hash),
  CONSTRAINT incoming_documents_amount CHECK ((amount IS NULL) = (currency IS NULL) AND amount >= 0),
  CONSTRAINT incoming_documents_details CHECK (
    jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 16384
  )
);
CREATE INDEX incoming_documents_owner ON incoming_documents (user_id, created_at DESC);
CREATE INDEX incoming_documents_due ON incoming_documents (user_id, due_on) WHERE due_on IS NOT NULL;
CREATE INDEX incoming_documents_deal ON incoming_documents (deal_id) WHERE deal_id IS NOT NULL;

-- 2. Деньги: одна строка — один приход или расход. Ошибочная строка отменяется, а не удаляется.
CREATE TABLE ledger_entries (
  id text PRIMARY KEY CHECK (id ~ '^le[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('income', 'expense')),
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  category text NOT NULL CHECK (category ~ '^[a-z][a-z_]{1,29}$'),
  note text CHECK (char_length(note) BETWEEN 1 AND 300),
  occurred_on date NOT NULL,
  source text NOT NULL CHECK (source IN ('text', 'voice', 'document', 'manual')),
  -- 'tg:<чат>:<сообщение>:<номер>', 'document:<id>': повтор второй записи не создаёт.
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  -- Приход по сделке — это её оплата: долг считается по этим строкам.
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  document_id text REFERENCES incoming_documents (id) ON DELETE SET NULL,
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_entries_source ON ledger_entries (user_id, source_key)
  WHERE source_key IS NOT NULL;
CREATE INDEX ledger_entries_period ON ledger_entries (user_id, occurred_on DESC);
CREATE INDEX ledger_entries_deal ON ledger_entries (deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX ledger_entries_document ON ledger_entries (document_id) WHERE document_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE incoming_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['incoming_documents', 'ledger_entries'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0035_outgoing_documents — шаблоны владельца, КП, счета, акты, договоры (docs/SKILLS_V4.md, раздел 4).
    // Дословно из docs/skills-v4/0035_outgoing_documents.proposal.sql. Только новые таблицы.
    id: '0035_outgoing_documents',
    sql: `
-- 1. Шаблон — текст документа владельца с местами для полей: {{customer.name}}, {{lines}}, {{total}}.
CREATE TABLE document_templates (
  id text PRIMARY KEY CHECK (id ~ '^dt[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('offer', 'invoice', 'act', 'contract')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 60000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_templates_owner ON document_templates (user_id, kind);

-- 2. Документ. Текст собран один раз и хранится целиком: правка шаблона готовый документ не меняет.
CREATE TABLE outgoing_documents (
  id text PRIMARY KEY CHECK (id ~ '^od[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('offer', 'invoice', 'act', 'contract')),
  number text NOT NULL CHECK (char_length(number) BETWEEN 1 AND 40),
  template_id text REFERENCES document_templates (id) ON DELETE SET NULL,
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  -- Сообщение владельца, из которого собран документ: повтор второго черновика не создаёт.
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  -- Кому: сделки может не быть.
  customer text CHECK (char_length(customer) BETWEEN 1 AND 200),
  -- draft — владелец ещё не проверил: ссылки нет.
  status text NOT NULL CHECK (status IN ('draft', 'approved', 'cancelled')),
  -- Позиции: название, количество, цена, скидка. Суммы считает код. Место таблицы в тексте — {{lines}}.
  lines jsonb NOT NULL DEFAULT '[]'::jsonb,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 80000),
  -- Слова владельца, из которых собран черновик, и на какое сообщение бота он отвечает.
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  amount numeric(14, 2) CHECK (amount >= 0),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  due_on date,
  -- sha256 секрета из ссылки для клиента.
  link_hash text UNIQUE CHECK (link_hash ~ '^[0-9a-f]{64}$'),
  link_until timestamptz,
  -- Когда ссылку открыли впервые.
  viewed_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outgoing_documents_number UNIQUE (user_id, kind, number),
  CONSTRAINT outgoing_documents_amount CHECK ((amount IS NULL) = (currency IS NULL)),
  CONSTRAINT outgoing_documents_lines CHECK (
    jsonb_typeof(lines) = 'array' AND octet_length(lines::text) <= 32768
  ),
  CONSTRAINT outgoing_documents_details CHECK (
    jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 16384
  ),
  CONSTRAINT outgoing_documents_link CHECK (
    (link_hash IS NULL) = (link_until IS NULL) AND (link_hash IS NULL OR status = 'approved')
  ),
  CONSTRAINT outgoing_documents_approved CHECK (status <> 'approved' OR approved_at IS NOT NULL)
);
CREATE INDEX outgoing_documents_owner ON outgoing_documents (user_id, created_at DESC);
CREATE UNIQUE INDEX outgoing_documents_source ON outgoing_documents (user_id, source_key)
  WHERE source_key IS NOT NULL;
CREATE INDEX outgoing_documents_deal ON outgoing_documents (deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX outgoing_documents_template ON outgoing_documents (template_id) WHERE template_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE document_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE outgoing_documents ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['document_templates', 'outgoing_documents'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0036_business_files — документы бизнеса, по которым отвечает ИИ (docs/SKILLS_V4.md, раздел 4.4).
    // Дословно из docs/skills-v4/0036_business_files.proposal.sql. Только новая таблица.
    id: '0036_business_files',
    sql: `
-- 1. Документ владельца: прайс, регламент, договор. Текст по частям; самого файла здесь нет.
CREATE TABLE business_files (
  id text PRIMARY KEY CHECK (id ~ '^fl[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  format text NOT NULL CHECK (format IN ('pdf', 'docx', 'pptx', 'xlsx', 'txt')),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  char_count integer NOT NULL CHECK (char_count BETWEEN 1 AND 200000),
  -- [{id, label, text, chars}]: страницы, листы, разделы.
  sections jsonb NOT NULL,
  -- sha256 текста: тот же документ второй раз не добавляется.
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  -- true — агенты отвечают по документу клиентам; false — только владельцу в боте.
  for_customers boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_files_content UNIQUE (user_id, content_hash),
  CONSTRAINT business_files_sections CHECK (
    jsonb_typeof(sections) = 'array' AND octet_length(sections::text) <= 2097152
  )
);
CREATE INDEX business_files_owner ON business_files (user_id, created_at DESC);

-- 2. Доступ только серверу.
ALTER TABLE business_files ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE business_files FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // 0037_stock — остатки простыми словами (docs/SKILLS_V4.md, раздел 3.4). Дословно из
    // docs/skills-v4/0037_stock.proposal.sql. Только новые таблицы.
    id: '0037_stock',
    sql: `
-- 1. Товар или материал.
CREATE TABLE stock_items (
  id text PRIMARY KEY CHECK (id ~ '^si[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  unit text NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'pack')),
  -- Предупредить, когда осталось столько или меньше.
  low_at numeric(14, 3) CHECK (low_at >= 0),
  -- О нехватке уже сказано; сбрасывается, когда товара стало больше.
  low_notified_at timestamptz,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_items_id_user_key UNIQUE (id, user_id)
);
CREATE UNIQUE INDEX stock_items_name ON stock_items (user_id, lower(name)) WHERE archived_at IS NULL;

-- 2. Движение. Остаток — сумма движений: отдельного числа, которое может разойтись, нет.
CREATE TABLE stock_moves (
  id text PRIMARY KEY CHECK (id ~ '^sm[0-9a-v]{24}$'),
  user_id text NOT NULL,
  item_id text NOT NULL,
  quantity numeric(14, 3) NOT NULL CHECK (quantity <> 0),
  reason text NOT NULL CHECK (reason IN ('in', 'sold', 'used', 'lost', 'recount')),
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (item_id, user_id) REFERENCES stock_items (id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX stock_moves_source ON stock_moves (user_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX stock_moves_item ON stock_moves (user_id, item_id, created_at DESC);

-- 3. Доступ только серверу.
ALTER TABLE stock_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_moves ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['stock_items', 'stock_moves'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // docs/skills-v4/0038_staff_tasks.proposal.sql. Только новые таблицы.
    id: '0038_staff_tasks',
    sql: `
-- 1. Сотрудник. Подключается сам: открывает ссылку владельца в боте Ketner и нажимает «Начать».
CREATE TABLE staff_members (
  id text PRIMARY KEY CHECK (id ~ '^sf[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- Убрали сотрудника — чат стирается: бот перестаёт ему отвечать.
  telegram_chat_id text CHECK (telegram_chat_id ~ '^[0-9]{1,20}$'),
  -- sha256 секрета из ссылки; после подключения пусто.
  invite_hash text UNIQUE CHECK (invite_hash ~ '^[0-9a-f]{64}$'),
  invite_until timestamptz,
  joined_at timestamptz,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT staff_members_id_user_key UNIQUE (id, user_id),
  CONSTRAINT staff_members_invite CHECK ((invite_hash IS NULL) = (invite_until IS NULL)),
  CONSTRAINT staff_members_joined CHECK ((telegram_chat_id IS NULL) = (joined_at IS NULL)),
  CONSTRAINT staff_members_removed CHECK (
    removed_at IS NULL OR (telegram_chat_id IS NULL AND invite_hash IS NULL)
  )
);
CREATE UNIQUE INDEX staff_members_chat ON staff_members (user_id, telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;
CREATE INDEX staff_members_by_chat ON staff_members (telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

-- 2. Поручение.
CREATE TABLE staff_tasks (
  id text PRIMARY KEY CHECK (id ~ '^st[0-9a-v]{24}$'),
  user_id text NOT NULL,
  staff_id text NOT NULL,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  due_at timestamptz,
  -- Следующее сообщение: за час до срока — сотруднику, в срок — владельцу. Больше не о чем — пусто.
  remind_at timestamptz,
  status text NOT NULL CHECK (status IN ('open', 'done', 'cancelled')),
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  -- Сотрудник нажал «Не успеваю»: владельцу об этом говорим один раз.
  trouble_at timestamptz,
  -- Дошло ли до сотрудника.
  delivered_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT staff_tasks_finished CHECK ((status = 'open') = (finished_at IS NULL)),
  CONSTRAINT staff_tasks_remind CHECK (remind_at IS NULL OR status = 'open'),
  FOREIGN KEY (staff_id, user_id) REFERENCES staff_members (id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX staff_tasks_source ON staff_tasks (user_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX staff_tasks_owner ON staff_tasks (user_id, created_at DESC);
CREATE INDEX staff_tasks_staff ON staff_tasks (staff_id, created_at DESC);
CREATE INDEX staff_tasks_remind_due ON staff_tasks (remind_at) WHERE remind_at IS NOT NULL;
CREATE INDEX staff_tasks_deal ON staff_tasks (deal_id) WHERE deal_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE staff_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_tasks ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['staff_members', 'staff_tasks'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;
`,
  },
  {
    // Своя база клиентов (docs/SKILLS_V4.md, 2.7). Предложение — docs/skills-v4/0039_customers.proposal.sql.
    id: '0039_customers',
    sql: `
-- 1. Клиент бизнеса. Появляется сам из сделки с контактом, руками владельца или из файла.
CREATE TABLE customers (
  id text PRIMARY KEY CHECK (id ~ '^cu[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text CHECK (char_length(name) BETWEEN 1 AND 200),
  -- Как записал владелец или клиент: «+7 700 123-45-67», «@marat».
  phone text CHECK (char_length(phone) BETWEEN 1 AND 200),
  email text CHECK (char_length(email) BETWEEN 3 AND 200),
  -- Те же контакты в одном виде (номер цифрами или «@marat»): по ним сделка находит своего клиента.
  phone_key text CHECK (phone_key ~ '^([1-9][0-9]{7,14}|@[a-z0-9_.]{4,32})$'),
  mail_key text CHECK (char_length(mail_key) BETWEEN 3 AND 200),
  note text CHECK (char_length(note) BETWEEN 1 AND 2000),
  tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
  source text NOT NULL CHECK (source IN ('deal', 'manual', 'import')),
  -- Владелец правил карточку: она больше не исчезнет вместе со старыми сделками.
  edited_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_id_user_key UNIQUE (id, user_id),
  CONSTRAINT customers_someone CHECK (name IS NOT NULL OR phone IS NOT NULL OR email IS NOT NULL)
);
CREATE UNIQUE INDEX customers_phone ON customers (user_id, phone_key) WHERE phone_key IS NOT NULL;
CREATE UNIQUE INDEX customers_mail ON customers (user_id, mail_key) WHERE mail_key IS NOT NULL;
CREATE INDEX customers_owner ON customers (user_id, created_at DESC);

-- 2. Чья сделка. Клиента удалили — сделка остаётся.
ALTER TABLE deals ADD COLUMN customer_id text REFERENCES customers (id) ON DELETE SET NULL;
CREATE INDEX deals_customer ON deals (customer_id) WHERE customer_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE customers FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
`,
  },
];

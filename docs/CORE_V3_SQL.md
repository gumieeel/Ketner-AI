# SQL-предложения для Ketner v3 (0029, 0030)

Черновик к [CORE_V3.md](CORE_V3.md), раздел 9.1. **Ничего из этого не применено.** В `migration-list.ts`
текст попадёт отдельными PR «migration NNNN» — после одобрения владельца и резервной копии, с тестом
на Postgres. Номера предварительные.

Проверено 24.12.2026 на локальном Postgres после миграций 0000–0028: применение, основные ограничения,
каскады при удалении агента, откат и повторное применение. Теста в репозитории пока нет: он придёт
вместе с миграцией.

## 0029: сценарии, запуски, журнал, приём форм

```sql
-- =================================================================================================
-- 0029_scenarios — сценарии, их запуски, журнал действий ИИ и приём заявок с форм сайта
-- (docs/CORE_V3.md, разделы 2, 6 и 9). ПРЕДЛОЖЕНИЕ: в migration-list.ts попадёт отдельным PR
-- «migration 0029» после одобрения владельца и резервной копии. Только добавление; два CHECK
-- журнала исполнений расширяются (прежние значения остаются разрешены).
-- =================================================================================================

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
  active_event text CHECK (active_event ~ '^[a-z]+\.[a-z_]+$'),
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
  action text NOT NULL CHECK (action ~ '^[a-z]+(\.[a-z_]+)+$'),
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
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$|^template_approval:[A-Za-z0-9_-]{16,64}$|^owner_approval:(bk|ac)[0-9a-v]{24}$|^standing_permission:booking\.(change|reminder)$|^scenario_enablement:sc[0-9a-v]{24}@[0-9]{1,6}$'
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
```

## Откат 0029

```sql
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
```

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

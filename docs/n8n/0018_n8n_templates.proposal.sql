-- =================================================================================================
-- 0018_n8n_templates — шаблоны на n8n, вариант A: подключения аккаунтов и шаблоны у агентов
-- (docs/N8N_TEMPLATES.md, разделы 3, 4 и 8)
-- =================================================================================================
--
-- ПРЕДЛОЖЕНИЕ НА ОДОБРЕНИЕ ВЛАДЕЛЬЦУ. Не применять к базе проекта и не вносить в
-- apps/mock-api/src/db/migration-list.ts без одобрения. Перед применением — свежая резервная копия.
-- Откат — docs/n8n/0018_n8n_templates.rollback.sql.
--
-- Проверено на локальной тестовой схеме после 0000–0017: db/n8n-templates-proposal.test.ts
-- применяет этот файл и откат и проверяет, что принимается и что отвергается.
--
-- Что НЕ меняется: журнал исполнений. Запуск шаблона по заявке — доставка, как запись в Таблицу:
--   kind = 'delivery', trigger_kind = 'lead_created' (не считается обращением), trigger_ref =
--   'lead:<leadId>', idempotency_key = 'n8n:<deploymentId>:<leadId>' (уникален: executions_idempotency).
--   Эффект — шаг 'n8n_run' (ручной повтор — 'n8n_run_r<n>'), action — действие из platform/risk.ts
--   (record.create_external, team.notify, calendar.create_event), authorized_by = 'risk_low'.
--   Всё это 0015–0016 уже разрешают. Шаблону 5 (message.send) нужно будет новое значение
--   authorized_by — отдельной миграцией вместе с ним.
-- Секреты: токены провайдеров — только в зашифрованном виде (AES-256-GCM, platform/token-crypto.ts,
--   метка 'n8n-connection'), секрет вебхука развёртывания — так же (Ketner шлёт его в n8n при каждом
--   запуске, поэтому нужен сам секрет, а не хеш). Ключ шифрования n8n и ключ API n8n в базе Ketner не
--   хранятся.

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

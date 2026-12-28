-- =================================================================================================
-- 0038_staff_tasks — сотрудники и поручения (docs/SKILLS_V4.md, раздел 5). ПРЕДЛОЖЕНИЕ. Только новые таблицы.
-- =================================================================================================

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

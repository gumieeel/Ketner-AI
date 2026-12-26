-- =================================================================================================
-- 0031_bitrix24 — подключение Bitrix24 владельца (docs/BITRIX24.md, раздел 3). Перенесено дословно в
-- migration-list.ts (PR «migration 0031»). Только добавление: одна новая таблица, строк не меняет.
-- Откат: docs/bitrix24/0031_bitrix24.rollback.sql.
-- Тест на Postgres: apps/mock-api/src/db/bitrix24-migration.test.ts.
-- =================================================================================================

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

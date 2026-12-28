-- =================================================================================================
-- 0032_online_booking — запись в систему бизнеса: Altegio, позже YCLIENTS (docs/ONLINE_BOOKING.md,
-- раздел 4). Перенесено дословно в migration-list.ts (PR «migration 0032»). Только добавление: две
-- новые таблицы, прежние таблицы и строки не меняет.
-- Откат: docs/online-booking/0032_online_booking.rollback.sql.
-- Тест на Postgres: apps/mock-api/src/db/online-booking-migration.test.ts.
-- =================================================================================================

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

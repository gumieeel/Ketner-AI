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

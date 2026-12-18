-- =================================================================================================
-- 0027_sales_followups — этапы продажи и напоминания замолчавшему клиенту (+1 / +3 / +7 дней)
-- (docs/PRODUCT_V2.md, часть 1, разделы 1.4–1.5). ПРЕДЛОЖЕНИЕ: одобрено владельцем в принципе 19.12.2026
-- (PR #228); в migration-list.ts — отдельным PR «migration 0027» после резервной копии владельца.
-- Решение владельца (раздел 7, п. 2): бот сам отправляет не больше одного напоминания — шаг 1, внутри
-- окна 24 часа; шаги 2 и 3 готовятся во «Входящих» и отправляются владельцем; по просьбе клиента —
-- стоп сразу. Напоминания не считаются обращениями тарифа (п. 3).
-- Тест предложения на Postgres: apps/mock-api/src/db/sales-followups-proposal.test.ts.
-- =================================================================================================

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
  -- 'fu' + 24 символа base32hex: id в кнопках бота Ketner (`fu:s:<id>`).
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

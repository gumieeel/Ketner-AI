-- 0024_bot_reply_drafts — режим «Черновик»: ответ агента ждёт владельца (docs/DRAFT_MODE.md)
-- ПРЕДЛОЖЕНИЕ. Не входит в migration-list.ts до одобрения владельца и его резервной копии.
-- Идёт после 0023_conversation_takeover.

-- 1. Черновики ответов. Пока владелец не нажал «Отправить» или «Исправить», клиенту ничего не
--    уходит. Отправленный ответ — обычное сообщение в bot_messages; здесь остаётся итог решения.
CREATE TABLE bot_reply_drafts (
  -- 'dr' + 24 символа base32hex: id в кнопках Telegram (`dr:s:<id>`, 31 байт из 64).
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

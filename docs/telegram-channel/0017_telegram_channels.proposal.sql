-- =================================================================================================
-- 0017_telegram_channels — канал Telegram для клиентов бизнеса (docs/TELEGRAM_CHANNEL.md)
-- =================================================================================================
--
-- ПРЕДЛОЖЕНИЕ НА ОДОБРЕНИЕ ВЛАДЕЛЬЦУ. Не применять к базе проекта и не вносить в
-- apps/mock-api/src/db/migration-list.ts без одобрения. Перед применением — свежая резервная копия.
-- Откат — docs/telegram-channel/0017_telegram_channels.rollback.sql.
--
-- Проверено на локальной тестовой схеме после 0000–0016: db/telegram-channel-proposal.test.ts
-- применяет этот файл и откат и проверяет, что принимается и что отвергается.
--
-- Что НЕ меняется: журнал исполнений. Сообщение из Telegram — исполнение агента, как сейчас:
--   kind = 'agent', trigger_kind = 'channel_event' (уже разрешено в 0015), status = 'queued' до
--   обработки, idempotency_key = 'tg:<channelId>:<update_id>' (уникален: executions_idempotency).
--   Ответ клиенту — эффект 'telegram_send' (external): reserved → dispatched → committed | unknown;
--   у Telegram нет ключа идемпотентности, поэтому из unknown повторной отправки нет (execution_effects_guard).
-- Сырой текст сообщения в журнал не пишется (журнал — только очищенные метаданные): он сохраняется
-- сразу как сообщение разговора (bot_messages), в той же транзакции, что и исполнение.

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

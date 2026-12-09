-- =================================================================================================
-- 0020_whatsapp_channels — канал WhatsApp для клиентов бизнеса (docs/WHATSAPP_CHANNEL.md)
-- =================================================================================================
--
-- ПРЕДЛОЖЕНИЕ НА ОДОБРЕНИЕ ВЛАДЕЛЬЦУ. Не применять к базе проекта и не вносить в
-- apps/mock-api/src/db/migration-list.ts без одобрения. Перед применением — свежая резервная копия.
-- Откат — docs/whatsapp-channel/0020_whatsapp_channels.rollback.sql.
--
-- Проверено на локальной тестовой схеме после 0000–0019: db/whatsapp-channel-proposal.test.ts
-- применяет этот файл и откат и проверяет, что принимается и что отвергается.
--
-- Что НЕ меняется: журнал исполнений. Сообщение из WhatsApp — исполнение агента, как у Telegram:
--   kind = 'agent', trigger_kind = 'channel_event' (уже разрешено в 0015), status = 'queued' до
--   обработки, idempotency_key = 'wa:<channelId>:<id сообщения Meta>' (уникален: executions_idempotency).
--   Ответ клиенту — эффект 'whatsapp_send' (external): reserved → dispatched → committed | unknown;
--   из unknown повторной отправки нет (execution_effects_guard), клиент не получит ответ дважды.
-- Сырой текст сообщения в журнал не пишется: он сохраняется сразу как сообщение разговора
-- (bot_messages), в той же транзакции, что и исполнение.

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

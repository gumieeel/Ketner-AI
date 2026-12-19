-- =================================================================================================
-- 0026_telegram_business — агент продаж в личном Telegram владельца (Telegram Business)
-- (docs/PRODUCT_V2.md, часть 1, раздел 1.3). Одобрено владельцем 19.12.2026 (PR #228, #230),
-- резервная копия базы — 19.12.2026. В migration-list.ts — `0026_telegram_business` (PR «migration
-- 0026»), текст после заголовка совпадает дословно. Тест: apps/mock-api/src/db/telegram-business-migration.test.ts.
-- =================================================================================================

-- 1. Подключение бота Ketner к аккаунту владельца. Строка на каждый business_connection_id.
CREATE TABLE telegram_business_connections (
  -- business_connection_id из Telegram (строка, формат Telegram не обещает).
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  -- Пользователь Ketner: найден по users.telegramChatId = tg_user_id. NULL — владелец ещё не
  -- привязал Telegram к Ketner (status = 'pending_link'); бот пишет ему, как привязать.
  user_id text,
  -- Какой агент отвечает. NULL — не выбран (агент молчит, владельцу — просьба выбрать).
  solution_id text REFERENCES solutions (id) ON DELETE SET NULL,
  -- Telegram-аккаунт владельца (BusinessConnection.user.id).
  tg_user_id bigint NOT NULL,
  -- Личный чат владельца с ботом Ketner (BusinessConnection.user_chat_id): сюда черновики, кнопки
  -- и подсказки, в том числе при 'pending_link', когда пользователя Ketner ещё нет.
  user_chat_id bigint NOT NULL,
  -- Права из BusinessConnection.rights на момент последнего обновления.
  can_reply boolean NOT NULL DEFAULT false,
  can_read_messages boolean NOT NULL DEFAULT false,
  -- BusinessConnection.is_enabled: владелец не отключил бота в Telegram.
  is_enabled boolean NOT NULL,
  -- Как агент отвечает в этих чатах: 'draft' — только черновик владельцу (по умолчанию),
  -- 'auto' — сам, 'off' — молчит (подключение остаётся).
  mode text NOT NULL DEFAULT 'draft' CHECK (mode IN ('off', 'draft', 'auto')),
  status text NOT NULL CHECK (status IN ('pending_link', 'connected', 'disconnected')),
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT telegram_business_connections_link CHECK ((status = 'pending_link') = (user_id IS NULL)),
  CONSTRAINT telegram_business_connections_solution CHECK (solution_id IS NULL OR user_id IS NOT NULL)
);
-- У одного Telegram-аккаунта — одно действующее подключение к боту Ketner.
CREATE UNIQUE INDEX telegram_business_connections_account
  ON telegram_business_connections (tg_user_id) WHERE status <> 'disconnected';
CREATE INDEX telegram_business_connections_user ON telegram_business_connections (user_id);

-- 2. Чат клиента с владельцем → разговор Ketner (bot_conversations, visitor_id 'tgb:<chat_id>').
CREATE TABLE telegram_business_chats (
  connection_id text NOT NULL REFERENCES telegram_business_connections (id) ON DELETE CASCADE,
  chat_id bigint NOT NULL,
  -- Разговор создаётся, только когда агент взялся за чат (раздел 1.6): до этого текста нет.
  conversation_id text REFERENCES bot_conversations (id) ON DELETE CASCADE,
  -- Последнее входящее от клиента: окно 24 часа права can_reply (раздел 1.2).
  last_inbound_at timestamptz,
  -- Последнее сообщение, которое владелец написал сам (если Telegram их присылает, 1.2, п. 8 —
  -- проверка 1b). Владелец написал — агент молчит в чате 30 минут (1.6, п. 5).
  owner_outbound_at timestamptz,
  -- Первый ответ бота в этом чате ушёл с подписью «— ИИ-помощник <бизнес>» (решение владельца
  -- 19.12.2026, раздел 7, п. 1). Ставится тем же UPDATE … WHERE ai_signed_at IS NULL, что решает,
  -- добавлять ли подпись: повторная отправка подписи не дублирует.
  ai_signed_at timestamptz,
  -- «Не отвечать в этом чате»: владелец исключил чат или агент решил, что чат личный.
  ignored_at timestamptz,
  ignore_reason text CHECK (ignore_reason IN ('owner', 'personal')),
  -- Шаг текстового диалога заявки, как в telegram_chats (0017).
  lead_step text CHECK (lead_step IN ('name', 'contact')),
  lead_name text CHECK (lead_name IS NULL OR char_length(lead_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, chat_id),
  CONSTRAINT telegram_business_chats_ignored CHECK ((ignored_at IS NULL) = (ignore_reason IS NULL)),
  CONSTRAINT telegram_business_chats_lead CHECK (lead_name IS NULL OR lead_step = 'contact')
);
CREATE UNIQUE INDEX telegram_business_chats_conversation
  ON telegram_business_chats (conversation_id) WHERE conversation_id IS NOT NULL;

-- 3. Запись клиента из личного чата владельца: новый канал у agent_bookings (0022).
ALTER TABLE agent_bookings DROP CONSTRAINT IF EXISTS agent_bookings_channel_check;
ALTER TABLE agent_bookings ADD CONSTRAINT agent_bookings_channel_check
  CHECK (channel IN ('web', 'telegram', 'whatsapp', 'telegram_business'));

-- 4. Доступ только серверу (как у agent_bookings в 0022): роли API Supabase прав не получают.
ALTER TABLE telegram_business_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_business_chats ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['telegram_business_connections', 'telegram_business_chats'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

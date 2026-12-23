-- =================================================================================================
-- 0028_email_triage — разбор почты владельца: ящики (адрес пересылки или IMAP) и письма
-- (docs/PRODUCT_V2.md, часть 2, раздел 2.4). Одобрено владельцем в принципе 19.12.2026
-- (PR #228). Перенесено дословно в migration-list.ts (PR «migration 0028»); слияние — после
-- резервной копии базы.
-- Сначала IMAP (решение владельца, раздел 7, п. 4); 'forward' — позже, когда будет DNS ketner.org.
-- Тест на Postgres: apps/mock-api/src/db/email-triage-migration.test.ts.
-- =================================================================================================

-- 1. Ящики владельца.
CREATE TABLE email_accounts (
  -- 'ma' + 24 символа base32hex.
  id text PRIMARY KEY CHECK (id ~ '^ma[0-9a-v]{24}$'),
  user_id text NOT NULL,
  -- 'forward' — владелец пересылает почту на <inbound_local>@in.ketner.org (раздел 2.2);
  -- 'imap' — Ketner читает ящик по IMAP с паролем приложения (раздел 2.3).
  kind text NOT NULL CHECK (kind IN ('forward', 'imap')),
  -- Локальная часть адреса пересылки: '<slug>-<8 случайных символов>', угадать нельзя.
  inbound_local text UNIQUE CHECK (inbound_local IS NULL OR inbound_local ~ '^[a-z0-9][a-z0-9-]{9,62}$'),
  provider text CHECK (provider IN ('gmail', 'yandex', 'mailru')),
  -- Адрес ящика владельца: для imap — логин и адрес ответа; для forward — адрес, с которого
  -- пересылают (подтверждается письмом-подтверждением провайдера, раздел 2.2).
  address text CHECK (address IS NULL OR char_length(address) BETWEEN 3 AND 320),
  -- Чьими данными (знания, тон) пишется черновик: агент владельца. NULL — не выбран; агент удалён —
  -- ящик остаётся.
  solution_id text REFERENCES solutions (id) ON DELETE SET NULL,
  -- Пароль приложения: sealToken(…, 'mail-app-password'), формат как у google_connections.
  secret_enc text CHECK (
    secret_enc IS NULL OR secret_enc ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
  ),
  -- Курсор IMAP: письма INBOX с UID больше last_uid при той же UIDVALIDITY.
  imap_uidvalidity bigint,
  imap_last_uid bigint,
  status text NOT NULL CHECK (status IN ('connected', 'auth_failed', 'disconnected')),
  last_error_code text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 64),
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_accounts_forward CHECK ((kind = 'forward') = (inbound_local IS NOT NULL)),
  CONSTRAINT email_accounts_imap CHECK (
    kind <> 'imap' OR (provider IS NOT NULL AND address IS NOT NULL)
  ),
  -- Пароль есть у подключённого IMAP-ящика и стирается при отключении.
  CONSTRAINT email_accounts_secret CHECK (
    (kind = 'imap' AND status <> 'disconnected') = (secret_enc IS NOT NULL)
  )
);
CREATE INDEX email_accounts_user ON email_accounts (user_id);
-- Один ящик у владельца подключён один раз (две вкладки, повторное нажатие): иначе каждое письмо
-- разбиралось бы и считалось обращением дважды. Отключённые строки не мешают подключить снова.
CREATE UNIQUE INDEX email_accounts_address ON email_accounts (user_id, lower(address))
  WHERE kind = 'imap' AND status <> 'disconnected';
-- Обход IMAP: только подключённые.
CREATE INDEX email_accounts_poll ON email_accounts (last_ok_at) WHERE kind = 'imap' AND status = 'connected';

-- 2. Письма. Сроки хранения — решение владельца 19.12.2026 (раздел 7, п. 5): текст письма
-- (урезанный) стирается через 30 дней (body_purged_at); разбор (категория, суть, задачи, суммы,
-- черновик) — 180 дней, затем строка письма удаляется целиком. Обход раз в сутки, индексы ниже.
-- Каждое разобранное письмо — 1 обращение тарифа (раздел 7, п. 3): считается один раз, тем же
-- UPDATE … WHERE triage_status = 'queued' RETURNING, который переводит письмо в 'done'.
CREATE TABLE email_messages (
  -- 'em' + 24 символа base32hex.
  id text PRIMARY KEY CHECK (id ~ '^em[0-9a-v]{24}$'),
  account_id text NOT NULL REFERENCES email_accounts (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  -- sha256 заголовка Message-ID (без него — sha256 отправителя, темы и даты): повторная доставка
  -- и повторный обход дают одну строку.
  message_key text NOT NULL CHECK (message_key ~ '^[0-9a-f]{64}$'),
  -- Для ответа: Message-ID исходного письма (In-Reply-To и References ответа).
  header_message_id text CHECK (header_message_id IS NULL OR char_length(header_message_id) <= 998),
  received_at timestamptz NOT NULL,
  from_address text NOT NULL CHECK (char_length(from_address) BETWEEN 3 AND 320),
  from_name text CHECK (from_name IS NULL OR char_length(from_name) <= 200),
  -- Reply-To, если он есть и отличается от отправителя: форма сайта шлёт заявку с no-reply@, а почту
  -- клиента кладёт сюда. Ответ уходит на reply_to, без него — на from_address.
  reply_to text CHECK (reply_to IS NULL OR char_length(reply_to) BETWEEN 3 AND 320),
  subject text CHECK (subject IS NULL OR char_length(subject) <= 500),
  -- Текст письма без цитат и подписи, не длиннее 8 000 символов (раздел 2.5).
  body_text text CHECK (body_text IS NULL OR char_length(body_text) <= 8000),
  body_purged_at timestamptz,
  -- Разбор.
  triage_status text NOT NULL CHECK (triage_status IN ('queued', 'done', 'skipped', 'failed')),
  category text CHECK (category IN (
    'lead', 'customer', 'invoice', 'supplier', 'newsletter', 'notification', 'spam', 'personal', 'other'
  )),
  summary text CHECK (summary IS NULL OR char_length(summary) <= 400),
  -- [{"text": "…", "due": "2026-12-20"|null}], не больше 10.
  tasks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tasks) = 'array'),
  -- [{"value": 15000, "currency": "KZT", "what": "…"}], не больше 10.
  amounts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(amounts) = 'array'),
  needs_reply boolean NOT NULL DEFAULT false,
  -- Черновик ответа в тоне владельца. Уходит только по нажатию владельца (раздел 2.6).
  draft text CHECK (draft IS NULL OR char_length(draft) BETWEEN 1 AND 6000),
  reply_status text NOT NULL DEFAULT 'none'
    CHECK (reply_status IN ('none', 'pending', 'sending', 'sent', 'edited', 'dismissed', 'failed')),
  replied_at timestamptz,
  -- Владелец открыл письмо во «Входящих» или в утренней сводке.
  seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, message_key),
  CONSTRAINT email_messages_draft CHECK ((reply_status = 'none') = (draft IS NULL)),
  CONSTRAINT email_messages_replied CHECK ((reply_status IN ('sent', 'edited')) = (replied_at IS NOT NULL)),
  CONSTRAINT email_messages_purged CHECK (body_purged_at IS NULL OR body_text IS NULL)
);
CREATE INDEX email_messages_user ON email_messages (user_id, received_at DESC);
-- Разбор по очереди (обход раз в минуту).
CREATE INDEX email_messages_queued ON email_messages (created_at) WHERE triage_status = 'queued';
-- Стирание текста через 30 дней.
CREATE INDEX email_messages_purge ON email_messages (received_at) WHERE body_text IS NOT NULL;
-- Удаление строки через 180 дней (по всем ящикам).
CREATE INDEX email_messages_expiry ON email_messages (received_at);

-- 3. Доступ только серверу.
ALTER TABLE email_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_messages ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['email_accounts', 'email_messages'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

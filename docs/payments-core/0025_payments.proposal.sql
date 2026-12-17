-- 0025_payments — подписки на тарифы через провайдера оплаты (docs/PAYMENTS_CORE.md, очередь I)
-- Одобрена владельцем 17.12.2026 как предложено; в migration-list.ts — запись 0025_payments (текст
-- ниже заголовка совпадает дословно: db/payments-migration.test.ts).
-- Идёт после 0024_bot_reply_drafts. Только новые таблицы: существующие не меняются.

-- 1. Подписка у провайдера: одна строка на подписку. Состояние — как у провайдера; доступ к тарифу
--    вычисляет сервер (раздел 5 проекта), в базе не хранится.
CREATE TABLE payment_subscriptions (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  provider text NOT NULL CHECK (provider IN ('dodo')),
  -- Из какого режима пришла: тестовые подписки дают тариф только в песочнице.
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  user_id text NOT NULL,
  customer_id text NOT NULL CHECK (char_length(customer_id) BETWEEN 1 AND 128),
  tier text NOT NULL CHECK (tier IN ('start', 'growth', 'business', 'scale')),
  status text NOT NULL CHECK (
    status IN ('pending', 'active', 'past_due', 'on_hold', 'paused', 'cancelled', 'failed', 'expired')
  ),
  -- До какого числа оплачено (next_billing_date провайдера).
  current_period_end timestamptz,
  -- Конец льготного периода после неудачного платежа; NULL — платежи в порядке.
  grace_until timestamptz,
  -- Время последнего применённого события: более старые события состояние не меняют.
  last_event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Тариф аккаунта: подписки аккаунта.
CREATE INDEX payment_subscriptions_user ON payment_subscriptions (user_id);
-- Обход раз в час: льготные периоды, которые кончились или скоро кончатся.
CREATE INDEX payment_subscriptions_grace
  ON payment_subscriptions (grace_until) WHERE grace_until IS NOT NULL;

-- 2. Журнал вебхуков. Первичный ключ — id события провайдера (webhook-id): повтор не применяется.
--    Без личных данных: summary — только статус, продукт и даты.
CREATE TABLE payment_events (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 128),
  provider text NOT NULL CHECK (provider IN ('dodo')),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  type text NOT NULL CHECK (char_length(type) BETWEEN 1 AND 64),
  occurred_at timestamptz NOT NULL,
  subscription_id text,
  -- NULL — не сопоставлено с аккаунтом (outcome = 'unmatched') или стёрто при удалении аккаунта.
  user_id text,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored', 'unmatched')),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_events_subscription
  ON payment_events (subscription_id, occurred_at DESC) WHERE subscription_id IS NOT NULL;
-- «Состояние» и /admin: несопоставленные события.
CREATE INDEX payment_events_unmatched
  ON payment_events (received_at DESC) WHERE outcome = 'unmatched';

-- 3. Выданные ссылки на оплату: сопоставление подписки с аккаунтом и предел частоты.
CREATE TABLE payment_checkouts (
  session_id text PRIMARY KEY CHECK (char_length(session_id) BETWEEN 1 AND 128),
  provider text NOT NULL CHECK (provider IN ('dodo')),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  user_id text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('start', 'growth', 'business', 'scale')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_checkouts_user ON payment_checkouts (user_id, created_at DESC);

-- 4. Доступ только серверу (как у 0022–0024): роли API Supabase прав не получают.
ALTER TABLE payment_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_checkouts ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['payment_subscriptions', 'payment_events', 'payment_checkouts'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- =================================================================================================
-- 0033_deals — своя воронка продаж и настройки бизнеса (docs/SKILLS_V4.md, разделы 2 и 7). ПРЕДЛОЖЕНИЕ.
-- Только добавление. CHECK журнала действий расширяется: прежние значения остаются разрешены.
-- =================================================================================================

-- 1. Настройки бизнеса: валюта, пределы скидки, ссылки на отзывы, срок возврата, час утреннего списка,
-- реквизиты для документов. Проверяет код (zod); одна строка на аккаунт.
CREATE TABLE business_profiles (
  user_id text PRIMARY KEY,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- За какой день утренний список уже собран: второй раз за день он не уходит.
  last_digest_on date,
  -- До какого времени заявки, разговоры и записи уже разложены по сделкам; NULL — ещё ни разу.
  synced_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_profiles_settings CHECK (
    jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 16384
  )
);

-- 2. Сделка: один интерес одного клиента. Агент или разговор удалены — сделка остаётся (это учёт
-- бизнеса), как записи клиентов.
CREATE TABLE deals (
  id text PRIMARY KEY CHECK (id ~ '^dl[0-9a-v]{24}$'),
  user_id text NOT NULL,
  agent_id text REFERENCES solutions (id) ON DELETE SET NULL,
  conversation_id text REFERENCES bot_conversations (id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN (
    'web', 'telegram', 'telegram_personal', 'whatsapp', 'form', 'mail', 'manual'
  )),
  -- Событие без разговора ('form:<запуск>', 'letter:<id>'): повтор второй сделки не создаёт.
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  customer_name text CHECK (char_length(customer_name) BETWEEN 1 AND 200),
  customer_contact text CHECK (char_length(customer_contact) BETWEEN 1 AND 200),
  -- Телефон или почта в одном виде: по нему видно, что клиент уже покупал.
  contact_key text CHECK (char_length(contact_key) BETWEEN 3 AND 200),
  stage text NOT NULL CHECK (stage IN ('new', 'talking', 'offered', 'agreed', 'won', 'lost')),
  stage_by text NOT NULL CHECK (stage_by IN ('code', 'ai', 'owner')),
  stage_at timestamptz NOT NULL DEFAULT now(),
  -- Когда сделка впервые дошла до этапа: {"offered": "2027-01-10T…"}. По ним считается конверсия.
  reached jsonb NOT NULL DEFAULT '{}'::jsonb,
  amount numeric(14, 2),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  -- Что исправил владелец: эти поля ИИ больше не меняет.
  owner_fields text[] NOT NULL DEFAULT '{}'
    CHECK (owner_fields <@ ARRAY['title', 'customer', 'amount', 'next_step']),
  next_step text CHECK (char_length(next_step) BETWEEN 1 AND 200),
  next_step_on date,
  lost_reason text CHECK (lost_reason IN (
    'price', 'timing', 'competitor', 'no_reply', 'not_available', 'opt_out', 'other',
    -- Владелец сказал «это не сделка»: на доске и в итогах её нет, второй раз она не появится.
    'not_a_deal'
  )),
  -- До какого сообщения разговор прочитан моделью.
  read_until timestamptz,
  -- «Не писать до …»: сделка не попадает в утренний список.
  snoozed_until timestamptz,
  -- Та же сделка в CRM владельца.
  crm text CHECK (crm IN ('amocrm', 'bitrix24')),
  crm_ref text CHECK (char_length(crm_ref) BETWEEN 1 AND 200),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CONSTRAINT deals_id_user_key UNIQUE (id, user_id),
  CONSTRAINT deals_amount CHECK (
    (amount IS NULL) = (currency IS NULL) AND amount >= 0
  ),
  CONSTRAINT deals_reached CHECK (
    jsonb_typeof(reached) = 'object' AND octet_length(reached::text) <= 1024
  ),
  CONSTRAINT deals_closed CHECK ((stage IN ('won', 'lost')) = (closed_at IS NOT NULL)),
  CONSTRAINT deals_lost CHECK (lost_reason IS NULL OR stage = 'lost'),
  CONSTRAINT deals_crm CHECK ((crm IS NULL) = (crm_ref IS NULL))
);
-- В одном разговоре — одна открытая сделка; следующая покупка — новая сделка.
CREATE UNIQUE INDEX deals_open_conversation ON deals (conversation_id)
  WHERE conversation_id IS NOT NULL AND closed_at IS NULL;
CREATE UNIQUE INDEX deals_source ON deals (user_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX deals_board ON deals (user_id, stage, updated_at DESC);
CREATE INDEX deals_period ON deals (user_id, created_at DESC);
CREATE INDEX deals_contact ON deals (user_id, contact_key) WHERE contact_key IS NOT NULL;
CREATE INDEX deals_conversation ON deals (conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX deals_agent ON deals (agent_id) WHERE agent_id IS NOT NULL;

-- 3. Журнал действий: к какой сделке относится строка; новое происхождение — «умение».
ALTER TABLE ai_actions ADD COLUMN deal_id text REFERENCES deals (id) ON DELETE SET NULL;
CREATE INDEX ai_actions_deal ON ai_actions (deal_id, created_at DESC) WHERE deal_id IS NOT NULL;
ALTER TABLE ai_actions DROP CONSTRAINT ai_actions_origin_check;
ALTER TABLE ai_actions ADD CONSTRAINT ai_actions_origin_check
  CHECK (origin IN ('scenario', 'command', 'agent', 'skill'));

-- 4. Доступ только серверу.
ALTER TABLE business_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE deals ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['business_profiles', 'deals'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

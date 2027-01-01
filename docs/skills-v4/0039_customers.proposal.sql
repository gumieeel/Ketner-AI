-- =================================================================================================
-- 0039_customers — своя база клиентов (docs/SKILLS_V4.md, 2.7). Новая таблица и ссылка из сделки.
-- =================================================================================================

-- 1. Клиент бизнеса. Появляется сам из сделки с контактом, руками владельца или из файла.
CREATE TABLE customers (
  id text PRIMARY KEY CHECK (id ~ '^cu[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text CHECK (char_length(name) BETWEEN 1 AND 200),
  -- Как записал владелец или клиент: «+7 700 123-45-67», «@marat».
  phone text CHECK (char_length(phone) BETWEEN 1 AND 200),
  email text CHECK (char_length(email) BETWEEN 3 AND 200),
  -- Те же контакты в одном виде (номер цифрами или «@marat»): по ним сделка находит своего клиента.
  phone_key text CHECK (phone_key ~ '^([1-9][0-9]{7,14}|@[a-z0-9_.]{4,32})$'),
  mail_key text CHECK (char_length(mail_key) BETWEEN 3 AND 200),
  note text CHECK (char_length(note) BETWEEN 1 AND 2000),
  tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
  source text NOT NULL CHECK (source IN ('deal', 'manual', 'import')),
  -- Владелец правил карточку: она больше не исчезнет вместе со старыми сделками.
  edited_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_id_user_key UNIQUE (id, user_id),
  CONSTRAINT customers_someone CHECK (name IS NOT NULL OR phone IS NOT NULL OR email IS NOT NULL)
);
CREATE UNIQUE INDEX customers_phone ON customers (user_id, phone_key) WHERE phone_key IS NOT NULL;
CREATE UNIQUE INDEX customers_mail ON customers (user_id, mail_key) WHERE mail_key IS NOT NULL;
CREATE INDEX customers_owner ON customers (user_id, created_at DESC);

-- 2. Чья сделка. Клиента удалили — сделка остаётся.
ALTER TABLE deals ADD COLUMN customer_id text REFERENCES customers (id) ON DELETE SET NULL;
CREATE INDEX deals_customer ON deals (customer_id) WHERE customer_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE customers FROM %I', role_name);
    END IF;
  END LOOP;
END $$;

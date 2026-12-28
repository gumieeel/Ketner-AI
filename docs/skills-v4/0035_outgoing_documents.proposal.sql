-- =================================================================================================
-- 0035_outgoing_documents — шаблоны владельца, КП, счета, акты, договоры (docs/SKILLS_V4.md, раздел 4).
-- ПРЕДЛОЖЕНИЕ. Только новые таблицы. Нужна 0033 (deals).
-- =================================================================================================

-- 1. Шаблон — текст документа владельца с местами для полей: {{customer.name}}, {{lines}}, {{total}}.
CREATE TABLE document_templates (
  id text PRIMARY KEY CHECK (id ~ '^dt[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('offer', 'invoice', 'act', 'contract')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 60000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_templates_owner ON document_templates (user_id, kind);

-- 2. Документ. Текст собран один раз и хранится целиком: правка шаблона готовый документ не меняет.
CREATE TABLE outgoing_documents (
  id text PRIMARY KEY CHECK (id ~ '^od[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('offer', 'invoice', 'act', 'contract')),
  number text NOT NULL CHECK (char_length(number) BETWEEN 1 AND 40),
  template_id text REFERENCES document_templates (id) ON DELETE SET NULL,
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  -- Сообщение владельца, из которого собран документ: повтор второго черновика не создаёт.
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  -- Кому: сделки может не быть.
  customer text CHECK (char_length(customer) BETWEEN 1 AND 200),
  -- draft — владелец ещё не проверил: ссылки нет.
  status text NOT NULL CHECK (status IN ('draft', 'approved', 'cancelled')),
  -- Позиции: название, количество, цена, скидка. Суммы считает код. Место таблицы в тексте — {{lines}}.
  lines jsonb NOT NULL DEFAULT '[]'::jsonb,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 80000),
  -- Слова владельца, из которых собран черновик, и на какое сообщение бота он отвечает.
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  amount numeric(14, 2) CHECK (amount >= 0),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  due_on date,
  -- sha256 секрета из ссылки для клиента.
  link_hash text UNIQUE CHECK (link_hash ~ '^[0-9a-f]{64}$'),
  link_until timestamptz,
  -- Когда ссылку открыли впервые.
  viewed_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outgoing_documents_number UNIQUE (user_id, kind, number),
  CONSTRAINT outgoing_documents_amount CHECK ((amount IS NULL) = (currency IS NULL)),
  CONSTRAINT outgoing_documents_lines CHECK (
    jsonb_typeof(lines) = 'array' AND octet_length(lines::text) <= 32768
  ),
  CONSTRAINT outgoing_documents_details CHECK (
    jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 16384
  ),
  CONSTRAINT outgoing_documents_link CHECK (
    (link_hash IS NULL) = (link_until IS NULL) AND (link_hash IS NULL OR status = 'approved')
  ),
  CONSTRAINT outgoing_documents_approved CHECK (status <> 'approved' OR approved_at IS NOT NULL)
);
CREATE INDEX outgoing_documents_owner ON outgoing_documents (user_id, created_at DESC);
CREATE UNIQUE INDEX outgoing_documents_source ON outgoing_documents (user_id, source_key)
  WHERE source_key IS NOT NULL;
CREATE INDEX outgoing_documents_deal ON outgoing_documents (deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX outgoing_documents_template ON outgoing_documents (template_id) WHERE template_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE document_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE outgoing_documents ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['document_templates', 'outgoing_documents'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

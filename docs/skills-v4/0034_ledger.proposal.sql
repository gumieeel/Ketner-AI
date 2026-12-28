-- =================================================================================================
-- 0034_ledger — доходы и расходы, входящие документы (docs/SKILLS_V4.md, разделы 3 и 4). ПРЕДЛОЖЕНИЕ.
-- Только новые таблицы. Нужна 0033 (deals).
-- =================================================================================================

-- 1. Входящий документ: поля, которые прочитал ИИ. Самого файла здесь нет — он остаётся в чате Telegram.
CREATE TABLE incoming_documents (
  id text PRIMARY KEY CHECK (id ~ '^bd[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receipt', 'invoice', 'waybill', 'act', 'contract', 'other')),
  status text NOT NULL CHECK (status IN ('review', 'saved', 'dismissed')),
  source text NOT NULL CHECK (source IN ('telegram', 'web')),
  -- sha256 файла: тот же файл второй раз модель не читает и второй записи не создаёт.
  file_hash text NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  telegram_file_id text CHECK (char_length(telegram_file_id) <= 250),
  counterparty text CHECK (char_length(counterparty) BETWEEN 1 AND 200),
  doc_number text CHECK (char_length(doc_number) BETWEEN 1 AND 60),
  doc_date date,
  due_on date,
  amount numeric(14, 2),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  -- Позиции и поля, в которых ИИ не уверен.
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incoming_documents_file UNIQUE (user_id, file_hash),
  CONSTRAINT incoming_documents_amount CHECK ((amount IS NULL) = (currency IS NULL) AND amount >= 0),
  CONSTRAINT incoming_documents_details CHECK (
    jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 16384
  )
);
CREATE INDEX incoming_documents_owner ON incoming_documents (user_id, created_at DESC);
CREATE INDEX incoming_documents_due ON incoming_documents (user_id, due_on) WHERE due_on IS NOT NULL;
CREATE INDEX incoming_documents_deal ON incoming_documents (deal_id) WHERE deal_id IS NOT NULL;

-- 2. Деньги: одна строка — один приход или расход. Ошибочная строка отменяется, а не удаляется.
CREATE TABLE ledger_entries (
  id text PRIMARY KEY CHECK (id ~ '^le[0-9a-v]{24}$'),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('income', 'expense')),
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  category text NOT NULL CHECK (category ~ '^[a-z][a-z_]{1,29}$'),
  note text CHECK (char_length(note) BETWEEN 1 AND 300),
  occurred_on date NOT NULL,
  source text NOT NULL CHECK (source IN ('text', 'voice', 'document', 'manual')),
  -- 'tg:<чат>:<сообщение>:<номер>', 'document:<id>': повтор второй записи не создаёт.
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  -- Приход по сделке — это её оплата: долг считается по этим строкам.
  deal_id text REFERENCES deals (id) ON DELETE SET NULL,
  document_id text REFERENCES incoming_documents (id) ON DELETE SET NULL,
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_entries_source ON ledger_entries (user_id, source_key)
  WHERE source_key IS NOT NULL;
CREATE INDEX ledger_entries_period ON ledger_entries (user_id, occurred_on DESC);
CREATE INDEX ledger_entries_deal ON ledger_entries (deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX ledger_entries_document ON ledger_entries (document_id) WHERE document_id IS NOT NULL;

-- 3. Доступ только серверу.
ALTER TABLE incoming_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['incoming_documents', 'ledger_entries'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

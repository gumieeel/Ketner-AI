-- =================================================================================================
-- 0037_stock — остатки простыми словами (docs/SKILLS_V4.md, раздел 3.4). ПРЕДЛОЖЕНИЕ. Только новые таблицы.
-- =================================================================================================

-- 1. Товар или материал.
CREATE TABLE stock_items (
  id text PRIMARY KEY CHECK (id ~ '^si[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  unit text NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'pack')),
  -- Предупредить, когда осталось столько или меньше.
  low_at numeric(14, 3) CHECK (low_at >= 0),
  -- О нехватке уже сказано; сбрасывается, когда товара стало больше.
  low_notified_at timestamptz,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_items_id_user_key UNIQUE (id, user_id)
);
CREATE UNIQUE INDEX stock_items_name ON stock_items (user_id, lower(name)) WHERE archived_at IS NULL;

-- 2. Движение. Остаток — сумма движений: отдельного числа, которое может разойтись, нет.
CREATE TABLE stock_moves (
  id text PRIMARY KEY CHECK (id ~ '^sm[0-9a-v]{24}$'),
  user_id text NOT NULL,
  item_id text NOT NULL,
  quantity numeric(14, 3) NOT NULL CHECK (quantity <> 0),
  reason text NOT NULL CHECK (reason IN ('in', 'sold', 'used', 'lost', 'recount')),
  source_key text CHECK (char_length(source_key) BETWEEN 1 AND 200),
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (item_id, user_id) REFERENCES stock_items (id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX stock_moves_source ON stock_moves (user_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX stock_moves_item ON stock_moves (user_id, item_id, created_at DESC);

-- 3. Доступ только серверу.
ALTER TABLE stock_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_moves ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
  table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      FOREACH table_name IN ARRAY ARRAY['stock_items', 'stock_moves'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END LOOP;
    END IF;
  END LOOP;
END $$;

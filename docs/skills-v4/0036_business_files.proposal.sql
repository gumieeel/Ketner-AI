-- =================================================================================================
-- 0036_business_files — документы бизнеса, по которым отвечает ИИ (docs/SKILLS_V4.md, раздел 4.4).
-- ПРЕДЛОЖЕНИЕ. Только новая таблица.
-- =================================================================================================

-- 1. Документ владельца: прайс, регламент, договор. Текст по частям; самого файла здесь нет.
CREATE TABLE business_files (
  id text PRIMARY KEY CHECK (id ~ '^fl[0-9a-v]{24}$'),
  user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  format text NOT NULL CHECK (format IN ('pdf', 'docx', 'pptx', 'xlsx', 'txt')),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  char_count integer NOT NULL CHECK (char_count BETWEEN 1 AND 200000),
  -- [{id, label, text, chars}]: страницы, листы, разделы.
  sections jsonb NOT NULL,
  -- sha256 текста: тот же документ второй раз не добавляется.
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  -- true — агенты отвечают по документу клиентам; false — только владельцу в боте.
  for_customers boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_files_content UNIQUE (user_id, content_hash),
  CONSTRAINT business_files_sections CHECK (
    jsonb_typeof(sections) = 'array' AND octet_length(sections::text) <= 2097152
  )
);
CREATE INDEX business_files_owner ON business_files (user_id, created_at DESC);

-- 2. Доступ только серверу.
ALTER TABLE business_files ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE business_files FROM %I', role_name);
    END IF;
  END LOOP;
END $$;

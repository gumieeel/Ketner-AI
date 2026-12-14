-- 0023_conversation_takeover — «Ответить самому»: владелец ведёт разговор сам (docs/OWNER_TAKEOVER.md)
-- ПРЕДЛОЖЕНИЕ. Не входит в migration-list.ts до одобрения владельца и его резервной копии.
--
-- Три колонки у разговора, все NULL — разговор ведёт агент (как сейчас у всех строк).
-- Колонки без DEFAULT: ALTER меняет только описание таблицы, строки не переписываются.
-- CHECK проверяет существующие строки (все NULL) одним проходом под короткой блокировкой.

ALTER TABLE bot_conversations
  -- Кто ведёт разговор: id пользователя Ketner (сейчас всегда владелец решения).
  ADD COLUMN taken_over_by text,
  -- С какого момента агент молчит.
  ADD COLUMN taken_over_at timestamptz,
  -- Последнее действие владельца в разговоре (взял разговор, ответил). Через 30 минут без
  -- действий разговор сам возвращается агенту (проверка при следующем сообщении клиента).
  ADD COLUMN owner_active_at timestamptz;

ALTER TABLE bot_conversations ADD CONSTRAINT bot_conversations_takeover CHECK (
  (taken_over_by IS NULL AND taken_over_at IS NULL AND owner_active_at IS NULL)
  OR (
    taken_over_by IS NOT NULL
    AND taken_over_at IS NOT NULL
    AND owner_active_at IS NOT NULL
    AND owner_active_at >= taken_over_at
  )
);

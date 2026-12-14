-- Откат 0023_conversation_takeover. Все разговоры снова ведёт агент; ответы владельца остаются
-- в bot_messages (role 'assistant', data.author 'owner') и видны как обычные ответы.

ALTER TABLE bot_conversations DROP CONSTRAINT IF EXISTS bot_conversations_takeover;
ALTER TABLE bot_conversations
  DROP COLUMN IF EXISTS owner_active_at,
  DROP COLUMN IF EXISTS taken_over_at,
  DROP COLUMN IF EXISTS taken_over_by;

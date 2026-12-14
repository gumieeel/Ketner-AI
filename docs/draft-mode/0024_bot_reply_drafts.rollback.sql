-- Откат 0024_bot_reply_drafts. Ждущие черновики пропадают, клиенту они не уходили. Отправленные
-- ответы остаются обычными сообщениями в bot_messages.

DROP TABLE IF EXISTS bot_reply_drafts;

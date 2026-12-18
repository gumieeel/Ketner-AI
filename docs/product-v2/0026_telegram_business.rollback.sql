-- Откат 0026_telegram_business. Записи из личных чатов (channel 'telegram_business') остаются:
-- их напоминания снимаются как недоставляемые (skipped_no_channel, как у удалённого разговора),
-- канал переводится в 'telegram', чтобы выполнилось прежнее ограничение. Подключения в Telegram у
-- владельцев остаются: бот перестаёт отвечать; владельцу — письмо «отключите бота в Telegram».

UPDATE agent_bookings
   SET reminder_status = 'skipped_no_channel', remind_at = NULL
 WHERE channel = 'telegram_business' AND reminder_status = 'scheduled';
UPDATE agent_bookings SET channel = 'telegram' WHERE channel = 'telegram_business';
ALTER TABLE agent_bookings DROP CONSTRAINT IF EXISTS agent_bookings_channel_check;
ALTER TABLE agent_bookings ADD CONSTRAINT agent_bookings_channel_check
  CHECK (channel IN ('web', 'telegram', 'whatsapp'));

DROP TABLE IF EXISTS telegram_business_chats;
DROP TABLE IF EXISTS telegram_business_connections;

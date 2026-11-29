-- Откат 0017_telegram_channels (docs/telegram-channel/0017_telegram_channels.proposal.sql).
-- Выполнять только вместе с удалением кода канала Telegram. Удаляет подключения ботов и связь
-- чатов с разговорами; сами разговоры и заявки остаются (bot_conversations, bot_leads).
-- Перед откатом: снять вебхуки (deleteWebhook) кодом, пока токены ещё есть.
DROP TABLE telegram_chats;
DROP TABLE telegram_channels;

-- Откат 0020_whatsapp_channels (docs/whatsapp-channel/0020_whatsapp_channels.proposal.sql).
-- Выполнять только вместе с удалением кода канала WhatsApp. Удаляет подключения номеров и связь
-- чатов с разговорами; сами разговоры и заявки остаются (bot_conversations, bot_leads).
-- Перед откатом: отписать приложение от аккаунтов WhatsApp (DELETE /<waba>/subscribed_apps) кодом,
-- пока токены ещё есть.
DROP TABLE whatsapp_chats;
DROP TABLE whatsapp_channels;

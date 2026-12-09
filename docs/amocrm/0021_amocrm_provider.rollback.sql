-- Откат 0021_amocrm_provider (docs/amocrm/0021_amocrm_provider.proposal.sql).
-- Выполнять только вместе с удалением кода amoCRM и только когда строк amoCRM нет: сначала
-- «Отключить amoCRM» у всех (кодом — снять шаблоны и учётные данные в n8n), затем
-- DELETE FROM integration_connections WHERE provider = 'amocrm'. Иначе откат остановится на проверке.
ALTER TABLE integration_connections DROP CONSTRAINT integration_connections_provider_check;
ALTER TABLE integration_connections ADD CONSTRAINT integration_connections_provider_check
  CHECK (provider IN ('notion', 'slack', 'trello', 'google'));

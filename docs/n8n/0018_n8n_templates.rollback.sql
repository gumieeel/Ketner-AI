-- Откат 0018_n8n_templates (docs/n8n/0018_n8n_templates.proposal.sql).
-- Выполнять только вместе с удалением кода шаблонов n8n. Перед откатом — кодом: снять все копии
-- процессов и учётные данные пользователей в n8n, отозвать доступ у провайдеров по копиям токенов и
-- дочистить n8n_purge_queue. После отката ссылок на объекты n8n в Ketner не остаётся.
-- Журнал исполнений не трогается: прошлые запуски (kind = 'delivery') остаются как история.
DROP TRIGGER integration_connections_purge ON integration_connections;
DROP TRIGGER automation_deployments_purge ON automation_deployments;
DROP TABLE automation_deployments;
DROP TABLE integration_connections;
DROP TABLE n8n_purge_queue;
DROP FUNCTION integration_connections_purge();
DROP FUNCTION automation_deployments_purge();

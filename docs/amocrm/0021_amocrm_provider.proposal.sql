-- =================================================================================================
-- 0021_amocrm_provider — подключение amoCRM для шаблона «Заявка → amoCRM» (docs/N8N_AMOCRM.md)
-- =================================================================================================
--
-- ПРЕДЛОЖЕНИЕ НА ОДОБРЕНИЕ ВЛАДЕЛЬЦУ. Не применять к базе проекта и не вносить в
-- apps/mock-api/src/db/migration-list.ts без одобрения. Перед применением — свежая резервная копия.
-- Откат — docs/amocrm/0021_amocrm_provider.rollback.sql.
--
-- Проверено на локальной тестовой схеме после 0000–0019: db/amocrm-provider-proposal.test.ts.
--
-- Что меняется: только список провайдеров подключений. Подключение amoCRM — строка
-- integration_connections, как у Notion (0018): account_ref — id аккаунта amoCRM, пара токенов —
-- зашифрована (amoCRM ротирует refresh-токен, Ketner — единственный держатель), в n8n — только
-- access-токен. Шаблон у агента — automation_deployments (template_id 'lead_to_amocrm'), доставка —
-- тот же журнал исполнений (executions, execution_effects), что у Notion и Google.
-- Что НЕ меняется: остальные таблицы 0018, журнал исполнений, проверки эффектов.

-- 1. Провайдер amoCRM.
ALTER TABLE integration_connections DROP CONSTRAINT integration_connections_provider_check;
ALTER TABLE integration_connections ADD CONSTRAINT integration_connections_provider_check
  CHECK (provider IN ('notion', 'slack', 'trello', 'google', 'amocrm'));

-- Откат 0019_template_approval (docs/n8n/0019_template_approval.proposal.sql).
--
-- Перед откатом выключить шаблон «Подтверждение клиенту из Gmail» у всех агентов: эффекты с
-- 'template_approval:…' остаются в журнале (он только дописывается), и прежняя проверка их не примет.
-- Поэтому откат возвращает прежнюю проверку как NOT VALID: старые строки остаются, новые с
-- 'template_approval:…' не записываются.

ALTER TABLE execution_effects DROP CONSTRAINT execution_effects_authorized_by_check;
ALTER TABLE execution_effects ADD CONSTRAINT execution_effects_authorized_by_check CHECK (
  authorized_by ~ '^legacy_bot_enablement:.+$|^risk_low$'
) NOT VALID;

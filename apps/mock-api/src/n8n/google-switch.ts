/**
 * Шаблоны Google на n8n (docs/N8N_GOOGLE_TEMPLATES.md): «Заявка → Google Календарь» (7b-2) и позже
 * «Подтверждение клиенту из Gmail» (7b-3). Выключены для всех; открыты только аккаунтам пилота.
 *
 * Работают только при всех условиях сразу: переключатель или пилот (здесь); раздел шаблонов n8n
 * открыт (n8n/switch.ts: таблицы 0018 в списке миграций и подключены); заданы
 * `GOOGLE_TEMPLATES_CLIENT_ID` и `GOOGLE_TEMPLATES_CLIENT_SECRET`; настроен n8n. Срочно выключить
 * без выкладки кода — удалить `GOOGLE_TEMPLATES_CLIENT_SECRET` в окружении `ketner-ai`: подключить и
 * включить шаблон станет нельзя, отключить Google — можно.
 */

import { MIGRATIONS } from '../db/migration-list.js';

export const GOOGLE_TEMPLATES_ENABLED = false;

/** Пилот: аккаунт владельца (тот же, что в пилотах Google Таблиц, Telegram и Notion). */
export const GOOGLE_TEMPLATES_PILOT_ACCOUNTS: readonly string[] = [
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

let override: boolean | null = null;
let pilotOverride: readonly string[] | null = null;

function guard(what: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${what} cannot be changed in production`);
  }
}

/** Только для тестов: включить или выключить для всех; `null` — значение из кода. */
export function setGoogleTemplatesForTests(enabled: boolean | null): void {
  guard('Google templates switch');
  override = enabled;
}

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setGoogleTemplatesPilotForTests(accounts: readonly string[] | null): void {
  guard('Google templates pilot');
  pilotOverride = accounts;
}

/** Шаблоны Google для аккаунта: переключатель или пилот. Остальные условия проверяет вызывающий. */
export function googleTemplatesEnabledFor(userId: string | null | undefined): boolean {
  if (override ?? GOOGLE_TEMPLATES_ENABLED) return true;
  return Boolean(userId) && (pilotOverride ?? GOOGLE_TEMPLATES_PILOT_ACCOUNTS).includes(userId!);
}

/** Открыто ли хоть кому-то (обход запусков, проверки при старте). */
export function googleTemplatesEnabledForAnyone(): boolean {
  return (
    (override ?? GOOGLE_TEMPLATES_ENABLED) ||
    (pilotOverride ?? GOOGLE_TEMPLATES_PILOT_ACCOUNTS).length > 0
  );
}

// --- письмо клиенту: SQL 0019 ------------------------------------------------------------------

/**
 * «Подтверждение клиенту из Gmail» пишет в журнал `authorized_by = 'template_approval:<id>'`; база
 * принимает это значение только после миграции 0019 (docs/n8n/0019_template_approval.proposal.sql).
 * Пока её нет в migration-list.ts (вносится с согласия владельца и после свежей резервной копии),
 * шаблон Gmail не включается и не отправляет; Календарь работает.
 */
export const TEMPLATE_APPROVAL_MIGRATION_ID = '0019_template_approval';

let approvalOverride: boolean | null = null;

/** Только для тестов: считать 0019 применённой (тест сам применил предложение или журнал в памяти). */
export function setTemplateApprovalReadyForTests(ready: boolean | null): void {
  guard('template approval schema flag');
  approvalOverride = ready;
}

/** Миграция 0019 в списке миграций: письма по шаблону Gmail можно записывать в журнал. */
export function templateApprovalInMigrations(): boolean {
  return (
    approvalOverride ??
    MIGRATIONS.some((migration) => migration.id === TEMPLATE_APPROVAL_MIGRATION_ID)
  );
}

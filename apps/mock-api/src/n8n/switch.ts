/**
 * Шаблоны на n8n (docs/N8N_TEMPLATES.md): «Заявка → Notion» открыт всем после пилота (проверки
 * владельца 7.1–7.11 пройдены 05.12.2026, docs/N8N_PILOT_SESSION.md).
 *
 * Выключить для всех — `false` здесь, PR и выкладка: порядок и что будет с подключениями других
 * владельцев — docs/N8N_TEMPLATES.md, раздел 12. Срочно, без выкладки кода — удалить
 * `NOTION_CLIENT_SECRET` в окружении `ketner-ai` (закрывает раздел и пилоту).
 *
 * Работают только при трёх условиях сразу: переключатель или пилот; таблицы миграции 0018 есть в
 * базе (без них подключение жило бы только в памяти — после перезапуска токен и ссылки на объекты
 * n8n пропали бы, а удаление аккаунта не нашло бы их); настроены n8n (`N8N_BASE_URL`,
 * `N8N_API_KEY`) и приложение Notion. Миграция 0018 вносится в migration-list.ts только с согласия
 * владельца и после свежей резервной копии — до того весь раздел выключен и в production ничего
 * не делает.
 */

import { MIGRATIONS } from '../db/migration-list.js';

export const N8N_TEMPLATES_ENABLED = true;

/**
 * Пилот: аккаунт владельца (тот же, что в пилотах Google Таблиц и Telegram). При открытом разделе
 * ничего не меняет; оставлен, чтобы при выключении для всех на нём можно было проверить исправление.
 */
export const N8N_TEMPLATES_PILOT_ACCOUNTS: readonly string[] = [
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

export const N8N_MIGRATION_ID = '0018_n8n_templates';

let override: boolean | null = null;
let pilotOverride: readonly string[] | null = null;
let schemaOverride: boolean | null = null;

function guard(what: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${what} cannot be changed in production`);
  }
}

/** Только для тестов: включить или выключить для всех; `null` — значение из кода. */
export function setN8nTemplatesForTests(enabled: boolean | null): void {
  guard('n8n templates switch');
  override = enabled;
}

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setN8nTemplatesPilotForTests(accounts: readonly string[] | null): void {
  guard('n8n templates pilot');
  pilotOverride = accounts;
}

/** Только для тестов: считать таблицы 0018 готовыми (тест сам применил предложение). */
export function setN8nSchemaReadyForTests(ready: boolean | null): void {
  guard('n8n schema flag');
  schemaOverride = ready;
}

/** Миграция 0018 в списке миграций (таблицы появятся при запуске). */
export function n8nSchemaInMigrations(): boolean {
  return schemaOverride ?? MIGRATIONS.some((migration) => migration.id === N8N_MIGRATION_ID);
}

/** Шаблоны для аккаунта: переключатель или пилот. Таблицы и настройки проверяет вызывающий. */
export function n8nTemplatesEnabledFor(userId: string | null | undefined): boolean {
  if (override ?? N8N_TEMPLATES_ENABLED) return true;
  return Boolean(userId) && (pilotOverride ?? N8N_TEMPLATES_PILOT_ACCOUNTS).includes(userId!);
}

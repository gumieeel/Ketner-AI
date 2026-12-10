/**
 * Шаблон «Заявка → amoCRM» (docs/N8N_AMOCRM.md, раздел 8): пилот.
 *
 * Открыт аккаунту, только когда всё сразу: переключатель или аккаунт пилота; миграция 0021 в списке
 * миграций (провайдер `amocrm` в `integration_connections`); заданы `AMOCRM_CLIENT_ID` и
 * `AMOCRM_CLIENT_SECRET` (приватная интеграция в аккаунте amoCRM владельца). Остальные условия
 * раздела шаблонов n8n (таблицы 0018, n8n) проверяет вызывающий — как у Notion.
 *
 * Выключить срочно, без выкладки кода — удалить `AMOCRM_CLIENT_SECRET` в окружении `ketner-ai`.
 */

import { MIGRATIONS } from '../db/migration-list.js';

export const AMOCRM_TEMPLATE_ENABLED = false;

/** Пилот: аккаунт владельца (тот же, что в других пилотах). */
export const AMOCRM_PILOT_ACCOUNTS: readonly string[] = ['c4b78d88-6aee-4183-bd19-33a40e9ffece'];

export const AMOCRM_MIGRATION_ID = '0021_amocrm_provider';

let override: boolean | null = null;
let pilotOverride: readonly string[] | null = null;

function guard(what: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${what} cannot be changed in production`);
  }
}

/** Только для тестов: включить или выключить для всех; `null` — значение из кода. */
export function setAmocrmTemplateForTests(enabled: boolean | null): void {
  guard('amoCRM template switch');
  override = enabled;
}

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setAmocrmPilotForTests(accounts: readonly string[] | null): void {
  guard('amoCRM template pilot');
  pilotOverride = accounts;
}

/** Миграция 0021 в списке миграций. */
export function amocrmSchemaInMigrations(): boolean {
  return MIGRATIONS.some((migration) => migration.id === AMOCRM_MIGRATION_ID);
}

/** Шаблон для аккаунта: переключатель или пилот, и 0021 в списке миграций. */
export function amocrmTemplateEnabledFor(userId: string | null | undefined): boolean {
  if (!amocrmSchemaInMigrations()) return false;
  if (override ?? AMOCRM_TEMPLATE_ENABLED) return true;
  return Boolean(userId) && (pilotOverride ?? AMOCRM_PILOT_ACCOUNTS).includes(userId!);
}

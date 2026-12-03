/**
 * Окружение тестов сервера — подключается к каждому файлу тестов (`tsx --import … --test`). Раньше
 * эти значения задавал cross-env в скрипте `test`; его зависимость cross-spawn npm audit считал
 * рабочей (dev-зависимость workspace), а исправленная версия вышла несколько дней назад.
 * Значения задаются всегда, как у cross-env: настоящий .env разработчика тесты не меняет.
 */
process.env.BETTER_AUTH_SECRET = 'test-secret-for-ci-at-least-32-chars-long';
process.env.ADMIN_EMAILS = 'test-admin@example.com';
process.env.VIP_EMAILS = 'test-vip@example.com';

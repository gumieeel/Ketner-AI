/**
 * Окружение тестов сервера — подключается к каждому файлу тестов (`tsx --import … --test`). Раньше
 * эти значения задавал cross-env в скрипте `test`; его зависимость cross-spawn npm audit считал
 * рабочей (dev-зависимость workspace), а исправленная версия вышла несколько дней назад.
 * Значения задаются всегда, как у cross-env: настоящий .env разработчика тесты не меняет.
 */
process.env.BETTER_AUTH_SECRET = 'test-secret-for-ci-at-least-32-chars-long';
process.env.ADMIN_EMAILS = 'test-admin@example.com';
process.env.VIP_EMAILS = 'test-vip@example.com';

/**
 * Тесты никогда не ходят к настоящим моделям и сервисам картинок: ключи провайдеров пустые, даже
 * если они заданы в окружении (облачная среда с ключом набора оценки, .env разработчика). Иначе
 * часть тестов идёт к настоящей модели, тратит деньги и падает по времени. Пустая строка, а не
 * `delete`: так `process.loadEnvFile` (config.ts) не подставит ключ из .env. Тест, которому нужен
 * ключ, задаёт его сам.
 */
for (const name of [
  'OPENROUTER_API_KEY',
  'OPENROUTER_EVAL_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'RUNWARE_API_KEY',
]) {
  process.env[name] = '';
}

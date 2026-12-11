import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * Обрыв соединения сервером: два воспроизведения на postgres.js 3.4.9 (PR #96) и проверка, что
 * 4.x их не повторяет. Обе версии — в одном тесте: 4.x — рабочая зависимость `postgres`, 3.4.9 —
 * dev-зависимость `postgres-v3` (только для этого сравнения).
 *
 * 1. Устаревшая 57P01: запрос оборван `pg_terminate_backend`; в 3.x он получает CONNECTION_CLOSED, а
 *    следующий запрос на новом соединении — ту же FATAL 57P01 ещё раз (со стеком прежнего запроса).
 * 2. Зависание: простаивающее соединение убито в момент отправки запроса; в 3.x следующий запрос
 *    получает ошибку обрыва, а запрос после него не завершается (больше 70 с в опыте #96) или
 *    получает устаревшую 57P01 — зависит от того, как сложится гонка.
 *
 * Оба — на пуле из одного соединения (`max: 1`): так их видно каждый раз. Нужен настоящий Postgres
 * (TEST_DATABASE_URL): в PGlite нечего обрывать.
 */

type Sql = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Array<Record<string, unknown>>>;
  end: (options?: { timeout?: number }) => Promise<void>;
};
type Factory = (url: string, options: Record<string, unknown>) => Sql;

const URL_ = process.env.TEST_DATABASE_URL;
const HANG_MS = 5_000;
/** Попыток поймать гонку «запрос в момент обрыва» у 3.4.9 (см. тест ниже). */
const RACE_ATTEMPTS = 25;

async function load(specifier: string): Promise<Factory> {
  return ((await import(specifier)) as { default: Factory }).default;
}

/** Код исхода запроса: 'ok', код ошибки или 'TIMEOUT' (не завершился за HANG_MS). */
async function outcome(query: Promise<unknown>): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })),
      HANG_MS,
    );
  });
  try {
    await Promise.race([query, timeout]);
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

const client = (postgres: Factory) => postgres(URL_!, { max: 1, onnotice: () => {} });
const pidOf = async (sql: Sql) => Number((await sql`select pg_backend_pid() as pid`)[0]!.pid);

/** Воспроизведение 1: запрос оборван посередине — что получают он и два следующих. */
async function killMidQuery(postgres: Factory, admin: Sql) {
  const sql = client(postgres);
  try {
    const pid = await pidOf(sql);
    const slow = outcome(sql`select pg_sleep(3)`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await admin`select pg_terminate_backend(${pid})`;
    return {
      killed: await slow,
      next1: await outcome(sql`select 1`),
      next2: await outcome(sql`select 1`),
    };
  } finally {
    await sql.end({ timeout: 1 }).catch(() => undefined);
  }
}

/** Воспроизведение 2: простаивающее соединение убито в момент отправки запроса. */
async function killIdleWhileSending(postgres: Factory, admin: Sql) {
  const sql = client(postgres);
  try {
    const pid = await pidOf(sql);
    const [during] = await Promise.all([
      outcome(sql`select 1`),
      admin`select pg_terminate_backend(${pid})`,
    ]);
    return { during, next1: await outcome(sql`select 1`), next2: await outcome(sql`select 1`) };
  } finally {
    await sql.end({ timeout: 1 }).catch(() => undefined);
  }
}

test('postgres.js 3.4.9: оба воспроизведения повторяются', { skip: !URL_ }, async (t) => {
  const postgres = await load('postgres-v3');
  const admin = client(postgres);
  t.after(() => admin.end({ timeout: 1 }));

  const stale = await killMidQuery(postgres, admin);
  assert.deepEqual(stale, { killed: 'CONNECTION_CLOSED', next1: '57P01', next2: 'ok' });

  // Гонка «запрос в момент обрыва»: после обрыва 3.x не приходит в себя и ко второму запросу — он
  // зависает (локально 9 раз из 10) или получает ту же устаревшую 57P01 (так на CI). Под нагрузкой
  // (полный прогон всех тестов) гонка складывается реже: попыток с запасом. Попытка, где гонка не
  // сложилась, — три быстрых запроса; сложилась — выход из цикла, так что запас почти ничего не стоит.
  const attempts = [];
  for (let attempt = 0; attempt < RACE_ATTEMPTS; attempt += 1) {
    const result = await killIdleWhileSending(postgres, admin);
    attempts.push(result);
    if (result.next2 === 'TIMEOUT' || result.next2 === '57P01') break;
  }
  assert.ok(
    attempts.some((item) => item.next2 === 'TIMEOUT' || item.next2 === '57P01'),
    `второй запрос после обрыва ни разу не сбоил: ${JSON.stringify(attempts)}`,
  );
});

test(
  'postgres.js 4.x (рабочая версия): ни устаревшей 57P01, ни зависания',
  { skip: !URL_ },
  async (t) => {
    const postgres = await load('postgres');
    const admin = client(postgres);
    t.after(() => admin.end({ timeout: 1 }));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Оборванный запрос получает настоящую причину; следующий проходит.
      assert.deepEqual(await killMidQuery(postgres, admin), {
        killed: '57P01',
        next1: 'ok',
        next2: 'ok',
      });
      // Запрос сразу после обрыва может получить ошибку обрыва (это честно), но не дольше одного раза
      // и без зависания: второй проходит.
      const reset = await killIdleWhileSending(postgres, admin);
      assert.ok(['ok', '57P01', 'CONNECTION_CLOSED'].includes(reset.next1), JSON.stringify(reset));
      assert.equal(reset.next2, 'ok', JSON.stringify(reset));
      assert.ok(!Object.values(reset).includes('TIMEOUT'), JSON.stringify(reset));
    }
  },
);

#!/usr/bin/env node
/**
 * Первичная настройка внутреннего n8n для Ketner (docs/N8N_RENDER_SETUP.md, шаг 4): владелец n8n и
 * ключ API для `ketner-ai` с узкими правами. Запускается владельцем Ketner в Shell сервиса
 * `ketner-ai` на Render — у n8n нет публичного адреса, а `ketner-ai` видит его по внутренней сети.
 *
 *   node scripts/n8n-bootstrap.mjs                 # адрес n8n из N8N_BASE_URL
 *   node scripts/n8n-bootstrap.mjs --out <файл>    # ключ — в файл (права 600), а не на экран
 *
 * Почта и пароль владельца n8n спрашиваются в терминале (пароль не отображается) или берутся из
 * N8N_OWNER_EMAIL / N8N_OWNER_PASSWORD. Если владелец уже создан, скрипт только входит и создаёт
 * новый ключ. Ключ выводится один раз: его сразу вставляют в Environment `ketner-ai` как
 * N8N_API_KEY. Без новых зависимостей: только node:*.
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * Права ключа Ketner — только то, что вызывает адаптер (apps/mock-api/src/n8n/adapter.ts). Архив
 * процесса в n8n 2.46.6 требует `workflow:delete`. `credential:update` — Ketner перезаписывает
 * access-токен Notion после обновления (refresh-токен держит только Ketner). Нет `workflow:update`:
 * новая версия шаблона — новый процесс. Нет `workflow:execute`, `credential:read`/`list`, прав на пользователей,
 * проекты, переменные и аудит.
 */
export const KETNER_SCOPES = [
  'workflow:create',
  'workflow:read',
  'workflow:delete',
  'workflow:activate',
  'workflow:deactivate',
  'credential:create',
  'credential:update',
  'credential:delete',
  'execution:list',
  'execution:read',
  'execution:delete',
];

/** Срок ключа: год. Ротация — новым запуском скрипта, старый ключ удаляется в n8n. */
export const KEY_LIFETIME_DAYS = 365;

const STARTUP_ATTEMPTS = 30;
const STARTUP_DELAY_MS = 2_000;

export class BootstrapError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BootstrapError';
  }
}

async function call(fetchImpl, baseUrl, method, path, body, cookie) {
  let response;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new BootstrapError(`n8n не отвечает по адресу ${baseUrl}. Проверьте N8N_BASE_URL.`);
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data, headers: response.headers };
}

/**
 * Владелец n8n (если ещё нет), вход, ключ API с правами KETNER_SCOPES. Возвращает ключ и признак,
 * создан ли владелец сейчас. Пароль и ключ в ошибки не попадают.
 */
export async function bootstrapN8n({
  baseUrl,
  email,
  password,
  fetchImpl = fetch,
  now = Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const base = baseUrl.replace(/\/+$/, '');
  // Сразу после запуска n8n уже отвечает на /healthz, а адреса /rest ещё 404 — ждём до минуты.
  let setup;
  for (let attempt = 1; ; attempt += 1) {
    setup = await call(fetchImpl, base, 'POST', '/rest/owner/setup', {
      email,
      firstName: 'Ketner',
      lastName: 'Owner',
      password,
    });
    if (setup.status !== 404 || attempt >= STARTUP_ATTEMPTS) break;
    await sleep(STARTUP_DELAY_MS);
  }
  let ownerCreated = false;
  if (setup.status === 200) ownerCreated = true;
  else if (setup.status !== 400) {
    throw new BootstrapError(
      setup.status === 404
        ? 'n8n запущен, но ещё не готов (или это не n8n). Подождите минуту и запустите снова.'
        : `Создание владельца n8n: ответ ${setup.status}.`,
    );
  }
  // 400 — владелец уже есть (или пароль не подошёл правилам n8n): дальше решает вход.
  const login = await call(fetchImpl, base, 'POST', '/rest/login', {
    emailOrLdapLoginId: email,
    password,
  });
  if (login.status !== 200) {
    throw new BootstrapError(
      setup.status === 400 && login.status === 401
        ? 'Вход в n8n не удался. Если владелец ещё не создан: пароль — от 8 символов, с цифрой и заглавной буквой. Если создан: почта или пароль не те.'
        : `Вход в n8n: ответ ${login.status}.`,
    );
  }
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  if (!cookie) throw new BootstrapError('Вход в n8n: нет сессии в ответе.');
  const created = await call(
    fetchImpl,
    base,
    'POST',
    '/rest/api-keys',
    {
      // n8n требует уникальную метку у пользователя: со временем, чтобы повтор в тот же день прошёл.
      label: `ketner-ai ${new Date(now).toISOString().slice(0, 19).replace('T', ' ')}`,
      expiresAt: Math.floor(now / 1000) + KEY_LIFETIME_DAYS * 24 * 60 * 60,
      scopes: KETNER_SCOPES,
    },
    cookie,
  );
  const apiKey = created.data?.data?.rawApiKey;
  if (created.status !== 200 || typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new BootstrapError(`Создание ключа API n8n: ответ ${created.status}.`);
  }
  return { apiKey, ownerCreated };
}

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Звёздочки вместо символов пароля.
      rl._writeToOutput = (text) => {
        rl.output.write(text.startsWith(question) ? question : '*');
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function main(argv) {
  const outIndex = argv.indexOf('--out');
  const out = outIndex >= 0 ? argv[outIndex + 1] : null;
  const baseUrl = process.env.N8N_BASE_URL?.trim();
  if (!baseUrl || !/^https?:\/\/[^\s/]+\/?$/.test(baseUrl)) {
    throw new BootstrapError(
      'Задайте N8N_BASE_URL — внутренний адрес ketner-n8n, например http://ketner-n8n:5678',
    );
  }
  const email = process.env.N8N_OWNER_EMAIL?.trim() || (await ask('Почта владельца n8n: '));
  const password =
    process.env.N8N_OWNER_PASSWORD || (await ask('Пароль владельца n8n: ', { hidden: true }));
  const { apiKey, ownerCreated } = await bootstrapN8n({ baseUrl, email, password });
  console.log(ownerCreated ? 'Владелец n8n создан.' : 'Владелец n8n уже был, вход выполнен.');
  if (out) {
    writeFileSync(out, `${apiKey}\n`, { mode: 0o600 });
    chmodSync(out, 0o600);
    console.log(`Ключ API записан в ${out}.`);
  } else {
    console.log(
      '\nКлюч API n8n (показывается один раз) — вставьте в Environment ketner-ai как N8N_API_KEY:\n',
    );
    console.log(apiKey);
    console.log('\nОчистите экран Shell после копирования.');
  }
  console.log(`Права ключа: ${KETNER_SCOPES.join(', ')}. Срок: ${KEY_LIFETIME_DAYS} дней.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof BootstrapError ? error.message : 'Неожиданная ошибка.');
    process.exit(1);
  });
}

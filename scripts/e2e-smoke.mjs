#!/usr/bin/env node
/**
 * Сквозной смоук собранного сервера (очередь C, docs/E2E_SMOKE.md): анализ → мастер → запуск бота →
 * сообщение посетителя → заявка → письмо владельцу. Запускается `apps/mock-api/dist/server.js` —
 * тот же файл, что на Render, — отдельным процессом со своей чистой базой. Модели подменены
 * поддельным OpenRouter по HTTP: он отвечает так, как отвечает настоящий, в том числе рассуждениями
 * (`reasoning`) и служебной меткой `[[CONTACT]]`. Так ловятся ошибки, которые тесты из src не
 * видят: файл не попал в dist (#135), сырой ответ провайдера дошёл до клиента (#182).
 *
 * Ничего настоящего: ключи и адреса внешних сервисов пустые (даже если рядом лежит .env), база —
 * новая временная на localhost, письма — в лог процесса.
 *
 * Запуск (после `npm run build`):
 *   E2E_DATABASE_URL=postgresql://postgres:ci@localhost:5432/postgres npm run e2e:smoke
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'apps/mock-api');
const DIST = path.join(APP, 'dist');

/** Несекретные переменные, у которых пустое значение ломает значение по умолчанию (`??`). */
const KEEP_UNSET = new Set([
  'PATH',
  'HOME',
  'NODE_ENV',
  'PGLITE_MODULE',
  'SANDBOX_MODE',
  'BOT_PLATFORM_RUNTIME',
  'CORS_ORIGIN',
  'CORS_EXTRA_ORIGINS',
  'TRUST_PROXY',
  'WEB_APP_URL',
]);

/** Все имена переменных окружения, которые читает собранный сервер. */
export function envNamesIn(dir) {
  const names = new Set();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) {
        const source = readFileSync(full, 'utf8');
        for (const match of source.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g))
          names.add(match[1]);
        for (const match of source.matchAll(/process\.env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g))
          names.add(match[1]);
        for (const match of source.matchAll(/\b\w*[Ee]nv\w*\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g))
          names.add(match[1]);
      }
    }
  };
  walk(dir);
  return names;
}

/**
 * Окружение процесса сервера: каждое имя, которое он читает, задано явно. `process.loadEnvFile`
 * не перезаписывает заданные переменные, поэтому .env разработчика (ключи, DATABASE_URL проекта)
 * сюда не попадает. Файлы хранилищ — во временной папке.
 */
export function smokeEnv(names, data, overrides) {
  const env = { PATH: process.env.PATH ?? '', HOME: data };
  for (const name of names) {
    if (KEEP_UNSET.has(name)) continue;
    if (/_(FILE|PATH)$/.test(name)) env[name] = path.join(data, `${name.toLowerCase()}.data`);
    else if (/_DIR$/.test(name)) env[name] = path.join(data, name.toLowerCase());
    else env[name] = '';
  }
  return { ...env, ...overrides };
}

/** Только локальная база: смоук создаёт и удаляет в ней свою временную базу. */
export function localDatabaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) return null;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)) return null;
  return url;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// ─── Поддельный OpenRouter ───────────────────────────────────────────────────

async function fakeOpenRouter(templates, log) {
  const seen = [];
  // Текст сообщения: строка или блоки (у моделей Anthropic — с cache_control).
  const textOf = (content) =>
    Array.isArray(content)
      ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : String(content ?? '');
  const systemOf = (body) =>
    textOf((body.messages ?? []).find((message) => message.role === 'system')?.content).replace(
      /\s+/g,
      ' ',
    );
  const lastUser = (body) =>
    textOf(
      [...(body.messages ?? [])].reverse().find((message) => message.role === 'user')?.content,
    );
  const answer = (body) => {
    const system = systemOf(body);
    const stage = templates.stageOf(system, body);
    seen.push({ stage, model: body.model, system: system.slice(0, 160) });
    return templates.reply(stage, body, lastUser(body));
  };
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
        log(`[fake-openrouter] ${request.method} ${request.url} — нет такого`);
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      const body = JSON.parse(raw || '{}');
      const { content, reasoning } = answer(body);
      const usage = { prompt_tokens: 900, completion_tokens: 120, cost: 0.0004 };
      if (!body.stream) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { content, reasoning }, finish_reason: 'stop' }],
            usage,
          }),
        );
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (chunk) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      if (reasoning) send({ model: body.model, choices: [{ delta: { reasoning } }] });
      for (const part of content.match(/[\s\S]{1,40}/g) ?? [])
        send({ model: body.model, choices: [{ delta: { content: part } }] });
      send({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage });
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, url: `http://127.0.0.1:${server.address().port}/api/v1` };
}

// ─── Шаги ────────────────────────────────────────────────────────────────────

class SmokeError extends Error {}
const check = (condition, message) => {
  if (!condition) throw new SmokeError(message);
};

async function until(read, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new SmokeError(`не дождались: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function main() {
  check(existsSync(path.join(DIST, 'server.js')), 'нет apps/mock-api/dist: сначала npm run build');
  const dbUrl = localDatabaseUrl(process.env.E2E_DATABASE_URL ?? '');
  check(
    dbUrl,
    'Нужен E2E_DATABASE_URL — Postgres на localhost (например, сервис CI). Чужие адреса не принимаются.',
  );
  const require = createRequire(path.join(APP, 'package.json'));
  const postgresModule = require('postgres');
  const postgres = postgresModule.default ?? postgresModule;
  const dbName = `ketner_e2e_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = postgres(dbUrl.href, { max: 1, onnotice: () => {} });
  const data = mkdtempSync(path.join(tmpdir(), 'ketner-e2e-'));
  const output = [];
  let fake = null;
  let child = null;
  let exited = Promise.resolve();
  let failed = null;
  try {
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const appDb = new URL(dbUrl.href);
    appDb.pathname = `/${dbName}`;
    mkdirSync(path.join(data, 'cwd'));
    const replies = await import(pathToFileURL(path.join(ROOT, 'scripts/e2e-smoke-replies.mjs')));
    fake = await fakeOpenRouter(
      replies.createReplies(
        await import(pathToFileURL(path.join(DIST, 'discovery/templates.js')).href),
      ),
      (line) => output.push(line),
    );
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env = smokeEnv(envNamesIn(DIST), data, {
      NODE_ENV: 'development',
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_URL: appDb.href,
      BETTER_AUTH_SECRET: randomBytes(24).toString('hex'),
      ADMIN_EMAILS: 'e2e-admin@example.test',
      OPENROUTER_API_KEY: 'sk-or-e2e-fake',
      OPENROUTER_BASE_URL: fake.url,
      PUBLIC_APP_URL: base,
    });
    child = spawn(process.execPath, [path.join(DIST, 'server.js')], {
      cwd: path.join(data, 'cwd'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const server = child;
    let stdout = '';
    server.stdout.on('data', (chunk) => {
      stdout += chunk;
      output.push(String(chunk));
    });
    server.stderr.on('data', (chunk) => output.push(String(chunk)));
    exited = new Promise((resolve) => server.once('exit', resolve));
    await until(
      async () => {
        if (server.exitCode !== null) throw new SmokeError(`сервер завершился: ${server.exitCode}`);
        try {
          return (await fetch(`${base}/api/health`)).ok;
        } catch {
          return false;
        }
      },
      'сервер отвечает на /api/health',
      60_000,
    );
    const { runSteps } = await import(
      pathToFileURL(path.join(ROOT, 'scripts/e2e-smoke-steps.mjs'))
    );
    await runSteps({ base, mails: () => stdout, check, until });
    console.log('e2e:smoke — всё прошло.');
  } catch (error) {
    failed = error;
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    fake?.server.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await admin.end();
    rmSync(data, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`e2e:smoke — упало: ${failed instanceof Error ? failed.message : failed}`);
    if (!(failed instanceof SmokeError)) console.error(failed);
    console.error('\nВызовы поддельного OpenRouter:');
    for (const call of fake?.seen ?? [])
      console.error(`  ${call.stage} ${call.model} | ${call.system}`);
    console.error('\nХвост лога сервера:\n' + output.join('').split('\n').slice(-60).join('\n'));
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main().catch((error) => {
    console.error(`e2e:smoke — не запустился: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}

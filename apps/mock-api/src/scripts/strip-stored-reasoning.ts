/**
 * Разовая очистка (PR #182): до исправления рассуждения модели (`<think>…</think>`) сохранялись в
 * ответах бота и уходили клиентам. Скрипт убирает их из уже сохранённого текста, который видит
 * клиент или владелец как ответ бота:
 *
 * - `bot_messages` с `role = 'assistant'` — история разговора у клиента и в кабинете;
 * - `bot_reply_drafts` — черновики режима «Черновик».
 *
 * Чат владельца с Ketner не трогается: там рассуждения свёрнуты и показываются по праву.
 *
 *   npm run strip-stored-reasoning                    проверка: сколько строк и что станет, ничего не меняет
 *   npm run strip-stored-reasoning -- --confirm <N>   очистить; N — «всего строк» из проверки
 *
 * Запускать только после резервной копии базы и явного «да» владельца. `--confirm` с числом из
 * проверки: если с тех пор строк стало другое число, скрипт ничего не меняет. Всё — одной
 * транзакцией. Текст сообщений скрипт не печатает: только число строк и id решений.
 *
 * Ответ, в котором не было ничего, кроме рассуждений (оборвался на них), заменяется текстом, который
 * теперь получает клиент в этом случае («Не получилось ответить…»), и у сообщения ставится
 * `status = 'error'` — как у нового такого ответа.
 */

import { pathToFileURL } from 'node:url';
import { withoutReasoning } from '../builder/bot-prompt.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import { config } from '../config.js';

const FALLBACK = {
  ru: 'Не получилось ответить. Попробуйте ещё раз или оставьте контакт — вам ответят.',
  en: 'Could not answer. Try again or leave your contact and you will get a reply.',
} as const;

/** Строки с рассуждениями: открывающий или закрывающий тег, без учёта регистра. */
const HAS_REASONING = `(content ILIKE '%<think>%' OR content ILIKE '%</think>%')`;

interface Row {
  id: string;
  solution_id: string;
  content: string;
  language: string | null;
}

export interface CleanupPlan {
  messages: Array<{ id: string; content: string; emptied: boolean }>;
  drafts: Array<{ id: string; content: string; emptied: boolean }>;
  solutions: string[];
}

/** Новый текст строки: без рассуждений; пусто — текст «не получилось ответить» на языке бота. */
export function cleanedContent(content: string, language: string | null) {
  const text = withoutReasoning(content).trim();
  if (text) return { content: text, emptied: false };
  return { content: FALLBACK[language === 'en' ? 'en' : 'ru'], emptied: true };
}

// Язык бота — из его текущей версии настроек.
const languageOf = (table: string) => `
  SELECT t.id, t.solution_id, t.content, v.config->>'language' AS language
  FROM ${table} t
  LEFT JOIN solutions s ON s.id = t.solution_id
  LEFT JOIN solution_versions v ON v.solution_id = s.id AND v.number = s.current_version`;

export async function planCleanup(sql: SqlRunner, lock = false): Promise<CleanupPlan> {
  const forUpdate = lock ? ' FOR UPDATE OF t' : '';
  const messages = await sql.query<Row>(
    `${languageOf('bot_messages')} WHERE t.role = 'assistant' AND ${HAS_REASONING.replaceAll('content', 't.content')} ORDER BY t.id${forUpdate}`,
  );
  const drafts = await sql.query<Row>(
    `${languageOf('bot_reply_drafts')} WHERE ${HAS_REASONING.replaceAll('content', 't.content')} ORDER BY t.id${forUpdate}`,
  );
  // Строка, которую очистка не меняет (тег в другом регистре, упоминание в тексте), не трогается.
  const changed = (rows: Row[]) =>
    rows
      .map((row) => ({ row, next: cleanedContent(row.content, row.language) }))
      .filter(({ row, next }) => next.content !== row.content);
  const keptMessages = changed(messages);
  const keptDrafts = changed(drafts);
  const map = (rows: typeof keptMessages) => rows.map(({ row, next }) => ({ id: row.id, ...next }));
  return {
    messages: map(keptMessages),
    drafts: map(keptDrafts),
    solutions: [
      ...new Set([...keptMessages, ...keptDrafts].map(({ row }) => row.solution_id)),
    ].sort(),
  };
}

export const planTotal = (plan: CleanupPlan) => plan.messages.length + plan.drafts.length;

export function formatPlan(plan: CleanupPlan): string {
  const emptied = (rows: CleanupPlan['messages']) => rows.filter((row) => row.emptied).length;
  return [
    `Ответы бота (bot_messages, assistant) с рассуждениями: ${plan.messages.length}; из них только рассуждения (станут «Не получилось ответить…», status = error): ${emptied(plan.messages)}.`,
    `Черновики (bot_reply_drafts) с рассуждениями: ${plan.drafts.length}; из них только рассуждения: ${emptied(plan.drafts)}.`,
    `Решений затронуто: ${plan.solutions.length}${plan.solutions.length ? ` (${plan.solutions.join(', ')})` : ''}.`,
    `Всего строк: ${planTotal(plan)}.`,
  ].join('\n');
}

export type CleanupResult =
  | { applied: false; plan: CleanupPlan; reason: string | null }
  | { applied: true; plan: CleanupPlan };

/**
 * Без `confirm` — только план. С `confirm` — в транзакции: строки блокируются, число сверяется с
 * `confirm`, затем обновляются.
 */
export async function runCleanup(
  sql: SqlRunner & { begin?: <T>(fn: (tx: SqlRunner) => Promise<T>) => Promise<T> },
  confirm: number | null,
): Promise<CleanupResult> {
  if (confirm === null) return { applied: false, plan: await planCleanup(sql), reason: null };
  if (!sql.begin) throw new Error('нужна транзакция');
  return sql.begin(async (tx) => {
    const plan = await planCleanup(tx, true);
    if (planTotal(plan) !== confirm) {
      return {
        applied: false as const,
        plan,
        reason: `строк сейчас ${planTotal(plan)}, а в --confirm ${confirm}: запустите проверку ещё раз`,
      };
    }
    for (const row of plan.messages) {
      await tx.query(
        `UPDATE bot_messages SET content = $2${row.emptied ? `, status = 'error'` : ''} WHERE id = $1`,
        [row.id, row.content],
      );
    }
    for (const row of plan.drafts) {
      await tx.query(`UPDATE bot_reply_drafts SET content = $2, updated_at = now() WHERE id = $1`, [
        row.id,
        row.content,
      ]);
    }
    return { applied: true as const, plan };
  });
}

export function parseConfirm(argv: string[]): number | null | string {
  const index = argv.indexOf('--confirm');
  if (index < 0) return null;
  const value = Number(argv[index + 1]);
  return Number.isInteger(value) && value >= 0
    ? value
    : '--confirm требует число строк из проверки';
}

async function main(): Promise<void> {
  const confirm = parseConfirm(process.argv.slice(2));
  if (typeof confirm === 'string') {
    console.error(`Ошибка: ${confirm}`);
    process.exit(2);
  }
  const url = (config.databaseUrl || process.env.DATABASE_URL || '').trim();
  if (!url.startsWith('postgres://') && !url.startsWith('postgresql://')) {
    console.error('Ошибка: DATABASE_URL не задан или не похож на адрес Postgres.');
    process.exit(2);
  }
  const { default: postgres } = await import('postgres');
  const sql = postgres(url, { max: 1, connect_timeout: 15, onnotice: () => {} });
  const runnerOf = (client: typeof sql): SqlRunner => ({
    query: async <T>(text: string, params?: unknown[]) =>
      (await client.unsafe(text, (params ?? []) as never[])) as unknown as T[],
  });
  try {
    const result = await runCleanup(
      {
        ...runnerOf(sql),
        begin: <T>(fn: (tx: SqlRunner) => Promise<T>) =>
          sql.begin((tx) => fn(runnerOf(tx as unknown as typeof sql))) as Promise<T>,
      },
      confirm,
    );
    console.log(formatPlan(result.plan));
    if (result.applied) console.log('\nГотово: строки очищены.');
    else if (result.reason) {
      console.log(`\nНичего не изменено: ${result.reason}.`);
      process.exitCode = 1;
    } else {
      console.log(
        `\nЭто проверка. После резервной копии и «да» владельца: --confirm ${planTotal(result.plan)}`,
      );
    }
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Только сообщение: без адреса базы и содержимого строк.
    console.error('Ошибка:', error instanceof Error ? error.message : 'неизвестная');
    process.exit(1);
  });
}

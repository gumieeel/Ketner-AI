/**
 * Текст чужого PDF (docs/SKILLS_V4.md, 4.1). Файл разбирает pdf.js в отдельном потоке: с пределом
 * памяти и времени и без переменных окружения сервера. Завис или упал — поток закрыт, сервер цел.
 * По одному файлу сразу: памяти на сервере немного.
 */

import { Worker } from 'node:worker_threads';

export const PDF_BYTES = 10 * 1024 * 1024;
const PDF_PAGES = 20;
/** Обычный счёт — до 3 000 знаков; больше предела — читаем начало и помечаем сумму. */
export const PDF_CHARS = 20_000;
const TIMEOUT_MS = 10_000;
const MEMORY_MB = 160;
const QUEUE = 5;
/** Меньше — в файле только картинка, а текст — случайная подпись. */
const TEXT_MIN = 40;

export type PdfText =
  | { ok: true; text: string; cut: boolean }
  | { ok: false; reason: 'encrypted' | 'unreadable' | 'scan' | 'busy' };

type Parsed = { text: string; cut: boolean } | { error: string };

/**
 * Код потока — строкой: ему не нужна сборка, и он не видит ничего, кроме pdf.js. Исполнение кода из
 * файла выключено (`isEvalSupported`), внешние шрифты не грузятся.
 */
const CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const { lib, data, pages, chars } = workerData;
(async () => {
  const pdfjs = await import(lib);
  const document = await pdfjs.getDocument({
    data, isEvalSupported: false, disableFontFace: true, enableXfa: false, useSystemFonts: false,
    stopAtErrors: false, verbosity: 0,
  }).promise;
  let text = '';
  let number = 1;
  for (; number <= Math.min(document.numPages, pages) && text.length <= chars; number += 1) {
    const page = await document.getPage(number);
    for (const item of (await page.getTextContent()).items) {
      if (typeof item.str === 'string') text += item.str + (item.hasEOL ? '\\n' : '');
      if (text.length > chars) break;
    }
    text += '\\n';
    page.cleanup();
  }
  const cut = number <= document.numPages || text.length > chars + 1;
  parentPort.postMessage({ text: text.slice(0, chars), cut });
})().catch((error) => parentPort.postMessage({ error: String(error && error.name) }));
`;

function parse(content: Uint8Array, timeoutMs: number): Promise<Parsed> {
  return new Promise((resolve) => {
    const worker = new Worker(CODE, {
      eval: true,
      env: {},
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
      workerData: {
        lib: import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'),
        // Копия: память исходного Buffer может быть общей с другими запросами.
        data: Uint8Array.from(content),
        pages: PDF_PAGES,
        chars: PDF_CHARS,
      },
    });
    const finish = (result: Parsed) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);
    worker.once('message', finish);
    worker.once('error', (error: Error) => finish({ error: error.name }));
    worker.once('exit', () => finish({ error: 'exit' }));
  });
}

let tail: Promise<unknown> = Promise.resolve();
let waiting = 0;

export const isPdf = (content: Uint8Array) =>
  Buffer.from(content.subarray(0, 5)).toString('latin1') === '%PDF-';

export async function pdfText(content: Uint8Array, timeoutMs = TIMEOUT_MS): Promise<PdfText> {
  if (!isPdf(content) || content.length > PDF_BYTES) return { ok: false, reason: 'unreadable' };
  if (waiting >= QUEUE) return { ok: false, reason: 'busy' };
  waiting += 1;
  const mine = tail.then(() => parse(content, timeoutMs));
  tail = mine;
  const parsed = await mine.finally(() => (waiting -= 1));
  if ('error' in parsed) {
    const reason = parsed.error === 'PasswordException' ? 'encrypted' : 'unreadable';
    if (reason === 'unreadable') console.warn(`[skills] PDF не прочитан: ${parsed.error}`);
    return { ok: false, reason };
  }
  const text = parsed.text.replace(/[^\S\n]+/gu, ' ').trim();
  return text.length < TEXT_MIN
    ? { ok: false, reason: 'scan' }
    : { ok: true, text, cut: parsed.cut };
}

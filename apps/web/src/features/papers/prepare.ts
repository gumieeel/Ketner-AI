import { loadPdfJs, pageText, type PdfJsLike } from '@/features/study/pdf';
import type { PaperUpload } from './api';

/**
 * Файл владельца → то, что прочитает ИИ. Всё в браузере: фото уменьшаем до 1024 px, из PDF берём текст,
 * а если его нет (скан) — рисуем страницы. Сам файл на сервер не уходит.
 */

const PAPER_PAGES = 5;
const SIDE = 1024;
const FILE_BYTES = 15 * 1024 * 1024;
/** Как на сервере (skills/pdf-text.ts). */
const TEXT_PAGES = 20;
const TEXT_CHARS = 20_000;
/** Меньше — в файле только картинка, а текст — случайная подпись. */
const TEXT_MIN = 40;

export type PaperProblem = 'type' | 'big' | 'open' | 'locked' | 'blank' | 'pages';
export type PreparedPaper =
  { ok: true; upload: PaperUpload } | { ok: false; problem: PaperProblem };

/** Рисование: в тестах его заменяют, у jsdom холста нет. */
export interface PaperTools {
  pdfjs: () => Promise<PdfJsLike>;
  /** Картинка, уменьшенная до `SIDE`, — `data:image/jpeg`. `null` — браузер её не открыл. */
  photo: (file: File) => Promise<string | null>;
  /** Страница PDF картинкой; `null` — на ней ничего не видно. */
  page: (page: PdfPage) => Promise<string | null>;
}

interface PdfPage {
  getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>;
  getViewport?(options: { scale: number }): { width: number; height: number };
  render?(options: { canvas: HTMLCanvasElement; viewport: unknown }): { promise: Promise<void> };
  cleanup(): void;
}

const canvasOf = (width: number, height: number) => {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d')!;
  // Прозрачное в JPEG стало бы чёрным.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, context };
};
const jpeg = (canvas: HTMLCanvasElement) => canvas.toDataURL('image/jpeg', 0.85);

async function photo(file: File): Promise<string | null> {
  const picture = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(
    () => null,
  );
  if (!picture) return null;
  const scale = Math.min(1, SIDE / Math.max(picture.width, picture.height));
  const { canvas, context } = canvasOf(picture.width * scale, picture.height * scale);
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close();
  return jpeg(canvas);
}

/** Одного цвета от края до края: страница пустая или её картинку pdf.js не смог открыть. */
export function isBlank(pixels: Uint8ClampedArray): boolean {
  let min = 255;
  let max = 0;
  for (let at = 0; at < pixels.length; at += 4) {
    const value = pixels[at + 1]!;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return max - min < 32;
}

async function page(source: PdfPage): Promise<string | null> {
  const size = source.getViewport!({ scale: 1 });
  const viewport = source.getViewport!({ scale: SIDE / Math.max(size.width, size.height) });
  const { canvas, context } = canvasOf(viewport.width, viewport.height);
  await source.render!({ canvas, viewport }).promise;
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return isBlank(data) ? null : jpeg(canvas);
}

export const browserTools: PaperTools = { pdfjs: loadPdfJs, photo, page };

async function fromPdf(file: File, tools: PaperTools): Promise<PreparedPaper> {
  const task = (await tools.pdfjs()).getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isEvalSupported: false,
    disableFontFace: true,
    enableXfa: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    const pdf = await task.promise;
    let text = '';
    let number = 1;
    for (; number <= Math.min(pdf.numPages, TEXT_PAGES) && text.length <= TEXT_CHARS; number += 1) {
      const current = await pdf.getPage(number);
      text += `${pageText((await current.getTextContent()).items)}\n`;
      current.cleanup();
    }
    const clean = text.replace(/[^\S\n]+/gu, ' ').trim();
    if (clean.length >= TEXT_MIN) {
      const cut = number <= pdf.numPages || clean.length > TEXT_CHARS;
      return { ok: true, upload: { text: clean.slice(0, TEXT_CHARS), cut } };
    }
    if (pdf.numPages > PAPER_PAGES) return { ok: false, problem: 'pages' };
    const images: string[] = [];
    for (let at = 1; at <= pdf.numPages; at += 1) {
      const image = await tools.page((await pdf.getPage(at)) as PdfPage);
      if (image) images.push(image);
    }
    return images.length > 0 ? { ok: true, upload: { images } } : { ok: false, problem: 'blank' };
  } catch (error) {
    const { name } = (error ?? {}) as { name?: string };
    return { ok: false, problem: name === 'PasswordException' ? 'locked' : 'open' };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

/** Один PDF или до пяти фото одного документа. */
export async function preparePaper(
  files: readonly File[],
  tools: PaperTools = browserTools,
): Promise<PreparedPaper> {
  if (files.some((file) => file.size > FILE_BYTES)) return { ok: false, problem: 'big' };
  const pdf = files.find((file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name));
  if (pdf) {
    return files.length === 1 ? fromPdf(pdf, tools) : { ok: false, problem: 'type' };
  }
  if (files.length > PAPER_PAGES) return { ok: false, problem: 'pages' };
  const images = await Promise.all(files.map((file) => tools.photo(file)));
  const ready = images.filter((image) => image !== null);
  return ready.length > 0 && ready.length === files.length
    ? { ok: true, upload: { images: ready } }
    : { ok: false, problem: 'type' };
}

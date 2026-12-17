/**
 * Мягкая остановка процесса по SIGTERM (Render присылает его при каждом выкладывании и
 * перезапуске и ждёт около 30 секунд, потом SIGKILL).
 *
 * Без обработчика Node выходит сразу и обрывает фоновую работу, начатую уже после ответа на
 * запрос: письмо владельцу об оплате (вебхук Dodo отвечает, не дожидаясь почты), обработку
 * сообщения клиента в канале Telegram или WhatsApp. Здесь: перестаём принимать новые
 * соединения, ждём начатое не дольше `timeoutMs`, выходим с кодом 0.
 *
 * Что не успело за срок — остаётся как было бы без обработчика: письмо, отметка которого уже
 * поставлена, не уйдёт (повтора нет — лучше без письма, чем два).
 */

import type { ProcessLike } from './process-safety.js';

/** Фоновая работа, которую стоит дождаться: `idle()` завершается, когда начатое закончено. */
export interface ShutdownTask {
  name: string;
  idle: () => Promise<void>;
}

export interface GracefulShutdownOptions {
  /** Задачи на момент сигнала (список пополняется после старта, поэтому функция). */
  tasks: () => ShutdownTask[];
  /** Перестать принимать соединения (`server.close`); ждать его не нужно. */
  stopAccepting?: () => void;
  /** Сколько ждать начатую работу; меньше 30 с, которые Render даёт до SIGKILL. */
  timeoutMs?: number;
  proc?: ProcessLike;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}

export const SHUTDOWN_TIMEOUT_MS = 20_000;

/** Ставит обработчик SIGTERM; возвращает его снятие (для тестов). */
export function installGracefulShutdown(options: GracefulShutdownOptions): () => void {
  const proc = options.proc ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? ((message: string) => console.log(message));
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let stopping = false;

  const onSignal = () => {
    // Второй сигнал во время ожидания ничего не ускоряет и не повторяет.
    if (stopping) return;
    stopping = true;
    void stop();
  };

  async function stop(): Promise<void> {
    log('[shutdown] SIGTERM: новые соединения не принимаются, ждём начатую работу');
    try {
      options.stopAccepting?.();
    } catch {
      // Сервер уже закрыт — ждать всё равно есть что.
    }
    const pending = new Set<string>();
    const waits = options.tasks().map(async (task) => {
      pending.add(task.name);
      try {
        await task.idle();
      } catch {
        // Ошибка фоновой работы уже записана её владельцем; остановку она не держит.
      }
      pending.delete(task.name);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.all(waits).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      log(`[shutdown] не дождались за ${timeoutMs} мс: ${[...pending].join(', ')}`);
    } else {
      log('[shutdown] начатая работа завершена');
    }
    exit(0);
  }

  proc.on('SIGTERM', onSignal);
  return () => {
    proc.off('SIGTERM', onSignal);
  };
}

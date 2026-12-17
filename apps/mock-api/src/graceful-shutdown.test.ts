import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { installGracefulShutdown, type ShutdownTask } from './graceful-shutdown.js';
import type { PaymentService } from './payments/service.js';
import { startTestServer } from './testing/server.js';

function harness(tasks: ShutdownTask[], timeoutMs = 1_000) {
  const proc = new EventEmitter();
  const events: string[] = [];
  let exited: (code: number) => void = () => {};
  const exitedWith = new Promise<number>((resolve) => {
    exited = resolve;
  });
  const uninstall = installGracefulShutdown({
    tasks: () => tasks,
    stopAccepting: () => events.push('close'),
    timeoutMs,
    proc,
    exit: (code) => {
      events.push(`exit:${code}`);
      exited(code);
    },
    log: (message) => events.push(message),
  });
  return { proc, events, exitedWith, uninstall };
}

function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

test('SIGTERM: соединения закрываются, начатая работа дожидается, выход с кодом 0', async () => {
  const work = gate();
  let finished = false;
  const t = harness([
    {
      name: 'payments',
      idle: async () => {
        await work.opened;
        finished = true;
      },
    },
  ]);
  t.proc.emit('SIGTERM');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.events[1], 'close');
  assert.ok(!t.events.includes('exit:0'), 'не выходит, пока работа идёт');
  work.open();
  assert.equal(await t.exitedWith, 0);
  assert.ok(finished);
  assert.ok(t.events.includes('[shutdown] начатая работа завершена'));
  t.uninstall();
});

test('SIGTERM: зависшая работа не держит выход дольше срока, в логе — чья', async () => {
  const t = harness(
    [
      { name: 'telegram-channel', idle: async () => {} },
      { name: 'payments', idle: () => new Promise<void>(() => {}) },
    ],
    20,
  );
  t.proc.emit('SIGTERM');
  assert.equal(await t.exitedWith, 0);
  assert.ok(t.events.includes('[shutdown] не дождались за 20 мс: payments'));
  t.uninstall();
});

test('SIGTERM: ошибка фоновой работы не мешает выходу; второй сигнал не повторяет остановку', async () => {
  const t = harness([
    {
      name: 'whatsapp-channel',
      idle: async () => {
        throw new Error('упало');
      },
    },
  ]);
  t.proc.emit('SIGTERM');
  t.proc.emit('SIGTERM');
  assert.equal(await t.exitedWith, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.events.filter((event) => event === 'close').length, 1);
  assert.equal(t.events.filter((event) => event === 'exit:0').length, 1);
  t.uninstall();
  assert.equal(t.proc.listenerCount('SIGTERM'), 0);
});

test('сервер отдаёт свою службу оплаты наружу: server.ts ждёт её письма при остановке', async (t) => {
  const services: PaymentService[] = [];
  const server = await startTestServer(
    {},
    { onPaymentService: (service) => services.push(service) },
  );
  t.after(() => server.close());
  assert.equal(services.length, 1);
  await services[0].idle(); // писем нет — сразу
});

/**
 * Вызовы моделей без обучения на запросах (docs/WHATSAPP_CHANNEL.md, раздел 9a).
 *
 * WhatsApp Business Solution Terms Meta (с 15.01.2026) запрещают использовать данные WhatsApp для
 * обучения моделей, даже обезличенные или агрегированные. Поэтому всё, что агент делает в ответ на
 * сообщение из WhatsApp, идёт внутри `withNoTraining`:
 * - маршрутизатор (ai/providers/routed-provider.ts) не идёт прямым путём к вендору — только OpenRouter;
 * - запрос к OpenRouter несёт `provider.data_collection = 'deny'`: OpenRouter отправляет его только
 *   тем провайдерам моделей, которые не хранят и не используют запросы для обучения. Подходящего
 *   провайдера нет — OpenRouter отвечает ошибкой, шлюз берёт следующую модель цепочки, а если не
 *   ответит ни одна — клиенту уходит «не получилось ответить» и предложение оставить контакт.
 *
 * Область — AsyncLocalStorage: она доходит до провайдера через шлюз, цикл агента и инструменты, ничего
 * не передавая явно, и не задевает параллельные запросы других каналов.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<true>();

/** Выполнить работу так, что любой вызов модели в ней — только без обучения на запросах. */
export function withNoTraining<T>(work: () => Promise<T>): Promise<T> {
  return scope.run(true, work);
}

/** Текущий вызов модели должен идти без обучения на запросах. */
export function noTrainingRequired(): boolean {
  return scope.getStore() === true;
}

/** Поле `provider` тела запроса OpenRouter: только провайдеры без сбора данных. */
export const OPENROUTER_NO_TRAINING = { data_collection: 'deny' } as const;

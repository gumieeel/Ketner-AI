/**
 * Приём заявки с формы сайта (docs/CORE_V3.md, раздел 7). Источник ждёт ответа секунды и повторяет
 * запрос, поэтому: сначала запуски записываются в базу, потом ответ, а шаги идут уже после него.
 *
 * Заявка не теряется: нет работающего сценария — она целиком приходит владельцу сообщением. Не
 * дошло и сообщение — источник получает ошибку и пришлёт заявку ещё раз.
 */

import { createHash } from 'node:crypto';
import type { CounterStore } from '../billing/cost-counters.js';
import { EVENTS } from './catalog.js';
import { formEvent, formFields, guessFieldMap, type FormFields } from './form-fields.js';
import type { FormHook, FormHookStore } from './form-hooks.js';
import { collectFields } from './plan.js';
import type { ScenarioStore } from './store.js';

/** У формы нет номера заявки: одинаковое содержимое в этом окне — повтор. */
export const REPEAT_WINDOW_MS = 10 * 60_000;
/** Пример для пробы хранится только в памяти и недолго: в нём имя и телефон клиента. */
export const SAMPLE_MS = 30 * 60_000;
const MAX_SAMPLES = 1_000;

export interface FormIntakeDeps {
  hooks: () => FormHookStore | null;
  store: () => ScenarioStore | null;
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  /** Выполнить записанные запуски; ошибки обрабатывает исполнитель. */
  kick: (runId: string) => Promise<unknown>;
  /** Заявка владельцу сообщением. `false` — не дошло ни одним каналом. */
  tellOwner: (userId: string, subject: string, text: string) => Promise<boolean>;
  /** Можно ли начать запуск (scenarios/limits.ts); нет функции — можно. */
  allowed?: (userId: string) => Promise<boolean>;
  /** Заявка принята: воронка (skills/deal-sync.ts) заводит сделку. Ответа не ждём. */
  submitted?: (input: {
    userId: string;
    agentId: string;
    key: string;
    previous: string | null;
    event: Record<string, string>;
  }) => Promise<void>;
  now?: () => number;
}

export type IntakeResult =
  | { result: 'accepted'; runs: string[] }
  /** Проверочный запрос конструктора: адрес работает, заявки в нём нет. */
  | { result: 'test' }
  | { result: 'empty' }
  | { result: 'unavailable' };

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 40);

export class FormIntake {
  private readonly samples = new Map<string, { fields: FormFields; at: number }>();

  constructor(private readonly deps: FormIntakeDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Последняя заявка этого адреса — пример для пробы и для проверки полей. */
  sample(hook: FormHook): { fields: FormFields; event: Record<string, string> } | null {
    const found = this.samples.get(hook.id);
    if (!found || this.now() - found.at > SAMPLE_MS) {
      this.samples.delete(hook.id);
      return null;
    }
    return { fields: found.fields, event: formEvent(found.fields, hook.fieldMap) };
  }

  forget(hookId: string): void {
    this.samples.delete(hookId);
  }

  private remember(hookId: string, fields: FormFields) {
    this.samples.delete(hookId);
    this.samples.set(hookId, { fields, at: this.now() });
    for (const [id, item] of this.samples) {
      if (this.samples.size <= MAX_SAMPLES && this.now() - item.at <= SAMPLE_MS) break;
      this.samples.delete(id);
    }
  }

  async receive(hook: FormHook, body: unknown): Promise<IntakeResult> {
    const [hooks, store, claims] = [this.deps.hooks(), this.deps.store(), this.deps.claims()];
    if (!hooks || !store || !claims) return { result: 'unavailable' };
    const fields = formFields(body);
    const names = Object.keys(fields);
    if (names.length === 0) {
      const probe = (body as { test?: unknown } | null)?.test !== undefined;
      return { result: probe ? 'test' : 'empty' };
    }

    const guessed = guessFieldMap(fields);
    const map = Object.keys(hook.fieldMap).length > 0 ? hook.fieldMap : guessed;
    const event = formEvent(fields, map);
    const { key, previous } = this.eventKey(hook, body, fields);

    const matching = await store.matching(hook.userId, hook.agentId, 'form.submitted');
    // Бесплатные действия кончились: сценарий не запускаем, заявка приходит владельцу целиком.
    const allowed = matching.length === 0 || (await this.deps.allowed?.(hook.userId)) !== false;
    let handled = false;
    const runs: string[] = [];
    for (const { scenario, spec } of matching) {
      if (!allowed) {
        for (const seen of [key, previous]) {
          handled ||= seen !== null && (await store.eventSeen(scenario.id, seen));
        }
        continue;
      }
      if (previous && (await store.eventSeen(scenario.id, previous))) continue;
      const run = await store.startRun({
        userId: hook.userId,
        scenarioId: scenario.id,
        scenarioVersion: scenario.activeVersion!,
        mode: 'live',
        eventKey: key,
        data: collectFields(spec, 'event', event),
      });
      if (run) runs.push(run.id);
    }
    const direct = matching.length === 0 || (!allowed && !handled);
    if (direct && !(await this.notify(claims, hook, { key, previous }, event))) {
      return { result: 'unavailable' };
    }
    void this.deps.submitted?.({
      userId: hook.userId,
      agentId: hook.agentId,
      key,
      previous,
      event,
    });
    this.remember(hook.id, fields);
    await hooks.received(hook.id, guessed);
    return { result: 'accepted', runs };
  }

  /** Записанные запуски — после ответа источнику. */
  async process(runs: readonly string[]): Promise<void> {
    for (const run of runs) await this.deps.kick(run);
  }

  private eventKey(hook: FormHook, body: unknown, fields: FormFields) {
    const { tranid } = body as { tranid?: unknown };
    if (typeof tranid === 'string' && tranid) {
      return { key: `form:${hook.id}:${digest(tranid)}`, previous: null };
    }
    const content = digest(JSON.stringify(Object.entries(fields).sort()));
    const slot = Math.floor(this.now() / REPEAT_WINDOW_MS);
    const key = (at: number) => `form:${hook.id}:${content}:${at}`;
    return { key: key(slot), previous: key(slot - 1) };
  }

  private async notify(
    claims: Pick<CounterStore, 'claim' | 'release'>,
    hook: FormHook,
    { key, previous }: { key: string; previous: string | null },
    event: Record<string, string>,
  ): Promise<boolean> {
    const claim = `form-notice:${key}`;
    if (!(await claims.claim(claim))) return true;
    // Повтор на границе окна: о заявке уже сообщили под прежним ключом.
    const before = previous && `form-notice:${previous}`;
    if (before && !(await claims.claim(before))) return true;
    const labels = EVENTS['form.submitted'].fields;
    const text = Object.entries(event)
      .map(([field, value]) => `${labels[field]?.label.ru ?? field}: ${value}`)
      .join('\n');
    const sent = await this.deps
      .tellOwner(hook.userId, 'Новая заявка с сайта', text)
      .catch(() => false);
    if (!sent) await Promise.all([claim, before].map((mark) => mark && claims.release(mark)));
    return sent;
  }
}

/**
 * Сценарии по времени (docs/CORE_V3.md, раздел 2): «Итог дня» и всё, что идёт по часам владельца.
 * Обход раз в минуту берёт те, чей срок наступил. Сначала записывается запуск, потом следующий срок:
 * обрыв между ними второго запуска не даёт — ключ события один на день и час.
 */

import { addDays, businessDayStart, fromWallTime, wallTime } from '../builder/worker/time.js';
import type { ScenarioEvent } from './format.js';
import { collectFields } from './plan.js';
import type { ScenarioRunner } from './runner.js';
import type { ScenarioStore } from './store.js';

/** Сервер не работал дольше — итог дня уже не к месту: ждём следующего срока. */
export const LATE_MS = 3 * 60 * 60_000;
const PER_TICK = 50;

type TimeEvent = Extract<ScenarioEvent, { type: 'time.scheduled' }>;

/** Ближайший срок строго после `after` по часам пояса. */
export function nextFire(event: Pick<TimeEvent, 'at' | 'days'>, after: number, zone: string) {
  const today = wallTime(after, zone);
  const [hour, minute] = event.at.split(':').map(Number) as [number, number];
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = addDays(today, offset);
    const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay() || 7;
    if (!event.days.includes(weekday)) continue;
    // Часа нет (перевод стрелок вперёд) — на час позже.
    const at =
      fromWallTime({ ...day, hour, minute }, zone) ??
      fromWallTime({ ...day, hour: hour + 1, minute }, zone);
    if (at !== null && at > after) return at;
  }
  throw new Error('no days in schedule');
}

/** Числа за сутки владельца до момента срока. */
export interface DayCounts {
  conversations: number;
  leads: number;
  bookings: number;
  waiting: number;
}

export interface ScenarioScheduleDeps {
  store: () => ScenarioStore | null;
  runner: () => Pick<ScenarioRunner, 'kick'> | null;
  enabledFor: (userId: string) => boolean;
  /** Можно ли начать запуск (scenarios/limits.ts). */
  allowed?: (userId: string) => Promise<boolean>;
  timeZoneOf: (userId: string, agentId: string) => Promise<string>;
  counts: (userId: string, agentId: string, from: number, to: number) => Promise<DayCounts>;
  now?: () => number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export class ScenarioSchedule {
  private ticking = false;

  constructor(private readonly deps: ScenarioScheduleDeps) {}

  /** Сколько запусков начато. Сбой одного сценария остальным не мешает. */
  async tick(): Promise<number> {
    const store = this.deps.store();
    if (!store || this.ticking) return 0;
    this.ticking = true;
    let started = 0;
    try {
      for (const due of await store.dueByTime(PER_TICK)) {
        try {
          if (await this.fire(store, due)) started += 1;
        } catch (error) {
          console.error(`[scenarios] ${due.scenario.id} по времени: ${errorName(error)}`);
        }
      }
    } finally {
      this.ticking = false;
    }
    return started;
  }

  private async fire(
    store: ScenarioStore,
    { scenario, spec, fireAt }: Awaited<ReturnType<ScenarioStore['dueByTime']>>[number],
  ): Promise<boolean> {
    if (spec.event.type !== 'time.scheduled') return false;
    const now = (this.deps.now ?? Date.now)();
    const { id, userId, agentId } = scenario;
    const zone = await this.deps.timeZoneOf(userId, agentId);
    let run = null;
    if (fireAt !== null && now - fireAt <= LATE_MS && this.deps.enabledFor(userId)) {
      if ((await this.deps.allowed?.(userId)) !== false) {
        const counts = await this.deps.counts(
          userId,
          agentId,
          businessDayStart(fireAt, zone),
          fireAt,
        );
        run = await store.startRun({
          userId,
          scenarioId: id,
          scenarioVersion: scenario.activeVersion!,
          mode: 'live',
          eventKey: `time:${new Date(fireAt).toISOString().slice(0, 16)}`,
          data: collectFields(spec, 'event', { ...counts }),
        });
      }
    }
    await store.scheduleNext(id, fireAt, nextFire(spec.event, now, zone));
    if (run) await this.deps.runner()?.kick(run.id);
    return run !== null;
  }
}

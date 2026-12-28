/**
 * События помимо разговора и формы (docs/CORE_V3.md, раздел 2): письмо клиента, новая запись, скоро
 * визит. Письмо и запись сообщает тот, кто их сохранил; визиты ищет минутный обход. Ключ события —
 * номер письма или записи, поэтому повтор второго запуска не даёт.
 */

import { formatSlot } from '../builder/worker/slots.js';
import type { Booking } from '../builder/worker/store.js';
import type { MailMessage } from '../mail/mail-store.js';
import type { MailCategory, MailTriage } from '../mail/triage.js';
import type { Language } from '../types.js';
import { collectFields } from './plan.js';
import type { ScenarioRunner } from './runner.js';
import type { ScenarioStore } from './store.js';

/** «Пришло письмо от клиента»: счета, рассылки и личные письма сценарий не запускают. */
const FROM_CUSTOMER: readonly MailCategory[] = ['lead', 'customer'];
const PER_TICK = 50;

export interface BusinessEventsDeps {
  store: () => ScenarioStore | null;
  runner: () => Pick<ScenarioRunner, 'kick'> | null;
  enabledFor: (userId: string) => boolean;
  /** Можно ли начать запуск (scenarios/limits.ts). */
  allowed?: (userId: string) => Promise<boolean>;
  /** Пояс записи этого агента. */
  timeZoneOf: (userId: string, agentId: string) => Promise<string>;
  /** Язык агента: время визита попадёт и в сообщение клиенту. */
  languageOf: (userId: string, agentId: string) => Promise<Language>;
}

type LetterEvent = Pick<
  MailMessage,
  'id' | 'userId' | 'solutionId' | 'fromAddress' | 'fromName' | 'replyTo' | 'subject'
>;
type BookingEvent = Pick<
  Booking,
  | 'id'
  | 'userId'
  | 'solutionId'
  | 'conversationId'
  | 'customerName'
  | 'customerContact'
  | 'serviceName'
  | 'startsAt'
  | 'status'
  | 'rescheduledFrom'
>;
type Matching = Awaited<ReturnType<ScenarioStore['matching']>>[number];

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export class BusinessEvents {
  private ticking = false;

  constructor(private readonly deps: BusinessEventsDeps) {}

  /** Письмо разобрано. Ящик без выбранного агента — сценарии любого агента. Никогда не бросает. */
  async letter(letter: LetterEvent, triage: Pick<MailTriage, 'category' | 'summary'>) {
    if (!FROM_CUSTOMER.includes(triage.category)) return;
    const { id, userId, solutionId, fromAddress, fromName, replyTo, subject } = letter;
    await this.start(userId, solutionId, 'letter.received', {
      eventKey: `letter:${id}`,
      conversationId: null,
      // Заявка с формы сайта приходит с no-reply@: адрес клиента — в «кому ответить».
      event: async () => ({
        name: fromName ?? '',
        contact: replyTo ?? fromAddress,
        subject: subject ?? '',
        summary: triage.summary ?? '',
      }),
    });
  }

  /** Запись подтверждена. Перенос — та же запись, отмена — не запись. Никогда не бросает. */
  async booked(booking: BookingEvent) {
    if (booking.status !== 'confirmed' || booking.rescheduledFrom !== null) return;
    await this.start(booking.userId, booking.solutionId, 'booking.created', {
      eventKey: `booking:${booking.id}`,
      conversationId: booking.conversationId,
      event: () => this.bookingFields(booking),
    });
  }

  /** Владелец отметил, что клиент не пришёл. Никогда не бросает. */
  async missed(booking: BookingEvent) {
    await this.start(booking.userId, booking.solutionId, 'booking.missed', {
      eventKey: `missed:${booking.id}`,
      conversationId: booking.conversationId,
      event: () => this.bookingFields(booking),
    });
  }

  /** Обход: до визита осталось столько часов, сколько в сценарии. Сколько запусков начато. */
  async tick(): Promise<number> {
    const store = this.deps.store();
    if (!store || this.ticking) return 0;
    this.ticking = true;
    let started = 0;
    try {
      for (const { booking, ...item } of await store.upcomingVisits(PER_TICK)) {
        if (!this.deps.enabledFor(booking.userId)) continue;
        try {
          if ((await this.deps.allowed?.(booking.userId)) === false) continue;
          const run = await this.record(store, item, {
            eventKey: `visit:${booking.id}`,
            conversationId: booking.conversationId,
            event: await this.bookingFields(booking),
          });
          if (!run) continue;
          started += 1;
          this.kick([run]);
        } catch (error) {
          console.error(`[scenarios] визит ${booking.id}: ${errorName(error)}`);
        }
      }
    } finally {
      this.ticking = false;
    }
    return started;
  }

  private async bookingFields(
    booking: Omit<BookingEvent, 'id' | 'conversationId' | 'status' | 'rescheduledFrom'>,
  ) {
    const { userId, solutionId } = booking;
    const zone = await this.deps.timeZoneOf(userId, solutionId);
    const language = await this.deps.languageOf(userId, solutionId);
    return {
      name: booking.customerName,
      contact: booking.customerContact ?? '',
      service: booking.serviceName,
      starts_at: formatSlot(Date.parse(booking.startsAt), zone, language),
    };
  }

  private async start(
    userId: string,
    agentId: string | null,
    type: 'letter.received' | 'booking.created' | 'booking.missed',
    source: {
      eventKey: string;
      conversationId: string | null;
      event: () => Promise<Record<string, string>>;
    },
  ): Promise<void> {
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(userId)) return;
    try {
      const matching = await store.matching(userId, agentId, type);
      if (matching.length === 0 || (await this.deps.allowed?.(userId)) === false) return;
      const event = await source.event();
      const runs: string[] = [];
      for (const item of matching) {
        const run = await this.record(store, item, { ...source, event });
        if (run) runs.push(run);
      }
      this.kick(runs);
    } catch (error) {
      console.error(`[scenarios] ${source.eventKey}: ${errorName(error)}`);
    }
  }

  private async record(
    store: ScenarioStore,
    { scenario, spec }: Matching,
    source: { eventKey: string; conversationId: string | null; event: Record<string, string> },
  ): Promise<string | null> {
    const run = await store.startRun({
      userId: scenario.userId,
      scenarioId: scenario.id,
      scenarioVersion: scenario.activeVersion!,
      mode: 'live',
      eventKey: source.eventKey,
      conversationId: source.conversationId,
      data: collectFields(spec, 'event', source.event),
    });
    return run?.id ?? null;
  }

  /** В фоне: разбор почты и разговор с клиентом сценарий не ждут; сбой — продолжит обход. */
  private kick(runs: readonly string[]) {
    void (async () => {
      for (const id of runs) await this.deps.runner()?.kick(id);
    })().catch((error: unknown) => {
      console.error(`[scenarios] запуск отложен до обхода: ${errorName(error)}`);
    });
  }
}

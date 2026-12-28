/**
 * Сценарии в разговоре с клиентом (docs/CORE_V3.md, раздел 2.4): первое сообщение запускает
 * сценарии агента, шаг `ask` даёт агенту список того, что узнать, а ответы клиента возвращаются в
 * запуск. Отвечает клиенту по-прежнему сам агент: сценарий не должен ни задержать, ни сорвать ответ.
 *
 * Спрашивает один сценарий за раз — самый ранний; следующий задаст своё, когда первый узнает всё.
 */

import type { AIGateway } from '../ai/gateway.js';
import type { BotLead } from '../builder/types.js';
import type { TaskCaller } from '../discovery/run-task.js';
import type { Language } from '../types.js';
import { openFields, readAnswers, withAnswers, type AskField, type AskTurn } from './ask.js';
import { phoneDigits, phonesIn } from './chat-links.js';
import { collectFields } from './plan.js';
import type { ScenarioRunner } from './runner.js';
import type { AskingRun, ScenarioStore } from './store.js';

/** Сколько ответ клиенту ждёт первых шагов сценария; не успели — спросим со следующего ответа. */
const START_WAIT_MS = 1_500;

export interface ConversationInput {
  userId: string;
  agentId: string;
  conversationId: string;
}

export interface ScenarioConversationsDeps {
  store: () => ScenarioStore | null;
  runner: () => Pick<ScenarioRunner, 'kick'> | null;
  enabledFor: (userId: string) => boolean;
  /** Можно ли начать запуск (scenarios/limits.ts); нет функции — можно. */
  allowed?: (userId: string) => Promise<boolean>;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  startWaitMs?: number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export class ScenarioConversations {
  /** Разговор → сообщение ждёт разбора: два разбора сразу затёрли бы друг друга. */
  private readonly reading = new Map<string, Promise<void>>();

  constructor(private readonly deps: ScenarioConversationsDeps) {}

  /**
   * Перед ответом агента: первое сообщение — запустить сценарии. Возвращает, что агенту узнать у
   * клиента. Сбой — пусто: клиент получит обычный ответ.
   */
  async before(
    input: ConversationInput & {
      first: boolean;
      text: string;
      channel: string;
      /** Номер, с которого клиент пишет (WhatsApp). */
      phone?: string;
    },
  ): Promise<AskField[]> {
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(input.userId)) return [];
    try {
      if (input.phone) await this.link({ ...input, phone: input.phone });
      if (input.first) {
        const { text, channel } = input;
        const event = { question: text, channel };
        await this.start(store, input, 'chat.started', `chat:${input.conversationId}`, event);
      }
      const run = await store.asking(input.userId, input.agentId, input.conversationId);
      return run ? openFields(run.step, run.data) : [];
    } catch (error) {
      console.error(`[scenarios] разговор ${input.conversationId}: ${errorName(error)}`);
      return [];
    }
  }

  /**
   * Человек оставил заявку на сайте и продолжил в чате. Связываем только по номеру, который
   * подтвердил сам мессенджер: отправитель WhatsApp или «Поделиться номером» в Telegram. Номеру или
   * почте, написанным словами, не верим: назвать чужие может кто угодно, и ответы постороннего ушли
   * бы владельцу как ответы клиента.
   *
   * Берём одну заявку, последнюю; пока о ней спрашиваем, другую к разговору не привязываем.
   */
  async link(input: ConversationInput & { phone: string }): Promise<void> {
    const store = this.deps.store();
    // Один номер цифрами, как его отдаёт мессенджер; любой другой текст — не номер.
    const digits = /^\+?(\d+)$/.exec(input.phone)?.[1];
    const phone = digits ? phoneDigits(`+${digits}`) : null;
    if (!store || !phone || !this.deps.enabledFor(input.userId)) return;
    try {
      const lead = (await store.waitingLeads(input.userId, input.agentId)).find((item) =>
        phonesIn(String(item.data['event.contact'] ?? '')).has(phone),
      );
      if (lead) await store.joinChat(input, lead.eventKey);
    } catch (error) {
      console.error(`[scenarios] разговор ${input.conversationId}: ${errorName(error)}`);
    }
  }

  /** Клиент оставил контакт: сценарии «когда оставили контакт». Никогда не бросает. */
  async lead(
    lead: Pick<BotLead, 'id' | 'ownerId' | 'solutionId' | 'conversationId'> &
      Pick<BotLead, 'name' | 'contact' | 'question'>,
  ): Promise<void> {
    const { ownerId: userId, solutionId: agentId, conversationId, name, contact, question } = lead;
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(userId)) return;
    try {
      const event = { name, contact, question };
      const input = { userId, agentId, conversationId };
      await this.start(store, input, 'lead.created', `lead:${lead.id}`, event);
    } catch (error) {
      console.error(`[scenarios] заявка ${lead.id}: ${errorName(error)}`);
    }
  }

  private async start(
    store: ScenarioStore,
    input: Omit<ConversationInput, 'conversationId'> & { conversationId: string | null },
    type: 'chat.started' | 'lead.created',
    eventKey: string,
    event: Record<string, string>,
  ) {
    const started: string[] = [];
    const matching = await store.matching(input.userId, input.agentId, type);
    if (matching.length === 0 || (await this.deps.allowed?.(input.userId)) === false) return;
    for (const { scenario, spec } of matching) {
      const run = await store.startRun({
        userId: input.userId,
        scenarioId: scenario.id,
        scenarioVersion: scenario.activeVersion!,
        mode: 'live',
        eventKey,
        conversationId: input.conversationId,
        data: collectFields(spec, 'event', event),
      });
      if (run) started.push(run.id);
    }
    const runner = this.deps.runner();
    if (started.length === 0 || !runner) return;
    let timer: NodeJS.Timeout | undefined;
    const steps = (async () => {
      for (const id of started) await runner.kick(id);
    })().catch((error: unknown) => {
      // Запуск в базе: его продолжит минутный обход.
      console.error(`[scenarios] ${eventKey}: ${errorName(error)}`);
    });
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.startWaitMs ?? START_WAIT_MS);
    });
    await Promise.race([steps, late]).finally(() => clearTimeout(timer));
  }

  /** После ответа агента, в фоне: что клиент уже сказал. Никогда не бросает. */
  async after(
    input: ConversationInput & { language: Language; turns: readonly AskTurn[] },
  ): Promise<void> {
    if (!this.deps.enabledFor(input.userId)) return;
    const previous = this.reading.get(input.conversationId) ?? Promise.resolve();
    const reading = previous
      .then(() => this.read(input))
      .catch((error: unknown) => {
        console.error(`[scenarios] разговор ${input.conversationId}: ${errorName(error)}`);
      });
    this.reading.set(input.conversationId, reading);
    await reading;
    if (this.reading.get(input.conversationId) === reading) {
      this.reading.delete(input.conversationId);
    }
  }

  private async read(
    input: ConversationInput & { language: Language; turns: readonly AskTurn[] },
  ): Promise<void> {
    const store = this.deps.store();
    const caller = this.deps.callerOf(input.userId);
    if (!store || !caller) return;
    const run: AskingRun | null = await store.asking(
      input.userId,
      input.agentId,
      input.conversationId,
    );
    if (!run) return;
    const fields = openFields(run.step, run.data);
    const { answers, code } = await readAnswers({
      gateway: this.deps.gateway,
      caller,
      taskId: run.id,
      language: input.language,
      fields,
      turns: input.turns,
    });
    if (!answers) {
      console.warn(`[scenarios] ${run.id}: ответ клиента не разобран (${code})`);
      return;
    }
    if (Object.keys(answers.values).length + answers.refused.length === 0) return;
    // Пока модель читала, другой экземпляр сервера мог сохранить свой ответ: дополняем его.
    let now: AskingRun | null = run;
    for (let tries = 0; now?.id === run.id && now.step.key === run.step.key && tries < 3; tries++) {
      const data = withAnswers(run.step, now.data, answers);
      const complete = openFields(run.step, data).length === 0;
      if (await store.answered(run.id, now.data, data, complete)) {
        if (complete) await this.deps.runner()?.kick(run.id);
        return;
      }
      now = await store.asking(input.userId, input.agentId, input.conversationId);
    }
  }
}

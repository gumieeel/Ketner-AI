/**
 * Разбор очереди писем (docs/PRODUCT_V2.md, 2.5, шаг 2a-4): `ketner-mini` — категория, суть, задачи,
 * суммы; `ketner-pro` — черновик, если нужен ответ. Ничего не отправляет: черновик ждёт владельца.
 *
 * - **Обращение тарифа** — письмо, разобранное моделью: строка `done` в базе и есть счётчик
 *   (`MailStore.countTriaged`), поэтому засчитать письмо дважды или потерять обращение нельзя.
 *   Рассылки по заголовкам и несбывшийся разбор не считаются.
 * - **Тарифа нет или обращения кончились** — письмо остаётся во «Входящих» без разбора (`failed`):
 *   модель не вызывается, очередь не копится.
 * - **Дневной предел расходов** — письма ждут следующего дня в очереди.
 * - **Сбой модели** — повтор через 1, 5 и 30 минут, потом письмо без разбора. Попытки помнит процесс:
 *   после перезапуска счёт начнётся заново.
 */

import type { AIGateway } from '../ai/gateway.js';
import { COST_CEILING_CODE, type CostBlock } from '../billing/cost-guard.js';
import { decide, tierEnforced, type TierDecision, type TierUsage } from '../billing/tier-usage.js';
import type { BuilderStore } from '../builder/store.js';
import { isToolConfig } from '../builder/types.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { knowledgeWithFacts, type FactSourceOf } from '../knowledge/facts.js';
import type { Language } from '../types.js';
import { draftReply, type DraftBusiness } from './draft-reply.js';
import type { MailMessage, MailStore } from './mail-store.js';
import type { MailStyle } from './style.js';
import { triageLetter, type Letter, type MailTriage } from './triage.js';

export const MAIL_WORKER_MS = 60_000;
const LETTERS_PER_SWEEP = 500;
const LETTERS_PER_ACCOUNT = 10;
const PARALLEL = 4;
const MINUTE = 60_000;
/** Пауза после неудачной попытки; попытки кончились — письмо остаётся без разбора. */
const RETRY_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE];
/** Модель дважды ответила не по схеме: ещё одна попытка, не больше — каждая стоит денег. */
const INVALID_RETRIES = 1;

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

type Agents = Pick<BuilderStore, 'getSolution' | 'listSolutions' | 'getVersion'>;

export interface MailWorkerDeps {
  store: () => MailStore | null;
  solutions: () => Agents | null;
  gateway: Pick<AIGateway, 'stream'>;
  owner: (userId: string) => TaskCaller | null;
  /** Как владелец пишет письма — для черновика (mail/style.ts). */
  styleOf?: (userId: string) => MailStyle | null;
  /** Факты, подтверждённые владельцем (knowledge/facts.ts). */
  facts?: FactSourceOf;
  tierUsage: Pick<TierUsage, 'decision' | 'noteCounted'>;
  costCheck: (userId: string) => CostBlock | null;
  enabled: () => boolean;
  /** Почта открыта этому владельцу (mail/switch.ts). */
  allowed?: (userId: string) => boolean;
  /** Предупреждения владельцу об объёме тарифа и о пределе расходов: раз за период. */
  tierAlert?: (userId: string, decision: TierDecision) => Promise<unknown>;
  costAlert?: (block: CostBlock) => Promise<unknown>;
  /** Письмо разобрано: сценарии «пришло письмо от клиента» (scenarios/business-events.ts). */
  onTriaged?: (message: MailMessage, triage: MailTriage) => Promise<void>;
  now?: () => number;
}

type Business = DraftBusiness & { language: Language };

/** Данных бизнеса нет: черновик ничего о нём не утверждает. */
const NO_BUSINESS: Business = { name: '', purpose: '', knowledge: '', language: 'ru' };

/** Письмо из базы: заголовки при чтении ящика уже проверены, нужен только адрес ответа. */
const toLetter = (message: MailMessage, text: string): Letter => ({
  fromAddress: message.fromAddress,
  fromName: message.fromName,
  subject: message.subject,
  text,
  headers: message.replyTo ? { 'reply-to': message.replyTo } : {},
  receivedAt: message.receivedAt,
});

/**
 * Чьими данными отвечать: агент, которого владелец выбрал для ящика; он выключен — ничьими. Не выбран — единственный
 * включённый агент для клиентов; их несколько — ничьими, иначе в письмо попали бы цены другого бизнеса.
 */
export async function businessOf(
  store: Agents,
  userId: string,
  chosen: string | null,
  factsOf?: FactSourceOf,
): Promise<Business> {
  const agents = chosen
    ? [await store.getSolution(userId, chosen)].filter((item) => item?.status === 'active')
    : (await store.listSolutions(userId)).filter(
        (item) => item.type === 'customer_bot' && item.status === 'active' && item.activeVersion,
      );
  const [agent] = agents;
  if (!agent?.activeVersion || agent.type !== 'customer_bot' || agents.length > 1) {
    return NO_BUSINESS;
  }
  const version = await store.getVersion(userId, agent.id, agent.activeVersion);
  if (!version || isToolConfig(version.config)) return NO_BUSINESS;
  const { name, purpose, language } = version.config;
  const facts = (await factsOf?.(userId, agent.id)) ?? [];
  const knowledge = knowledgeWithFacts(version.config.knowledge, facts, language);
  return { name: name || agent.name, purpose, knowledge, language };
}

export class MailWorker {
  private running = false;
  private attempts = new Map<string, { failed: number; invalid: number; nextAt: number }>();

  constructor(private readonly deps: MailWorkerDeps) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  async sweep(): Promise<void> {
    const store = this.deps.store();
    if (!store || !this.deps.enabled() || this.running) return;
    this.running = true;
    try {
      const queue = await store.queued(LETTERS_PER_SWEEP, LETTERS_PER_ACCOUNT);
      const waiting = new Set(queue.map((message) => message.id));
      for (const id of this.attempts.keys()) if (!waiting.has(id)) this.attempts.delete(id);
      // Письма одного владельца — по очереди: предел тарифа проверяется перед каждым.
      const byUser = new Map<string, MailMessage[]>();
      for (const message of queue) {
        if (this.deps.allowed?.(message.userId) === false) continue;
        byUser.set(message.userId, [...(byUser.get(message.userId) ?? []), message]);
      }
      const users = [...byUser];
      const worker = async () => {
        for (let next = users.shift(); next; next = users.shift()) {
          await this.user(store, next[0], next[1]).catch((error: unknown) => {
            console.warn(`[mail] письма не разобраны: ${errorName(error)}`);
          });
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
    } finally {
      this.running = false;
    }
  }

  private async user(store: MailStore, userId: string, messages: MailMessage[]) {
    const caller = this.deps.owner(userId);
    if (!caller) return;
    const businesses = new Map<string | null, Business>();
    for (const message of messages) {
      const attempt = this.attempts.get(message.id);
      if (attempt && attempt.nextAt > this.now()) continue;
      const block = this.deps.costCheck(userId);
      if (block) {
        if (block.scope === 'account') this.alert(this.deps.costAlert?.(block));
        return;
      }
      const decision = await this.deps.tierUsage.decision(userId);
      const limited = tierEnforced() && decision.action !== 'answer';
      if (limited || message.text === null) {
        if (limited && decision.action === 'leads_only') this.tierAlert(userId, decision);
        await store.fail(message.id);
        continue;
      }
      const { solutionId } = message;
      let business = businesses.get(solutionId);
      if (!business) {
        const solutions = this.deps.solutions();
        business = solutions
          ? await businessOf(solutions, userId, solutionId, this.deps.facts)
          : NO_BUSINESS;
        businesses.set(solutionId, business);
      }
      const code = await this.letter(store, caller, business, message, message.text, decision);
      if (code === COST_CEILING_CODE) return;
      if (code) await this.retry(store, message.id, code);
    }
  }

  /** `null` — разобрано; иначе код сбоя модели. */
  private async letter(
    store: MailStore,
    caller: TaskCaller,
    business: Business,
    message: MailMessage,
    text: string,
    decision: TierDecision,
  ): Promise<string | null> {
    const common = {
      gateway: this.deps.gateway,
      caller,
      taskId: message.id,
      language: business.language,
      business,
      letter: toLetter(message, text),
    };
    const result = await triageLetter({ ...common, headersChecked: true }).catch(
      (error: unknown) => ({ ok: false as const, code: errorName(error) }),
    );
    if (!result.ok) return result.code;
    // Черновик не вышел — письмо всё равно разобрано: заявка важнее черновика.
    const style = this.deps.styleOf?.(message.userId) ?? null;
    const { draft } = await draftReply({ ...common, triage: result.triage, style }).catch(() => ({
      draft: null,
    }));
    if (!(await store.finish(message.id, result.triage, draft))) return null;
    this.deps.tierUsage.noteCounted(message.userId);
    await this.deps.onTriaged?.(message, result.triage);
    if (tierEnforced() && decision.tier) {
      this.tierAlert(message.userId, decide(decision.tier, decision.used + 1, decision.periodEnd));
    }
    return null;
  }

  private async retry(store: MailStore, id: string, code: string) {
    const attempt = this.attempts.get(id) ?? { failed: 0, invalid: 0, nextAt: 0 };
    const pause = RETRY_MS[attempt.failed];
    attempt.failed += 1;
    if (code === 'model_output_invalid') attempt.invalid += 1;
    if (pause === undefined || attempt.invalid > INVALID_RETRIES) {
      console.warn(`[mail] письмо ${id} осталось без разбора: ${code}`);
      this.attempts.delete(id);
      await store.fail(id);
      return;
    }
    attempt.nextAt = this.now() + pause;
    this.attempts.set(id, attempt);
  }

  private tierAlert(userId: string, decision: TierDecision) {
    this.alert(this.deps.tierAlert?.(userId, decision));
  }

  private alert(sending: Promise<unknown> | undefined) {
    void sending?.catch((error: unknown) => {
      console.error(`[mail] предупреждение владельцу не отправлено: ${errorName(error)}`);
    });
  }
}

let timer: NodeJS.Timeout | null = null;

/** Раз в минуту, один на процесс. */
export function startMailWorker(
  worker: () => MailWorker | null,
  intervalMs = MAIL_WORKER_MS,
): void {
  if (timer) return;
  timer = setInterval(() => {
    void worker()
      ?.sweep()
      .catch((error: unknown) => {
        console.error(`[mail] разбор очереди упал: ${errorName(error)}`);
      });
  }, intervalMs);
  timer.unref();
}

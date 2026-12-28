/**
 * Сообщение клиенту о визите (docs/CORE_V3.md, раздел 2.4): «если человек не пришёл — напиши ему».
 * Текст пишет ИИ до вопроса владельцу: владелец одобряет сами слова, а не намерение. После «Да» он
 * уходит туда, где клиент записывался. Мессенджер не даёт написать первым (сайт, WhatsApp позже
 * суток) — владелец получает готовый текст с кнопками, как на заявку с сайта (`lead.reply`).
 */

import type { BotConversation } from '../builder/types.js';
import type { Booking } from '../builder/worker/store.js';
import { clip } from '../mail/letter-text.js';
import { AI_REPLIES_PER_DAY, type ReplyDeps } from './actions.js';
import type { ActionContext, ActionHandler } from './runner.js';
import type { ScenarioRun, ScenarioStore } from './store.js';

export interface VisitMessageDeps {
  booking: (agentId: string, id: string) => Promise<Booking | null>;
  conversation: (agentId: string, id: string) => Promise<BotConversation | null>;
  /** `can_send` или почему нельзя; ничего не отправляет. */
  reach: (booking: Booking) => Promise<string>;
  /** `sent` или почему не ушло. */
  write: (booking: Booking, text: string) => Promise<string>;
}

/** Клиент просил не писать или чат исключён: не пишем и владельцу текст не готовим. */
export const SILENT: ReadonlySet<string> = new Set(['stopped', 'ignored', 'blocked']);
/** Точно не отправлено; остальные коды — исход неизвестен. */
export const NOT_SENT: ReadonlySet<string> = new Set([
  ...SILENT,
  'outside_window',
  'owner_sends',
  'no_channel',
  'no_conversation',
  'no_rights',
  'no_token',
  'web',
  'too_many_requests',
]);

/** Ключ события — номер записи (scenarios/business-events.ts). */
const bookingId = (run: Pick<ScenarioRun, 'eventKey'>) =>
  /^(?:booking|visit|missed):(.+)$/.exec(run.eventKey)?.[1] ?? null;

export function visitMessage(
  deps: VisitMessageDeps & Pick<ReplyDeps, 'composeReply'>,
  store: () => Pick<ScenarioStore, 'repliesToday' | 'writtenRecently'> | null,
  now: () => number = Date.now,
): ActionHandler<'visit.message'> {
  type Context = Pick<ActionContext, 'run' | 'scenario'>;

  /** Запись, о которой ещё есть смысл писать: её могли отменить, перенести или снять отметку. */
  const current = async ({ run, scenario }: Context, missed: boolean): Promise<Booking | null> => {
    const id = bookingId(run);
    const visit = id ? await deps.booking(scenario.agentId, id) : null;
    if (visit?.userId !== run.userId || visit.status !== 'confirmed') return null;
    const fits = missed ? visit.visitOutcome === 'no_show' : Date.parse(visit.startsAt) > now();
    return fits ? visit : null;
  };

  /** Одному человеку о пропуске пишем раз в неделю — и сценарием, и командой «напиши всем». */
  const already = async (visit: Booking, except: string | null): Promise<boolean> => {
    const conversation = visit.conversationId
      ? await deps.conversation(visit.solutionId, visit.conversationId)
      : null;
    if (!conversation) return false;
    const { userId, solutionId } = visit;
    return (
      (await store()?.writtenRecently(userId, solutionId, conversation.visitorId, except)) === true
    );
  };

  return {
    details: (step) => ({ event: step.visit.event }),
    async prepare(step, { run, scenario, language, trial }) {
      // В пробе клиента нет: владелец увидит текст у себя.
      if (trial) return 'owner_sends';
      const { event } = step.visit;
      const missed = event === 'booking.missed';
      const visit = await current({ run, scenario }, missed);
      const known = { event, ...(step.lead.name ? { to: clip(step.lead.name, 100) } : {}) };
      if (!visit) return { ...known, blocked: 'outdated' };
      const reach = await deps.reach(visit);
      if (SILENT.has(reach)) return { ...known, blocked: 'stopped' };
      if (missed && (await already(visit, null))) return { ...known, blocked: 'written_recently' };
      if (reach !== 'can_send') return 'owner_sends';
      const { text, ai } = await deps.composeReply({
        userId: run.userId,
        agentId: scenario.agentId,
        taskId: `${run.id}:${step.key}`,
        write: step.write,
        lead: step.lead,
        visit: step.visit,
        language,
        allowModel: ((await store()?.repliesToday(run.userId)) ?? 0) < AI_REPLIES_PER_DAY,
      });
      return { ...known, text, ai };
    },
    async perform(step, { run, scenario, action }) {
      const { text, blocked } = action.details;
      if (typeof text !== 'string') {
        return { status: 'failed', errorCode: typeof blocked === 'string' ? blocked : 'no_text' };
      }
      // Пока владелец думал, всё могло измениться.
      const missed = step.visit.event === 'booking.missed';
      const visit = await current({ run, scenario }, missed);
      if (!visit) return { status: 'failed', errorCode: 'outdated' };
      if (missed && (await already(visit, action.id))) {
        return { status: 'failed', errorCode: 'written_recently' };
      }
      const result = await deps.write(visit, text);
      if (result === 'sent') return { status: 'done', counted: true };
      return {
        status: NOT_SENT.has(result) ? 'failed' : 'unknown',
        errorCode: /^[a-z0-9_]{1,40}$/.test(result) ? result : 'error',
      };
    },
    // Дошло ли, узнать нельзя, а второе такое же сообщение клиенту хуже пропавшего.
    check: async () => null,
  };
}

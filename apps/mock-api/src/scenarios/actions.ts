/**
 * Обработчики действий исполнителя (docs/CORE_V3.md, разделы 2.4, 3.2 и 6): строка в таблице
 * владельца и уведомление владельцу. Остальные действия добавляются сюда же.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import type { SheetsDelivery } from '../google/delivery.js';
import { sendOwnerNotice, type OwnerNoticeDeps } from '../google/delivery-runtime.js';
import {
  hasScenarioRow,
  removeScenarioRow,
  scenarioTabUrl,
  writeScenarioRow,
  type SheetCell,
} from '../google/scenario-sheet.js';
import { GoogleSheetsError } from '../google/sheets.js';
import { clip } from '../mail/letter-text.js';
import type { Language } from '../types.js';
import {
  createBitrix24DealHandler,
  undoBitrix24Deal,
  type Bitrix24DealDeps,
} from './bitrix24-deal.js';
import { createDealHandler, undoDeal, type DealDeps } from './crm-deal.js';
import { chatLinks, type ChatLink } from './chat-links.js';
import type { StepReader } from './decide.js';
import { noticeHtml, type LeadFields, type NoticeLine, type VisitFacts } from './plan.js';
import type { ActionHandler, ActionHandlers, HandlerResult } from './runner.js';
import type { ActionOutcome, AiAction, ScenarioStore } from './store.js';
import { visitMessage, type VisitMessageDeps } from './visit-message.js';

/** Сколько можно убрать строку (раздел 6). */
export const ROW_UNDO_MS = 30 * 24 * 60 * 60_000;

/** Готовых ответов моделью на аккаунт за сутки; дальше — шаблон: форму сайта может завалить любой. */
export const AI_REPLIES_PER_DAY = 100;

export interface ReplyDeps {
  /** Всегда возвращает текст: не вышло у модели или `allowModel: false` — шаблон. */
  composeReply: (input: {
    userId: string;
    agentId: string;
    taskId: string;
    write: string;
    lead: LeadFields;
    /** Сообщение о визите, а не ответ на заявку с сайта. */
    visit?: VisitFacts | undefined;
    language: Language;
    allowModel: boolean;
  }) => Promise<ReadyReply>;
  /** Сообщение владельцу с кнопками-ссылками; не ушло — исключение. */
  sendWithLinks: (
    userId: string,
    html: string,
    buttons: ReadonlyArray<{ text: string; url: string }>,
  ) => Promise<unknown>;
}

export interface CrmDeps {
  amocrm: DealDeps;
  bitrix24: Bitrix24DealDeps;
}

export interface ScenarioActionDeps {
  sheets: Pick<SheetsDelivery, 'withSheet'>;
  notice: OwnerNoticeDeps;
  /** Сделки в CRM владельца; нет — шаг не поддерживается. */
  crm?: CrmDeps;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function sheetRow(deps: ScenarioActionDeps): ActionHandler<'sheet.append_row'> {
  const tab = (sheet: { accessToken: string; spreadsheetId: string }, scenarioId: string) => ({
    ...sheet,
    scenarioId,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const done = (spreadsheetId: string, scenarioId: string): ActionOutcome => ({
    status: 'done',
    targetUrl: scenarioTabUrl(spreadsheetId, scenarioId),
    // Отменяется строка в той таблице, куда записана, даже если владелец потом выбрал другую.
    targetRef: spreadsheetId,
    undo: {
      kind: 'full',
      until: new Date((deps.now?.() ?? Date.now()) + ROW_UNDO_MS).toISOString(),
    },
  });
  return {
    details: (step) => ({ columns: step.columns, cells: step.cells }),
    async perform(step, { run, scenario, action, trial }) {
      const result = await deps.sheets.withSheet(run.userId, async (sheet) => ({
        id: sheet.spreadsheetId,
        outcome: await writeScenarioRow(tab(sheet, scenario.id), {
          title: scenario.name,
          columns: step.columns,
          cells: step.cells,
          trial,
          id: action.id,
        }),
      }));
      if (!result.ok) {
        return { status: result.retry ? 'later' : 'failed', errorCode: result.code };
      }
      const { id, outcome } = result.value;
      if (outcome !== 'unknown') return { ...done(id, scenario.id), counted: true };
      // Ответа не было: по id действия видно, появилась ли строка.
      const found = await this.check(step, { run, scenario, action, trial, language: 'ru' });
      if (found === 'not_done') return { status: 'later', errorCode: 'not_written' };
      return found ? { ...found, counted: true } : { status: 'unknown', errorCode: 'no_answer' };
    },
    async check(_step, { run, scenario, action }) {
      const result = await deps.sheets.withSheet(run.userId, async (sheet) => ({
        id: sheet.spreadsheetId,
        found: await hasScenarioRow(tab(sheet, scenario.id), action.id),
      }));
      if (!result.ok) return null;
      return result.value.found ? done(result.value.id, scenario.id) : 'not_done';
    },
  };
}

/** Уведомление обычным текстом — для письма. */
function noticeText(lines: readonly NoticeLine[], language: Language): string {
  return lines
    .map(
      ({ label, value }) => `${label}: ${value ?? (language === 'en' ? 'unknown' : 'не узнали')}`,
    )
    .join('\n');
}

export interface ReadyReply {
  /** Готовый текст; `ai` — писала модель, иначе шаблон без фактов. */
  text: string;
  ai: boolean;
}

const APP_NAMES = { whatsapp: 'WhatsApp', telegram: 'Telegram' } as const;

const limitedNote = (language: Language) =>
  language === 'en'
    ? `AI has already written ${AI_REPLIES_PER_DAY} replies today, so this one is a template.`
    : `За сутки ИИ написал уже ${AI_REPLIES_PER_DAY} ответов, поэтому здесь шаблон.`;

const visitLine = (visit: VisitFacts | undefined) =>
  [visit?.service, visit?.startsAt].filter(Boolean).join(', ') || null;

/** Заявка и готовый текст для Telegram; текст копируется нажатием. Чужое экранировано. */
export function readyReplyHtml(
  name: string,
  lead: LeadFields,
  reply: ReadyReply,
  links: readonly ChatLink[],
  language: Language,
  buttons: boolean,
  limited = false,
  visit?: VisitFacts,
): string {
  const ru = language === 'ru';
  // Кнопки не прошли: ссылки в тексте — только номер, без вставленного ответа.
  const open = links
    .map(({ app, url }) => `<a href="${escapeHtml(url.split('?')[0]!)}">${APP_NAMES[app]}</a>`)
    .join(' · ');
  let hint = ru
    ? 'Номера телефона нет: скопируйте текст нажатием.'
    : 'There is no phone number: tap the text to copy it.';
  if (links.length > 0) {
    hint = buttons
      ? ru
        ? 'Кнопка откроет чат с клиентом, текст уже вставлен. Отправляете вы.'
        : 'The button opens a chat with the text filled in. You send it.'
      : ru
        ? `Скопируйте текст нажатием и откройте чат: ${open}`
        : `Tap the text to copy it and open the chat: ${open}`;
  }
  const line = (label: string, value: string | null) =>
    value === null ? [] : [`${label}: ${escapeHtml(clip(value, 600))}`];
  return [
    `<b>${escapeHtml(name)}</b>`,
    ...line(ru ? 'Имя' : 'Name', lead.name),
    ...line(ru ? 'Контакт' : 'Contact', lead.contact),
    ...line(ru ? 'Визит' : 'Visit', visitLine(visit)),
    ...line(ru ? 'Вопрос' : 'Question', lead.question),
    '',
    ru ? 'Готовый ответ:' : 'Ready reply:',
    `<code>${escapeHtml(reply.text)}</code>`,
    '',
    hint,
    ...(limited ? ['', limitedNote(language)] : []),
  ].join('\n');
}

function leadReply(
  deps: ScenarioActionDeps & ReplyDeps,
  store: () => Pick<ScenarioStore, 'noteAction' | 'repliesToday'> | null,
): ActionHandler<'lead.reply'> {
  return {
    details: (step) => ({ write: step.write }),
    async perform(step, { run, scenario, action, trial, language }) {
      // Текст уже был готов, а отправить не вышло: второй раз модель не спрашиваем.
      const saved = action.details.text;
      // Своё действие уже в журнале: одновременные заявки предел не обходят.
      const limited =
        typeof saved === 'string'
          ? action.details.limited === true
          : ((await store()?.repliesToday(run.userId)) ?? 0) > AI_REPLIES_PER_DAY;
      const reply: ReadyReply =
        typeof saved === 'string'
          ? { text: saved, ai: action.details.ai === true }
          : await deps.composeReply({
              userId: run.userId,
              agentId: scenario.agentId,
              taskId: action.id,
              write: step.write,
              lead: step.lead,
              visit: step.visit,
              language,
              allowModel: !limited,
            });
      const details = {
        write: step.write,
        text: reply.text,
        ai: reply.ai,
        ...(limited ? { limited } : {}),
      };
      if (typeof saved !== 'string') await store()?.noteAction(action.id, details);

      const links = chatLinks(step.lead.contact, reply.text);
      const mark = language === 'en' ? 'Test run' : 'Проба';
      const name = trial ? `${mark}: ${scenario.name}` : scenario.name;
      const done: HandlerResult = { status: 'done', details, counted: reply.ai };
      const { telegram, ...mail } = deps.notice;
      const linked = telegram?.canNotify(run.userId) === true;
      if (linked) {
        const html = (withButtons: boolean) =>
          readyReplyHtml(name, step.lead, reply, links, language, withButtons, limited, step.visit);
        const buttons = links.map(({ app, url }) => ({ text: APP_NAMES[app], url }));
        try {
          await deps.sendWithLinks(run.userId, html(true), buttons);
          return done;
        } catch {
          // Telegram мог не принять ссылку: заявка важнее кнопок.
          const sent = await telegram.notifyOwner(run.userId, html(false)).then(
            () => true,
            () => false,
          );
          if (sent) return done;
        }
      }
      const { name: who, contact, question } = step.lead;
      const { email } = await sendOwnerNotice(mail, run.userId, `[scenarios] ${run.id}`, {
        subject: name,
        text: [
          ...[who, contact, visitLine(step.visit), question].filter((value) => value !== null),
          '',
          language === 'en' ? 'Ready reply:' : 'Готовый ответ:',
          reply.text,
          '',
          ...links.map(({ app, url }) => `${APP_NAMES[app]}: ${url}`),
          ...(limited ? ['', limitedNote(language)] : []),
        ].join('\n'),
      });
      if (email === 'sent') return done;
      return linked || email.startsWith('failed:')
        ? { status: 'later', errorCode: 'notice_failed' }
        : { status: 'failed', errorCode: 'no_channel' };
    },
    // Вторая копия владельцу безобиднее пропавшей заявки.
    check: async () => 'not_done',
  };
}

/** Сначала Telegram: письмо — если он не привязан или не принял. */
function ownerNotice(deps: ScenarioActionDeps): ActionHandler<'owner.notify'> {
  return {
    details: (step) => ({ urgent: step.urgent, lines: step.lines }),
    async perform(step, { run, scenario, trial, language }) {
      const { telegram, ...mail } = deps.notice;
      const mark = language === 'en' ? 'Test run' : 'Проба';
      const name = trial ? `${mark}: ${scenario.name}` : scenario.name;
      const linked = telegram?.canNotify(run.userId) === true;
      if (linked) {
        try {
          await telegram.notifyOwner(run.userId, noticeHtml(name, step, language));
          return { status: 'done' };
        } catch {
          // Ниже — письмо.
        }
      }
      const { email } = await sendOwnerNotice(mail, run.userId, `[scenarios] ${run.id}`, {
        subject: name,
        text: noticeText(step.lines, language),
      });
      if (email === 'sent') return { status: 'done' };
      return linked || email.startsWith('failed:')
        ? { status: 'later', errorCode: 'notice_failed' }
        : { status: 'failed', errorCode: 'no_channel' };
    },
    // Второе уведомление владельцу безобиднее пропавшего.
    check: async () => 'not_done',
  };
}

/**
 * Сделка в той CRM, что подключена (docs/BITRIX24.md, 2). Какая это CRM, решается один раз, вместе с
 * записью в журнале: владелец сменил CRM посреди повторов — в новой второй сделки не появится.
 */
function crmDeal(deps: CrmDeps): ActionHandler<'record.create_external'> {
  const amocrm = createDealHandler(deps.amocrm);
  const bitrix24 = createBitrix24DealHandler(deps.bitrix24);
  const of = (action: AiAction) => (action.details.crm === 'bitrix24' ? bitrix24 : amocrm);
  return {
    details: (step, userId) =>
      (deps.bitrix24.store.activeOf(userId) ? bitrix24 : amocrm).details(step, userId),
    perform: (step, context) => of(context.action).perform(step, context),
    check: (step, context) => of(context.action).check(step, context),
  };
}

export function scenarioActions(
  deps: ScenarioActionDeps & {
    reply?: ReplyDeps;
    read?: StepReader;
    visitMessages?: VisitMessageDeps;
  },
  store: () => Pick<ScenarioStore, 'noteAction' | 'repliesToday' | 'writtenRecently'> | null = () =>
    null,
): ActionHandlers {
  return {
    'sheet.append_row': sheetRow(deps),
    'owner.notify': ownerNotice(deps),
    ask: true,
    ...(deps.read ? { extract: deps.read, decide: deps.read } : {}),
    ...(deps.crm ? { 'record.create_external': crmDeal(deps.crm) } : {}),
    ...(deps.reply ? { 'lead.reply': leadReply({ ...deps, ...deps.reply }, store) } : {}),
    // Без готового ответа сообщение некуда деть, когда написать самим нельзя.
    ...(deps.reply && deps.visitMessages
      ? { 'visit.message': visitMessage({ ...deps.reply, ...deps.visitMessages }, store, deps.now) }
      : {}),
  };
}

export type UndoResult =
  | { result: 'undone' }
  /** Нечего отменять: чужое, срок прошёл, отменить нельзя или уже отменено. */
  | { result: 'not_available' }
  /** Владелец строку или сделку менял: показываем и не трогаем. */
  | { result: 'changed'; url: string | null }
  | { result: 'failed'; code: string };

const cellsOf = (value: unknown): SheetCell[] =>
  Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' || typeof item === 'number')
    : [];

/** Сколько ждать, пока закончится другая отмена в этом сценарии. */
const UNDO_WAITS = 20;
const UNDO_WAIT_MS = 300;

/** «Убрать строку», «Закрыть сделку» (раздел 6). Уже убрали руками — тоже «отменено». */
export async function undoAction(
  deps: UndoDeps,
  userId: string,
  actionId: string,
): Promise<UndoResult> {
  const { store } = deps;
  const action = await store.action(userId, actionId);
  if (!action || !undoable(action, deps.now?.() ?? Date.now())) return { result: 'not_available' };
  for (let waits = 0; ; waits += 1) {
    const claim = await store.claimUndo(userId, actionId);
    if (claim === 'claimed') break;
    if (claim === 'not_available') {
      // Второе нажатие дождалось первого: строка убрана.
      const undone = (await store.action(userId, actionId))?.status === 'undone';
      return { result: undone && waits > 0 ? 'undone' : 'not_available' };
    }
    if (waits === UNDO_WAITS) return { result: 'failed', code: 'busy' };
    // Со случайной добавкой: двое, уступившие друг другу, не столкнутся снова.
    await new Promise((resolve) => setTimeout(resolve, UNDO_WAIT_MS * (0.5 + Math.random())));
  }
  let removed: UndoResult;
  try {
    removed =
      action.action === 'record.create_external'
        ? await closeDeal(deps, action)
        : await removeRow(deps, userId, action);
  } catch (error) {
    await store.releaseUndo(userId, actionId);
    throw error;
  }
  if (removed.result === 'undone') await store.undone(userId, actionId);
  else await store.releaseUndo(userId, actionId);
  return removed;
}

type UndoDeps = Pick<ScenarioActionDeps, 'sheets' | 'crm' | 'fetchImpl' | 'now'> & {
  store: ScenarioStore;
};

async function closeDeal(deps: UndoDeps, action: AiAction): Promise<UndoResult> {
  const { crm } = deps;
  const closed = !crm
    ? { failed: 'unavailable' }
    : action.details.crm === 'bitrix24'
      ? await undoBitrix24Deal(crm.bitrix24, action)
      : await undoDeal(crm.amocrm, action);
  if (closed === 'changed') return { result: 'changed', url: action.targetUrl };
  return closed === 'closed' ? { result: 'undone' } : { result: 'failed', code: closed.failed };
}

async function removeRow(deps: UndoDeps, userId: string, action: AiAction): Promise<UndoResult> {
  const target = action.targetRef!;
  const removed = await deps.sheets.withSheet(userId, async ({ accessToken, spreadsheetId }) => {
    try {
      return await removeScenarioRow(
        {
          accessToken,
          spreadsheetId: target,
          scenarioId: action.scenarioId!,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        },
        {
          id: action.id,
          columns: cellsOf(action.details.columns).map(String),
          cells: cellsOf(action.details.cells),
        },
      );
    } catch (error) {
      // Прежняя таблица недоступна — это не поломка нынешнего подключения.
      if (error instanceof GoogleSheetsError && target !== spreadsheetId) return 'old_sheet';
      throw error;
    }
  });
  if (!removed.ok) return { result: 'failed', code: removed.code };
  if (removed.value === 'old_sheet') return { result: 'failed', code: 'old_sheet' };
  if (removed.value === 'changed') return { result: 'changed', url: action.targetUrl };
  return { result: 'undone' };
}

/** Можно ли сейчас отменить — для кнопки в журнале. */
export function undoable(action: AiAction, now: number): boolean {
  return (
    // Сокращённую запись со строкой таблицы не сверить: не знаем, меняли ли её.
    ((action.action === 'sheet.append_row' && action.details.clipped !== true) ||
      action.action === 'record.create_external') &&
    action.status === 'done' &&
    action.undo !== 'none' &&
    action.undoUntil !== null &&
    Date.parse(action.undoUntil) > now &&
    action.targetRef !== null &&
    action.scenarioId !== null
  );
}

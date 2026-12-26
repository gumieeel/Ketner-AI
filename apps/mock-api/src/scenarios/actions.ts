/**
 * Обработчики действий исполнителя (docs/CORE_V3.md, разделы 2.4, 3.2 и 6): строка в таблице
 * владельца и уведомление владельцу. Остальные действия добавляются сюда же.
 */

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
import type { Language } from '../types.js';
import { noticeHtml, type NoticeLine } from './plan.js';
import type { ActionHandler, ActionHandlers } from './runner.js';
import type { ActionOutcome, AiAction, ScenarioStore } from './store.js';

/** Сколько можно убрать строку (раздел 6). */
export const ROW_UNDO_MS = 30 * 24 * 60 * 60_000;

export interface ScenarioActionDeps {
  sheets: Pick<SheetsDelivery, 'withSheet'>;
  notice: OwnerNoticeDeps;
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

export function scenarioActions(deps: ScenarioActionDeps): ActionHandlers {
  return { 'sheet.append_row': sheetRow(deps), 'owner.notify': ownerNotice(deps) };
}

export type UndoResult =
  | { result: 'undone' }
  /** Нечего отменять: чужое, срок прошёл, отменить нельзя или уже отменено. */
  | { result: 'not_available' }
  /** Владелец строку менял: показываем и не трогаем. */
  | { result: 'changed'; url: string | null }
  | { result: 'failed'; code: string };

const cellsOf = (value: unknown): SheetCell[] =>
  Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' || typeof item === 'number')
    : [];

/** Сколько ждать, пока закончится другая отмена в этом сценарии. */
const UNDO_WAITS = 20;
const UNDO_WAIT_MS = 300;

/** «Убрать строку» (раздел 6). Строку уже убрали руками — тоже «отменено». */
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
    removed = await removeRow(deps, userId, action);
  } catch (error) {
    await store.releaseUndo(userId, actionId);
    throw error;
  }
  if (removed.result === 'undone') await store.undone(userId, actionId);
  else await store.releaseUndo(userId, actionId);
  return removed;
}

type UndoDeps = Pick<ScenarioActionDeps, 'sheets' | 'fetchImpl' | 'now'> & { store: ScenarioStore };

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
    action.action === 'sheet.append_row' &&
    action.status === 'done' &&
    action.undo !== 'none' &&
    action.undoUntil !== null &&
    Date.parse(action.undoUntil) > now &&
    action.targetRef !== null &&
    action.scenarioId !== null
  );
}

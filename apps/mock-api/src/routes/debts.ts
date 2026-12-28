/**
 * «Кто должен» в кабинете (docs/SKILLS_V4.md, 3.3).
 *
 *   GET  /api/debts?lang=ru    — должники: сколько осталось, срок, текст напоминания и ссылки на чат
 *   POST /api/debts/:key/paid  — `{ left, amount }`: записать приход; `left` — какой долг видел владелец
 *
 * Только вошедшему, которому открыты умения (skills/switch.ts). Владелец — в каждом запросе к базе.
 * Клиенту отсюда ничего не уходит: владелец копирует текст или открывает чат сам.
 */

import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { chatLinks } from '../scenarios/chat-links.js';
import type { DebtCommands } from '../skills/debt-commands.js';
import { canRemind, reminderText, type Debt } from '../skills/debts.js';
import { LEDGER_AMOUNT_MAX } from '../skills/ledger.js';
import type { Language } from '../types.js';
import { ledgerView } from './ledger.js';

export const DEBT_EDITS_PER_MINUTE = 30;
const sum = z.number().positive().max(LEDGER_AMOUNT_MAX);
const paidSchema = z.strictObject({ left: sum, amount: sum });

export interface DebtsRouterDeps {
  debts: Pick<DebtCommands, 'open' | 'all' | 'pay'>;
  /** Сегодня по часам владельца, `2027-01-13`. */
  today: (userId: string) => Promise<string>;
  now?: () => number;
}

export function debtView(debt: Debt, today: string, language: Language) {
  // Просил не писать — текста не предлагаем; срок не прошёл — рано.
  const text = !debt.stopped && canRemind(debt) ? reminderText(debt, today, language) : null;
  return {
    key: debt.key,
    customer: debt.customer,
    title: debt.title,
    left: debt.left,
    paid: debt.paid,
    currency: debt.currency,
    invoices: debt.invoices.map(({ number }) => number),
    dueOn: debt.dueOn,
    overdue: debt.overdue,
    stopped: debt.stopped,
    reminder: text === null ? null : { text, links: chatLinks(debt.contact, text) },
  };
}

export function createDebtsRouter(deps: DebtsRouterDeps): Router {
  const router = Router();
  const base = '/debts';
  const edits = new RateLimiter(60_000, DEBT_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.debts.open(request.user!.id)) return next();
    sendError(response, 503, 'feature_unavailable', '«Кто должен» пока недоступно.', {
      feature: 'skills',
    });
  });

  router.get(base, (request, response, next) => {
    const userId = request.user!.id;
    const language = request.query.lang === 'en' ? 'en' : 'ru';
    (async () => {
      const today = await deps.today(userId);
      const debts = await deps.debts.all(userId, today);
      response.json({ today, debts: debts.map((debt) => debtView(debt, today, language)) });
    })().catch(next);
  });

  router.post(`${base}/:key/paid`, (request, response, next) => {
    const userId = request.user!.id;
    if (edits.hit(userId)) {
      sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
      return;
    }
    const body = paidSchema.safeParse(request.body);
    if (!body.success || body.data.amount > body.data.left) {
      sendError(response, 400, 'invalid_request', 'Сумма — больше нуля и не больше долга.');
      return;
    }
    (async () => {
      const today = await deps.today(userId);
      const entry = await deps.debts.pay(userId, request.params.key, body.data, today);
      if (!entry) {
        return sendError(
          response,
          409,
          'debt_changed',
          'Долг с тех пор изменился. Проверьте сумму ещё раз.',
        );
      }
      response.status(201).json({ entry: ledgerView(entry) });
    })().catch(next);
  });

  return router;
}

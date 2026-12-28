/**
 * Документ по ссылке клиента (docs/SKILLS_V4.md, 4.2): без входа, право — секрет в адресе.
 *
 *   GET /api/d/:secret      — документ для страницы `/d/<секрет>`
 *   GET /api/d/:secret/pdf  — он же файлом
 *
 * Ссылка отозвана, устарела, документ правят или такого нет — один и тот же 404. Первое открытие
 * отмечается и уходит владельцу в бот; его собственный просмотр не считается.
 */

import { Router, type Request, type Response } from 'express';
import { sendError } from '../middleware/errors.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';
import { DOCUMENTS } from '../skills/document-kinds.js';
import { documentPdf, printedOffer } from '../skills/offer-pdf.js';
import { LINES_MARK, lineTotal, offerTotal } from '../skills/offers.js';
import type { Outgoing, OutgoingStore } from '../skills/outgoing-store.js';

export const DOCUMENT_VIEWS_PER_MINUTE = 60;
export const DOCUMENT_FILES_PER_MINUTE = 10;

export interface SharedDocumentsDeps {
  store: () => Pick<OutgoingStore, 'byLink' | 'business' | 'viewed'> | null;
  enabledFor: (userId: string) => boolean;
  /** Клиент открыл впервые. */
  onViewed: (offer: Outgoing) => Promise<void>;
  now?: () => number;
}

export function createSharedDocumentsRouter(deps: SharedDocumentsDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  const views = new RateLimiter(60_000, DOCUMENT_VIEWS_PER_MINUTE, now);
  const files = new RateLimiter(60_000, DOCUMENT_FILES_PER_MINUTE, now);

  const find = async (request: Request, response: Response, limiter: RateLimiter) => {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (limiter.hit(clientIp(request))) {
      sendError(response, 429, 'rate_limited', 'Слишком много запросов. Подождите минуту.');
      return null;
    }
    const store = deps.store();
    const offer = await store?.byLink(String(request.params.secret));
    if (!store || !offer || !deps.enabledFor(offer.userId)) {
      sendError(response, 404, 'not_found', 'Ссылка больше не открывается.');
      return null;
    }
    const business = (await store.business(offer.userId)) ?? { name: '', details: '' };
    return { store, offer, printed: printedOffer(offer, business) };
  };

  router.get('/d/:secret', async (request, response) => {
    const found = await find(request, response, views);
    if (!found) return;
    const { store, offer, printed } = found;
    const [before = '', after = ''] = printed.body.split(LINES_MARK);
    response.json({
      business: printed.business,
      title: printed.title,
      customer: printed.customer,
      before: before.trim(),
      after: after.trim(),
      lines: printed.lines.map((line) => ({ ...line, total: lineTotal(line) })),
      total: offerTotal(printed.lines),
      currency: printed.currency,
      footer: printed.footer,
      own: printed.own,
    });
    if (offer.viewedAt || request.user?.id === offer.userId) return;
    // Клиент уже получил ответ: сбой уведомления его не касается.
    try {
      if (await store.viewed(offer.userId, offer.id)) await deps.onViewed(offer);
    } catch (error) {
      console.error(
        `[skills] просмотр документа ${offer.id} не отмечен: ${error instanceof Error ? error.name : ''}`,
      );
    }
  });

  router.get('/d/:secret/pdf', async (request, response) => {
    const found = await find(request, response, files);
    if (!found) return;
    const file = await documentPdf(found.printed);
    const name = `${DOCUMENTS[found.offer.kind].file}-${found.offer.number.replace(/[^\w-]/gu, '')}.pdf`;
    response.type('application/pdf');
    response.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    response.send(file);
  });

  return router;
}

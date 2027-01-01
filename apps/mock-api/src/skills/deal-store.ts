/**
 * Сделки и настройки бизнеса в Postgres (docs/SKILLS_V4.md, 2.1 и 7; таблицы 0033). Владелец — в
 * каждом запросе. Откуда берутся события — `deal-events.ts`, что из них следует — `deals.ts`.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import { dealEvents } from './deal-events.js';
import {
  DEAL_STAGES,
  contactKey,
  isClosed,
  ownerEdited,
  type Deal,
  type DealEvent,
  type DealStage,
  type OwnerChange,
} from './deals.js';
import { CURRENCIES, DEFAULT_CURRENCY, type Currency } from './money.js';
import type { SalesRow } from './sales-totals.js';
import type { AskTurn } from '../scenarios/ask.js';
import { newDraftId } from '../builder/draft-mode.js';

type Row = Record<string, unknown>;
const time = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string).toISOString();

/** Колонка, поле сделки и тип параметра. */
const FIELDS = [
  ['id', 'id', 'text'],
  ['user_id', 'userId', 'text'],
  ['source', 'source', 'text'],
  ['source_key', 'sourceKey', 'text'],
  ['created_at', 'createdAt', 'timestamptz'],
  // Их ставит только связь с CRM (crm-store.ts): правка со старой копией сделки их не сотрёт.
  ['crm', 'crm', 'text'],
  ['crm_ref', 'crmRef', 'text'],
  // Клиента ставит customer-store.ts; сменили контакт в сделке — связь ищется заново (`save`).
  ['customer_id', 'customerId', 'text'],
  // Дальше — то, что правка может изменить.
  ['agent_id', 'agentId', 'text'],
  ['conversation_id', 'conversationId', 'text'],
  ['title', 'title', 'text'],
  ['customer_name', 'customerName', 'text'],
  ['customer_contact', 'customerContact', 'text'],
  ['contact_key', 'contactKey', 'text'],
  ['stage', 'stage', 'text'],
  ['stage_by', 'stageBy', 'text'],
  ['stage_at', 'stageAt', 'timestamptz'],
  ['reached', 'reached', 'text::jsonb'],
  ['amount', 'amount', 'numeric'],
  ['currency', 'currency', 'text'],
  ['owner_fields', 'ownerFields', 'text::text[]'],
  ['next_step', 'nextStep', 'text'],
  ['next_step_on', 'nextStepOn', 'date'],
  ['lost_reason', 'lostReason', 'text'],
  ['read_until', 'readUntil', 'timestamptz'],
  ['snoozed_until', 'snoozedUntil', 'timestamptz'],
  ['updated_at', 'updatedAt', 'timestamptz'],
  ['closed_at', 'closedAt', 'timestamptz'],
] as const satisfies ReadonlyArray<readonly [string, keyof Deal, string]>;
const EDITABLE = FIELDS.slice(8);
/** Номер параметра с новым ключом контакта в `save`. */
const CONTACT_KEY = EDITABLE.findIndex(([column]) => column === 'contact_key') + 4;

/** Столько сделок хватит малому бизнесу; больше — теряются самые старые, а не случайные. */
const SALES_ROWS = 10_000;

/** День — строкой: драйвер превратил бы его в полночь по часам сервера. */
export const DEAL_COLUMNS = [
  ...FIELDS.map(([column, , type]) =>
    type === 'date' ? `to_char(${column}, 'YYYY-MM-DD') AS ${column}` : column,
  ),
  'version',
].join(', ');

const param = (deal: Deal, field: keyof Deal): unknown => {
  const value = deal[field];
  if (field === 'ownerFields') return `{${deal.ownerFields.join(',')}}`;
  return field === 'reached' ? JSON.stringify(value) : value;
};

export function toDeal(row: Row): Deal {
  const entries = FIELDS.map(([column, field, type]) => {
    const value = row[column] ?? null;
    if (type === 'timestamptz') return [field, time(value)];
    return [field, type === 'numeric' && value !== null ? Number(value) : value];
  });
  return { ...Object.fromEntries(entries), version: Number(row.version) } as Deal;
}

/** Список для `IN`: драйверы передают массивы по-разному, JSON — одинаково. */
const list = (items: ReadonlyArray<string | null>) =>
  JSON.stringify([...new Set(items.filter((item) => item !== null))]);
const inList = (index: number) => `IN (SELECT jsonb_array_elements_text($${index}::text::jsonb))`;

/** Сколько хранятся имя и контакт клиента в закрытой сделке. */
export const CONTACT_KEEP_MONTHS = 12;
/** Столько дней без движения — «не ответил». */
export const SILENT_DAYS = 30;

/** Закрытые сделки на доске — столько дней. */
export const BOARD_DAYS = 30;
export const BOARD_DEALS = 500;

export interface SalesSettings {
  enabled: boolean;
  /** Утренний список «Кому написать сегодня»; пока не выключили — включён. */
  digest: boolean;
  currency: Currency;
  /** До какого времени события разложены по сделкам; `null` — ещё ни разу. */
  syncedUntil: string | null;
}

/** Строка на этап и валюту; сделки без суммы — с `currency: null`. */
export interface StageTotal {
  stage: DealStage;
  currency: string | null;
  count: number;
  amount: number;
}

export interface SalesAccount {
  userId: string;
  /** До какого времени события уже разложены; `null` — ещё ни разу. */
  syncedUntil: string | null;
}

/** Разговор, который затих и ещё не прочитан. */
export interface QuietChat {
  id: string;
  agentId: string;
  visitorId: string;
  /** Последнее сообщение и последнее от клиента. */
  lastAt: string;
  askedAt: string;
  /** Сколько знаков написал клиент. */
  said: number;
  dealId: string | null;
}

export class DealStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  /** «Продажи» включены или нет и валюта бизнеса; чего нет в `change`, то не меняется. */
  async saveSettings(
    userId: string,
    change: {
      enabled?: boolean | undefined;
      digest?: boolean | undefined;
      currency?: Currency | undefined;
    },
  ): Promise<void> {
    const { enabled, digest } = change;
    const sales = JSON.stringify({ enabled, digest });
    const other = JSON.stringify(change.currency ? { currency: change.currency } : {});
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, $3::text::jsonb || jsonb_build_object('sales', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || $3::text::jsonb
                || jsonb_build_object('sales',
                     COALESCE(business_profiles.settings -> 'sales', '{}'::jsonb) || $2::text::jsonb),
              updated_at = $4::timestamptz`,
      [userId, sales, other, this.at()],
    );
  }

  async settings(userId: string): Promise<SalesSettings> {
    const [row] = await this.sql.query<Row>(
      `SELECT settings #>> '{sales,enabled}' AS enabled, settings ->> 'currency' AS currency,
              settings #>> '{sales,digest}' AS digest,
              synced_until
         FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return {
      enabled: row?.enabled === 'true',
      digest: row?.digest !== 'false',
      currency: CURRENCIES.find((code) => code === row?.currency) ?? DEFAULT_CURRENCY,
      syncedUntil: time(row?.synced_until),
    };
  }

  /**
   * Доска: все открытые и закрытые за 30 дней, последние сдвинутые — первыми. «Не сделка» на доске не
   * нужна. Суммы — по всей доске, даже если сами сделки в ответ не поместились.
   */
  async board(userId: string): Promise<{ deals: Deal[]; totals: StageTotal[] }> {
    const shown = `FROM deals WHERE user_id = $1 AND lost_reason IS DISTINCT FROM 'not_a_deal'
        AND (closed_at IS NULL OR closed_at > $2::timestamptz - make_interval(days => $3))`;
    const params = [userId, this.at(), BOARD_DAYS];
    const [rows, totals] = await Promise.all([
      this.sql.query<Row>(
        `SELECT ${DEAL_COLUMNS} ${shown}
          ORDER BY closed_at IS NOT NULL, stage_at DESC, id LIMIT ${BOARD_DEALS}`,
        params,
      ),
      this.sql.query<Row>(
        `SELECT stage, currency, count(*) AS count, sum(amount) AS amount ${shown}
          GROUP BY stage, currency ORDER BY stage, currency NULLS LAST`,
        params,
      ),
    ]);
    return {
      deals: rows.map(toDeal),
      totals: totals.map((row) => ({
        stage: row.stage as DealStage,
        currency: row.currency === null ? null : String(row.currency),
        count: Number(row.count),
        amount: Number(row.amount ?? 0),
      })),
    };
  }

  /** Сделки для итогов: заявки и оплаты этих дней по часам бизнеса. «Не сделки» в итогах нет. */
  async salesRows(
    userId: string,
    { from, to }: { from: string; to: string },
    timeZone: string,
  ): Promise<SalesRow[]> {
    const rows = await this.sql.query<Row>(
      `SELECT source, stage, reached, lost_reason, amount, currency,
              to_char(created_at AT TIME ZONE $4, 'YYYY-MM-DD') AS created_on,
              to_char(won_at AT TIME ZONE $4, 'YYYY-MM-DD') AS won_on
         FROM (SELECT *, CASE WHEN stage = 'won' THEN closed_at END AS won_at
                 FROM deals WHERE user_id = $1 AND lost_reason IS DISTINCT FROM 'not_a_deal') d
        WHERE (created_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
           OR (won_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
        ORDER BY created_at DESC
        LIMIT ${SALES_ROWS}`,
      [userId, from, to, timeZone],
    );
    return rows.map((row) => ({
      source: row.source as SalesRow['source'],
      stage: row.stage as DealStage,
      reached: (typeof row.reached === 'string'
        ? JSON.parse(row.reached)
        : row.reached) as SalesRow['reached'],
      lostReason: (row.lost_reason as SalesRow['lostReason']) ?? null,
      amount: row.amount === null ? null : Number(row.amount),
      currency: (row.currency as string | null) ?? null,
      createdOn: String(row.created_on),
      wonOn: (row.won_on as string | null) ?? null,
    }));
  }

  /** Когда сделка дошла до каждого этапа. `ai` — этап двигал ИИ: так записано в журнале. */
  async history(deal: Deal): Promise<Array<{ stage: DealStage; at: string; ai: boolean }>> {
    const rows = await this.sql.query<Row>(
      `SELECT details ->> 'to' AS stage FROM ai_actions
        WHERE deal_id = $1 AND user_id = $2 AND origin = 'skill' AND action LIKE 'deal.%'`,
      [deal.id, deal.userId],
    );
    const byAi = new Set(rows.map((row) => row.stage));
    return DEAL_STAGES.flatMap((stage) => {
      const at = deal.reached[stage];
      if (!at) return [];
      return [{ stage, at, ai: stage === deal.stage ? deal.stageBy === 'ai' : byAi.has(stage) }];
    });
  }

  /** В разговоре закрытой сделки уже открыта другая. */
  private async hasNewer(deal: Deal): Promise<boolean> {
    if (deal.conversationId === null) return false;
    const rows = await this.sql.query(
      `SELECT 1 FROM deals
        WHERE user_id = $1 AND conversation_id = $2 AND closed_at IS NULL AND id <> $3`,
      [deal.userId, deal.conversationId, deal.id],
    );
    return rows.length > 0;
  }

  /** У кого «Продажи» включены; давно не обойдённые — первыми. */
  async salesAccounts(limit: number): Promise<SalesAccount[]> {
    const rows = await this.sql.query<Row>(
      `SELECT user_id, synced_until FROM business_profiles
        WHERE settings #>> '{sales,enabled}' = 'true'
        ORDER BY synced_until NULLS FIRST LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      userId: String(row.user_id),
      syncedUntil: time(row.synced_until),
    }));
  }

  /** Всё до этого времени разложено. Назад отметка не едет: второй сервер мог уйти вперёд. */
  async synced(userId: string, until: string): Promise<void> {
    await this.sql.query(
      `UPDATE business_profiles SET synced_until = GREATEST(synced_until, $2::timestamptz)
        WHERE user_id = $1`,
      [userId, until],
    );
  }

  /** Для выгрузки: и закрытые, новые сверху. */
  async all(userId: string, limit: number): Promise<Deal[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${DEAL_COLUMNS} FROM deals
        WHERE user_id = $1 AND lost_reason IS DISTINCT FROM 'not_a_deal'
        ORDER BY created_at DESC, id LIMIT $2`,
      [userId, limit],
    );
    return rows.map(toDeal);
  }

  async get(userId: string, id: string): Promise<Deal | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${DEAL_COLUMNS} FROM deals WHERE id = $2 AND user_id = $1`,
      [userId, id],
    );
    return row ? toDeal(row) : null;
  }

  /** Сделки владельца по номерам; порядок не обещан. */
  async byIds(userId: string, ids: readonly string[]): Promise<Deal[]> {
    if (ids.length === 0) return [];
    const rows = await this.sql.query<Row>(
      `SELECT ${DEAL_COLUMNS} FROM deals WHERE user_id = $1 AND id ${inList(2)}`,
      [userId, list(ids)],
    );
    return rows.map(toDeal);
  }

  /** «Не сейчас»: до этого времени сделки нет в утреннем списке. */
  async snooze(userId: string, id: string, until: Date): Promise<void> {
    await this.sql.query(
      `UPDATE deals SET snoozed_until = $3::timestamptz, version = version + 1
        WHERE user_id = $1 AND id = $2`,
      [userId, id, until.toISOString()],
    );
  }

  /** Что случилось с `from` по `to` (deal-events.ts). */
  events(userId: string, from: string, to: string): Promise<DealEvent[]> {
    return dealEvents(this.sql, userId, from, to);
  }

  /** Сделки тех же разговоров и ключей, что у событий; у писем — и сделки с того же адреса. */
  async related(
    userId: string,
    events: ReadonlyArray<Pick<DealEvent, 'kind' | 'conversationId' | 'sourceKey' | 'contact'>>,
  ): Promise<Deal[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${DEAL_COLUMNS} FROM deals
        WHERE user_id = $1
          AND (conversation_id ${inList(2)} OR source_key ${inList(3)}
            OR (source = 'mail' AND contact_key ${inList(4)}))
        ORDER BY created_at, id`,
      [
        userId,
        list(events.map((event) => event.conversationId)),
        list(events.map((event) => event.sourceKey)),
        list(events.map((event) => (event.kind === 'letter' ? contactKey(event.contact) : null))),
      ],
    );
    return rows.map(toDeal);
  }

  /**
   * Затихшие разговоры, где после прошлого чтения что-то написали. Не читаем, где владелец сказал
   * «не сделка» и где сделка закрыта позже последних слов клиента.
   */
  async quietChats(
    userId: string,
    since: string,
    quiet: string,
    limit: number,
  ): Promise<QuietChat[]> {
    const rows = await this.sql.query<Row>(
      `SELECT c.id, c.solution_id, c.visitor_id, m.last_at, m.asked_at, m.said,
              (SELECT d.id FROM deals d WHERE d.conversation_id = c.id AND d.closed_at IS NULL)
              AS deal_id
         FROM bot_conversations c
         CROSS JOIN LATERAL (
           SELECT max(created_at) AS last_at,
                  max(created_at) FILTER (WHERE role = 'user') AS asked_at,
                  sum(char_length(content)) FILTER (WHERE role = 'user') AS said
             FROM bot_messages WHERE conversation_id = c.id) m
        WHERE c.user_id = $1 AND c.updated_at > $2::timestamptz AND c.updated_at <= $3::timestamptz
          AND c.solution_id IN (SELECT id FROM solutions WHERE user_id = $1)
          AND m.asked_at IS NOT NULL AND m.last_at <= $3::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM deals d WHERE d.conversation_id = c.id
               AND (d.read_until >= m.last_at OR d.lost_reason = 'not_a_deal'
                 OR d.closed_at >= m.asked_at))
        ORDER BY c.updated_at LIMIT $4`,
      [userId, since, quiet, limit],
    );
    return rows.map((row) => ({
      id: String(row.id),
      agentId: String(row.solution_id),
      visitorId: String(row.visitor_id),
      lastAt: time(row.last_at)!,
      askedAt: time(row.asked_at)!,
      said: Number(row.said),
      dealId: row.deal_id === null ? null : String(row.deal_id),
    }));
  }

  /** Последние реплики разговора по порядку. */
  async turns(userId: string, conversationId: string, limit: number): Promise<AskTurn[]> {
    const rows = await this.sql.query<Row>(
      `SELECT role, content FROM (
         SELECT role, content, created_at FROM bot_messages
          WHERE conversation_id = $2 AND user_id = $1 AND status = 'complete'
          ORDER BY created_at DESC LIMIT $3) last
        ORDER BY created_at`,
      [userId, conversationId, limit],
    );
    return rows.map((row) => ({
      role: row.role === 'user' ? 'customer' : 'business',
      text: String(row.content),
    }));
  }

  /** Открытая сделка разговора; `closed` — закрыта уже после этих слов клиента, новую не начинаем. */
  async ofChat(
    userId: string,
    conversationId: string,
    askedAt: string,
  ): Promise<Deal | 'closed' | null> {
    const deals = await this.related(userId, [
      { kind: 'message', conversationId, sourceKey: null, contact: null },
    ]);
    const open = deals.find((deal) => deal.closedAt === null);
    if (open) return open;
    const over = deals.some(
      (deal) =>
        deal.lostReason === 'not_a_deal' || Date.parse(deal.closedAt!) >= Date.parse(askedAt),
    );
    return over ? 'closed' : null;
  }

  /** Строка журнала «что сделал ИИ»: завёл сделку или сдвинул этап. */
  async log(deal: Deal, { from }: { from: DealStage | null }): Promise<void> {
    await this.sql.query(
      `INSERT INTO ai_actions (id, user_id, agent_id, conversation_id, deal_id, origin, action,
         status, details, created_at, updated_at)
       SELECT $1, $2, d.agent_id, d.conversation_id, d.id, 'skill', $4, 'done', $5::text::jsonb,
              $6::timestamptz, $6::timestamptz
         FROM deals d WHERE d.id = $3 AND d.user_id = $2`,
      [
        `ac${newDraftId().slice(2)}`,
        deal.userId,
        deal.id,
        from === null ? 'deal.create' : 'deal.move',
        JSON.stringify({ title: deal.title, name: deal.customerName, from, to: deal.stage }),
        this.at(),
      ],
    );
  }

  /** Правка владельца: этап, сумма, слова. `version` — та, что он видел; из бота её нет. */
  async edit(
    userId: string,
    id: string,
    change: OwnerChange,
    version?: number,
  ): Promise<
    { ok: true; deal: Deal } | { ok: false; why: 'missing' | 'changed' | 'chat_has_deal' }
  > {
    const { currency } = await this.settings(userId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const deal = await this.get(userId, id);
      if (!deal) return { ok: false, why: 'missing' };
      if (version !== undefined && deal.version !== version) return { ok: false, why: 'changed' };
      const next = ownerEdited(deal, change, this.at(), currency);
      // В одном разговоре — одна открытая сделка: вернуть старую рядом с новой нельзя.
      if (isClosed(deal.stage) && !isClosed(next.stage) && (await this.hasNewer(deal))) {
        return { ok: false, why: 'chat_has_deal' };
      }
      if (await this.save(next)) return { ok: true, deal: { ...next, version: deal.version + 1 } };
    }
    return { ok: false, why: 'changed' };
  }

  /** Открытых сделок у аккаунта: предел без тарифа (plan.ts). */
  async openCount(userId: string): Promise<number> {
    const [row] = await this.sql.query<{ count: string }>(
      `SELECT count(*) AS count FROM deals WHERE user_id = $1 AND stage NOT IN ('won', 'lost')`,
      [userId],
    );
    return Number(row?.count ?? 0);
  }

  /** `false` — такая сделка уже есть: тот же ключ или открытая в этом разговоре. */
  async create(deal: Deal): Promise<boolean> {
    const rows = await this.sql.query(
      `INSERT INTO deals (${FIELDS.map(([column]) => column).join(', ')})
       VALUES (${FIELDS.map(([, , type], index) => `$${index + 1}::${type}`).join(', ')})
       ON CONFLICT DO NOTHING RETURNING id`,
      FIELDS.map(([, field]) => param(deal, field)),
    );
    return rows.length > 0;
  }

  /**
   * `false` — сделку тем временем изменили или удалили, либо в её разговоре открылась другая: решать
   * нужно заново.
   */
  async save(deal: Deal): Promise<boolean> {
    const next = { ...deal, updatedAt: this.at() };
    const rows = await this.sql
      .query(
        `UPDATE deals SET ${EDITABLE.map(
          ([column, , type], index) => `${column} = $${index + 4}::${type}`,
        ).join(
          ', ',
        )}, customer_id = CASE WHEN contact_key IS NOT DISTINCT FROM $${CONTACT_KEY}::text
                OR contact_key IS NULL THEN customer_id END, version = version + 1
        WHERE id = $1 AND user_id = $2 AND version = $3
        RETURNING id`,
        [deal.id, deal.userId, deal.version, ...EDITABLE.map(([, field]) => param(next, field))],
      )
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') return [];
        throw error;
      });
    return rows.length > 0;
  }

  /**
   * Заявка с формы продолжилась в чате (номер подтвердил мессенджер, scenarios/conversations.ts):
   * сделка переезжает в этот разговор, если открытой там ещё нет.
   */
  async joinChats(userId: string, from: string, to: string): Promise<void> {
    await this.sql.query(
      `UPDATE deals d SET conversation_id = r.conversation_id, version = d.version + 1,
              updated_at = $4::timestamptz
         FROM (SELECT DISTINCT ON (conversation_id) conversation_id, event_key FROM scenario_runs
                WHERE user_id = $1 AND event_key LIKE 'form:%' AND conversation_id IS NOT NULL
                  AND updated_at >= $2::timestamptz AND updated_at <= $3::timestamptz
                ORDER BY conversation_id, created_at DESC) r
        WHERE d.user_id = $1 AND d.source_key = r.event_key
          AND d.conversation_id IS NULL AND d.closed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM deals o
                           WHERE o.conversation_id = r.conversation_id AND o.closed_at IS NULL)`,
      [userId, from, to, this.at()],
    );
  }

  /**
   * 30 дней тишины после разговора или цены — «не ответил». Новую заявку и договорённость так не
   * закрываем: там молчит не клиент. Дата следующего шага и «не сейчас» тишину продлевают.
   */
  async closeSilent(userId: string): Promise<number> {
    const rows = await this.sql.query(
      `UPDATE deals d SET stage = 'lost', stage_by = 'code', stage_at = $2::timestamptz,
              closed_at = $2::timestamptz, updated_at = $2::timestamptz, lost_reason = 'no_reply',
              reached = d.reached || jsonb_build_object('lost', $4::text), version = d.version + 1
        WHERE d.user_id = $1 AND d.stage IN ('talking', 'offered')
          AND GREATEST(d.stage_at, d.updated_at, d.snoozed_until, d.next_step_on::timestamptz,
                (SELECT c.updated_at FROM bot_conversations c WHERE c.id = d.conversation_id))
              < $2::timestamptz - make_interval(days => $3)
        RETURNING d.id`,
      [userId, this.at(), SILENT_DAYS, this.at()],
    );
    return rows.length;
  }

  /**
   * Через 12 месяцев после закрытия стираем всё, что говорит о человеке: имя, контакт, слова в
   * названии и следующем шаге, связь с разговором. Этапы и сумма остаются для отчётов.
   */
  async purge(): Promise<number> {
    const rows = await this.sql.query(
      `UPDATE deals SET customer_name = NULL, customer_contact = NULL, contact_key = NULL,
              title = 'Закрытая сделка', next_step = NULL, next_step_on = NULL,
              conversation_id = NULL, version = version + 1, updated_at = $1::timestamptz
        WHERE closed_at < $1::timestamptz - make_interval(months => $2)
          AND (customer_name IS NOT NULL OR customer_contact IS NOT NULL
            OR conversation_id IS NOT NULL OR title <> 'Закрытая сделка')
        RETURNING id`,
      [this.at(), CONTACT_KEEP_MONTHS],
    );
    return rows.length;
  }
}

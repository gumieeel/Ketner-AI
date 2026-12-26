/**
 * «Что знает агент» (docs/CORE_V3.md, раздел 4): факты и правила, подтверждённые владельцем, —
 * таблица `business_facts` (0030). Действующие факты агент видит в следующем же ответе; предложенные —
 * только после «Запомнить». Текста клиента здесь не бывает: источник — слова владельца.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { AssistantConfig } from '../builder/types.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { Language } from '../types.js';

export type FactKind = 'fact' | 'rule';
export type FactSource = 'draft_edit' | 'owner_reply' | 'letter_edit' | 'command' | 'manual';

export interface BusinessFact {
  id: string;
  kind: FactKind;
  text: string;
  status: 'proposed' | 'active';
  source: FactSource;
  /** Факт, который это предложение заменит. */
  replaces: string | null;
  createdAt: string;
  updatedAt: string;
}
/** То, что нужно ответу агента; новые первыми. */
export type KnownFact = Pick<BusinessFact, 'kind' | 'text'>;

export const FACT_MAX = 300;
export const ACTIVE_FACTS_MAX = 200;
/** Сколько знаков фактов попадает в промпт; остальное агент находит через `knowledge_search`. */
export const FACTS_PROMPT_CHARS = 8_000;
/** Письмо и первый ответ на заявку: поиска там нет, а знаний помещается 12 000 знаков. */
export const FACTS_LETTER_CHARS = 4_000;

/** Одна строка: перенос внутри факта выглядел бы в промпте отдельным указанием. */
export const factText = (value: string) => value.replace(/\s+/g, ' ').trim();

const COLUMNS = 'id, kind, text, status, source, replaces, created_at, updated_at';
type Row = Record<string, unknown>;
const toFact = (row: Row): BusinessFact => ({
  id: String(row.id),
  kind: row.kind as FactKind,
  text: String(row.text),
  status: row.status as BusinessFact['status'],
  source: row.source as FactSource,
  replaces: row.replaces === null ? null : String(row.replaces),
  createdAt: new Date(row.created_at as string).toISOString(),
  updatedAt: new Date(row.updated_at as string).toISOString(),
});

/** Что вышло: `exists` — такой факт уже есть, `full` — их уже 200. */
export type FactChange = BusinessFact | 'missing' | 'exists' | 'full';

const isDuplicate = (error: unknown) => (error as { code?: unknown } | null)?.code === '23505';

/** Владелец — в каждом запросе: чужой факт не найден. */
export class FactStore {
  constructor(private readonly sql: SqlRunner) {}

  /** Предложения, затем действующие; новые первыми. */
  async list(userId: string, agentId: string): Promise<BusinessFact[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM business_facts
        WHERE agent_id = $1 AND user_id = $2 AND status IN ('proposed', 'active')
        ORDER BY status DESC, updated_at DESC, id`,
      [agentId, userId],
    );
    return rows.map(toFact);
  }

  async active(userId: string, agentId: string): Promise<KnownFact[]> {
    const rows = await this.sql.query<KnownFact>(
      `SELECT kind, text FROM business_facts
        WHERE agent_id = $1 AND user_id = $2 AND status = 'active'
        ORDER BY updated_at DESC, id LIMIT ${ACTIVE_FACTS_MAX}`,
      [agentId, userId],
    );
    return rows.map(({ kind, text }) => ({ kind, text }));
  }

  private async full(userId: string, agentId: string): Promise<boolean> {
    return (await this.active(userId, agentId)).length >= ACTIVE_FACTS_MAX;
  }

  /** Владелец сказал сам. То же самое ждало решения или было отклонено — теперь действует. */
  async add(input: {
    userId: string;
    agentId: string;
    kind: FactKind;
    text: string;
    source: FactSource;
  }): Promise<FactChange> {
    if (await this.full(input.userId, input.agentId)) return 'full';
    const [row] = await this.sql.query<Row>(
      `INSERT INTO business_facts (id, user_id, agent_id, kind, text, status, source, decided_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, now())
       ON CONFLICT (agent_id, lower(text)) WHERE status IN ('proposed', 'active', 'dismissed')
       DO UPDATE SET status = 'active', kind = EXCLUDED.kind, text = EXCLUDED.text,
                     source = EXCLUDED.source, decided_at = now(), updated_at = now()
         WHERE business_facts.status <> 'active'
       RETURNING ${COLUMNS}`,
      [
        `bf${newDraftId().slice(2)}`,
        input.userId,
        input.agentId,
        input.kind,
        factText(input.text),
        input.source,
      ],
    );
    return row ? toFact(row) : 'exists';
  }

  /** «Изменить» у действующего факта. */
  async edit(userId: string, agentId: string, id: string, text: string): Promise<FactChange> {
    await this.dropUndecided(userId, agentId, id, text);
    return this.change(
      `UPDATE business_facts SET text = $4, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND agent_id = $3 AND status = 'active'
        RETURNING ${COLUMNS}`,
      [id, userId, agentId, factText(text)],
    );
  }

  /** «Запомнить», можно с поправкой. Прежний факт, который он заменяет, перестаёт действовать. */
  async accept(userId: string, agentId: string, id: string, text?: string): Promise<FactChange> {
    if (await this.full(userId, agentId)) return 'full';
    if (text !== undefined) await this.dropUndecided(userId, agentId, id, text);
    return this.change(
      `WITH accepted AS (
         UPDATE business_facts
            SET status = 'active', text = COALESCE($4, text), decided_at = now(), updated_at = now()
          WHERE id = $1 AND user_id = $2 AND agent_id = $3 AND status = 'proposed'
          RETURNING ${COLUMNS}
       ), replaced AS (
         UPDATE business_facts SET status = 'replaced', updated_at = now()
          WHERE id = (SELECT replaces FROM accepted) AND agent_id = $3 AND status = 'active'
       )
       SELECT * FROM accepted`,
      [id, userId, agentId, text === undefined ? null : factText(text)],
    );
  }

  /** «Нет»: строка остаётся, чтобы то же самое не предложили снова. */
  async dismiss(userId: string, agentId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE business_facts SET status = 'dismissed', decided_at = now(), updated_at = now()
        WHERE id = $1 AND user_id = $2 AND agent_id = $3 AND status = 'proposed' RETURNING id`,
      [id, userId, agentId],
    );
    return rows.length > 0;
  }

  async remove(userId: string, agentId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `DELETE FROM business_facts
        WHERE id = $1 AND user_id = $2 AND agent_id = $3 AND status = 'active' RETURNING id`,
      [id, userId, agentId],
    );
    return rows.length > 0;
  }

  /** Теми же словами ждало или было отклонено другое предложение: слова владельца важнее. */
  private async dropUndecided(userId: string, agentId: string, id: string, text: string) {
    await this.sql.query(
      `DELETE FROM business_facts
        WHERE agent_id = $1 AND user_id = $2 AND id <> $3 AND lower(text) = lower($4)
          AND status IN ('proposed', 'dismissed')`,
      [agentId, userId, id, factText(text)],
    );
  }

  private async change(query: string, params: unknown[]): Promise<FactChange> {
    try {
      const [row] = await this.sql.query<Row>(query, params);
      return row ? toFact(row) : 'missing';
    } catch (error) {
      if (isDuplicate(error)) return 'exists';
      throw error;
    }
  }
}

export type FactSourceOf = (userId: string, agentId: string) => Promise<readonly KnownFact[]>;

/** Факты для ответа. База не ответила — агент отвечает по прежним знаниям, а не молчит. */
export function factReader(store: () => Pick<FactStore, 'active'> | null): FactSourceOf {
  return async (userId, agentId) => {
    try {
      return (await store()?.active(userId, agentId)) ?? [];
    } catch (error) {
      console.error(`[facts] не прочитаны: ${error instanceof Error ? error.name : 'unknown'}`);
      return [];
    }
  };
}

/** Новые факты, пока помещаются целиком: обрезанная цена хуже отсутствующей. */
function fitting(facts: readonly KnownFact[], chars: number): KnownFact[] {
  let left = chars;
  return facts.filter(({ text }) => (left -= text.length + 3) >= 0);
}

const lines = (facts: readonly KnownFact[]) => facts.map(({ text }) => `- ${text}`).join('\n');

/** Знания с фактами впереди: они новее и важнее. Фактов нет — текст прежний до знака. */
export function knowledgeWithFacts(
  knowledge: string,
  facts: readonly KnownFact[],
  language: Language,
  chars = FACTS_LETTER_CHARS,
): string {
  const shown = fitting(facts, chars);
  if (shown.length === 0) return knowledge;
  const title =
    language === 'en'
      ? 'Confirmed by the owner. Where other data or corrected answers say otherwise, this is right:'
      : 'Подтверждено владельцем. Если в других данных или исправленных ответах сказано иначе, верно это:';
  return [title, lines(shown), ...(knowledge ? ['', knowledge] : [])].join('\n');
}

/** Настройки агента с фактами: факты — в знаниях, правила — в «Как работать». */
export function withFacts(
  config: AssistantConfig,
  facts: readonly KnownFact[],
  chars = FACTS_PROMPT_CHARS,
): AssistantConfig {
  if (facts.length === 0) return config;
  const shown = fitting(facts, chars);
  const rules = shown.filter(({ kind }) => kind === 'rule');
  return {
    ...config,
    knowledge: knowledgeWithFacts(
      config.knowledge,
      shown.filter(({ kind }) => kind === 'fact'),
      config.language,
      chars,
    ),
    instructions: [config.instructions, lines(rules)].filter(Boolean).join('\n'),
  };
}

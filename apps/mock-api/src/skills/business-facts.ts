/**
 * Что бизнес рассказал своему агенту (docs/SKILLS_V4.md, 4.2): чем занимается, что знает и цены — услуги
 * записи клиентов и таблица владельца. Второго прайса в Ketner нет.
 */

import type { BuilderStore } from '../builder/store.js';
import { isToolConfig } from '../builder/types.js';
import type { CatalogReader } from '../builder/worker/catalog.js';
import { readWorkerSettings } from '../builder/worker/settings.js';
import type { FactStore } from '../knowledge/facts.js';
import type { BusinessFacts } from './offer-commands.js';

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export const businessFacts =
  (deps: {
    builder: () => Pick<BuilderStore, 'getSolution' | 'listSolutions' | 'getVersion'> | null;
    facts: () => Pick<FactStore, 'active'> | null;
    catalog: () => Pick<CatalogReader, 'items'> | null;
  }) =>
  async (userId: string, agentId: string | null): Promise<BusinessFacts> => {
    const builder = deps.builder();
    const agent = agentId
      ? await builder?.getSolution(userId, agentId)
      : (await builder?.listSolutions(userId))?.find(({ type }) => type === 'customer_bot');
    if (!builder || !agent) return { purpose: '', knowledge: '', prices: [], pricesFailed: false };
    const [version, facts] = await Promise.all([
      builder.getVersion(userId, agent.id, agent.activeVersion ?? agent.currentVersion),
      deps.facts()?.active(userId, agent.id) ?? [],
    ]);
    const config = version?.config;
    const own = config && !isToolConfig(config) ? config : null;
    const settings = readWorkerSettings(agent.bot?.worker);
    const reader = settings?.catalog ? deps.catalog() : null;
    let pricesFailed = false;
    const rows = reader
      ? await reader
          .items(userId, agent.id, settings!.catalog!)
          .then(({ items }) => items)
          .catch((error: unknown) => {
            console.warn(`[skills] таблица цен не прочитана: ${errorName(error)}`);
            pricesFailed = true;
            return [];
          })
      : [];
    return {
      purpose: own?.purpose ?? agent.name,
      // Правила владельца — первыми: длинное описание обрежется.
      knowledge: [...facts.map(({ text }) => text), own?.knowledge ?? ''].join('\n').trim(),
      prices: [
        ...(settings?.services ?? []).map(({ name, price }) => ({
          name,
          price: price ?? null,
          unit: null,
        })),
        ...rows.map(({ name, price, unit }) => ({ name, price, unit })),
      ],
      pricesFailed,
    };
  };

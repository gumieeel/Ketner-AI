/**
 * Владелец включает передачу сделок в CRM и один раз проверяет, какой этап какому соответствует
 * (docs/SKILLS_V4.md, 2.1).
 */

import type { CrmLink } from './crm-link.js';
import type { CrmStore } from './crm-store.js';
import {
  CRM_STAGES,
  suggestStages,
  type CrmKind,
  type CrmPipeline,
  type CrmStage,
} from './crm-stages.js';

export interface CrmSetupDeps {
  store: () => CrmStore | null;
  link: (userId: string) => Promise<CrmLink | null>;
  /** Включён шаблон «Заявка → amoCRM»: он уже создаёт сделки по заявкам. */
  templateOn: (userId: string) => boolean;
  now?: () => number;
}

export interface CrmView {
  /** Какая CRM подключена; `null` — никакой. */
  crm: CrmKind | null;
  account: string | null;
  enabled: boolean;
  /** Код, почему сделки сейчас не уходят; `null` — всё в порядке. */
  problem: string | null;
}

export interface CrmStagesView {
  pipelines: Array<
    Pick<CrmPipeline, 'id' | 'name' | 'stages'> & { suggested: Record<CrmStage, string> }
  >;
  /** Сохранённый выбор или предложение по названиям. */
  pipelineId: number;
  stages: Record<CrmStage, string>;
}

export type CrmChoice =
  { enabled: false } | { enabled: true; pipelineId: number; stages: Record<CrmStage, string> };

type Failure = { ok: false; code: string };

export class CrmSetup {
  constructor(private readonly deps: CrmSetupDeps) {}

  async view(userId: string): Promise<CrmView> {
    const store = this.deps.store();
    const saved = (await store?.settings(userId)) ?? null;
    const link = await this.deps.link(userId);
    const on = saved?.enabled === true;
    if (!store || (!link && !on)) {
      return { crm: null, account: null, enabled: false, problem: null };
    }
    if (!link) {
      return { crm: saved!.kind, account: saved!.account, enabled: true, problem: 'disconnected' };
    }
    const enabled = on && saved.kind === link.kind && saved.account === link.account;
    const problem = !enabled
      ? null
      : this.deps.templateOn(userId)
        ? 'template_on'
        : await store.problem(userId);
    return { crm: link.kind, account: link.account, enabled, problem };
  }

  /** Воронки прямо из CRM и выбранные этапы. Воронка без открытых этапов не подходит. */
  private async load(
    userId: string,
  ): Promise<{ ok: true; link: CrmLink; pipelines: CrmPipeline[] } | Failure> {
    const link = await this.deps.link(userId);
    if (!link) return { ok: false, code: 'disconnected' };
    const loaded = await link.pipelines();
    if (!loaded.ok) return loaded;
    const pipelines = loaded.value.filter(
      ({ stages, won, lost }) => stages.length > 0 && won !== '' && lost !== '',
    );
    return pipelines.length > 0
      ? { ok: true, link, pipelines }
      : { ok: false, code: 'no_pipeline' };
  }

  async stages(userId: string): Promise<{ ok: true; value: CrmStagesView } | Failure> {
    const loaded = await this.load(userId);
    if (!loaded.ok) return loaded;
    const { link, pipelines } = loaded;
    const saved = await this.deps.store()!.settings(userId);
    const same = saved?.kind === link.kind && saved.account === link.account ? saved : null;
    const pipeline = pipelines.find(({ id }) => id === same?.pipelineId) ?? pipelines[0]!;
    const known = new Set(pipeline.stages.map(({ id }) => id));
    // Этап из прежнего выбора удалили в CRM: предлагаем заново.
    const kept =
      same?.pipelineId === pipeline.id &&
      CRM_STAGES.every((stage) => known.has(same.stages[stage]));
    const chosen = kept ? same.stages : suggestStages(pipeline.stages);
    return {
      ok: true,
      value: {
        pipelines: pipelines.map(({ id, name, stages }) => ({
          id,
          name,
          stages,
          suggested: suggestStages(stages),
        })),
        pipelineId: pipeline.id,
        stages: {
          new: chosen.new,
          talking: chosen.talking,
          offered: chosen.offered,
          agreed: chosen.agreed,
        },
      },
    };
  }

  async save(userId: string, choice: CrmChoice): Promise<{ ok: true } | Failure> {
    const store = this.deps.store()!;
    const saved = await store.settings(userId);
    if (!choice.enabled) {
      if (saved) await store.saveSettings(userId, { ...saved, enabled: false });
      return { ok: true };
    }
    if (this.deps.templateOn(userId)) return { ok: false, code: 'template_on' };
    const loaded = await this.load(userId);
    if (!loaded.ok) return loaded;
    const { link, pipelines } = loaded;
    const pipeline = pipelines.find(({ id }) => id === choice.pipelineId);
    const known = new Set(pipeline?.stages.map(({ id }) => id));
    if (!pipeline || !CRM_STAGES.every((stage) => known.has(choice.stages[stage]))) {
      return { ok: false, code: 'stage_missing' };
    }
    const running = saved?.enabled && saved.kind === link.kind && saved.account === link.account;
    await store.saveSettings(userId, {
      enabled: true,
      kind: link.kind,
      account: link.account,
      pipelineId: pipeline.id,
      stages: { ...choice.stages, won: pipeline.won, lost: pipeline.lost },
      // Поправил этапы — сделки, которые уже шли, продолжают идти.
      since: running ? saved.since : new Date(this.deps.now?.() ?? Date.now()).toISOString(),
    });
    return { ok: true };
  }
}

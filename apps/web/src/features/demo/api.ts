import { API_BASE } from '@/lib/api-config';
import type { Language } from '@/features/preferences/preferences-store';

/**
 * Демо-агенты на главной (`/api/demo`, docs/DEMO_AGENTS.md): вымышленные бизнесы, без входа.
 * Сервер ничего не хранит — историю разговора держит страница и присылает целиком.
 */

export interface DemoAgent {
  id: string;
  /** Ниша: «Салон красоты», «Клиника»… */
  label: string;
  /** Вымышленное название с пометкой «(демо)». */
  name: string;
  greeting: string;
  quickReplies: string[];
}

export interface DemoTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface DemoReply {
  reply: string;
  offerContact: boolean;
}

/** Сколько вопросов посетитель задаёт одному демо-агенту: история не длиннее 12 сообщений. */
export const DEMO_MAX_QUESTIONS = 6;
/** Длина одного сообщения — как на сервере (routes/demo.ts). */
export const DEMO_MAX_CHARS = 500;

export class DemoApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/demo${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
    });
  } catch {
    throw new DemoApiError('network_error', '', 0);
  }
  const body = (await response.json().catch(() => null)) as
    (T & { error?: { code?: string; message?: string } }) | null;
  if (!response.ok || !body) {
    throw new DemoApiError(
      body?.error?.code ?? 'unknown_error',
      body?.error?.message ?? '',
      response.status,
    );
  }
  return body as T;
}

export async function fetchDemoAgents(language: Language): Promise<DemoAgent[]> {
  const body = await call<{ agents?: unknown }>(`/agents?language=${language}`);
  return Array.isArray(body.agents) ? (body.agents as DemoAgent[]) : [];
}

export function sendDemoMessage(
  id: string,
  language: Language,
  messages: DemoTurn[],
): Promise<DemoReply> {
  return call(`/agents/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ language, messages }),
  });
}

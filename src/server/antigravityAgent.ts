import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ANTIGRAVITY_BASE_URL, isGatewayKey } from './agentSetup.js';

export type AgEmit = (event: Record<string, unknown>) => void;

type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAiToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}

interface AgSession {
  messages: ChatMessage[];
  savedJob?: { id: string; encoded: string[] };
  updatedAt: number;
}

const SESSIONS = new Map<string, AgSession>();
const SESSION_TTL_MS = 60 * 60_000;
const MAX_SESSIONS = 20;
const MAX_TOOL_ROUNDS = 12;
const POLL_DELAYS_MS = [600, 1000, 1500, 2000, 3000];
const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;

function pruneSessions(): void {
  const now = Date.now();
  for (const [id, s] of SESSIONS) {
    if (now - s.updatedAt > SESSION_TTL_MS) SESSIONS.delete(id);
  }
  while (SESSIONS.size > MAX_SESSIONS) {
    const oldest = [...SESSIONS.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
    if (!oldest) break;
    SESSIONS.delete(oldest[0]);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('cancelled'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('cancelled')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseErrorMessage(raw: string, status: number): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    const msg = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message;
    if (msg) return msg;
  } catch { /* plain text */ }
  if (status === 401 || status === 403) return 'המפתח אינו תקין או פג תוקף. החליפו אותו בהגדרות ← עוזר AI';
  if (status === 429) return 'הגעתם למגבלת השימוש הזמנית בחשבון. נסו שוב מאוחר יותר או החליפו מודל';
  return `שגיאה מהשירות (${status}). נסו שוב בעוד רגע`;
}

export interface AntigravityJobOptions {
  apiKey: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  baseUrl?: string;
  timeoutMs?: number;
  pollDelaysMs?: number[];
}

export async function runAntigravityJob(opts: AntigravityJobOptions): Promise<Record<string, unknown>> {
  const key = opts.apiKey.trim();
  if (!isGatewayKey(key)) throw new Error('המפתח אינו מפתח של אמרי קודש או של Kiro.');
  const base = (opts.baseUrl ?? ANTIGRAVITY_BASE_URL).replace(/\/+$/, '');
  const jobId = randomUUID();
  const url = `${base}/jobs/${jobId}`;
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' };
  const payload = JSON.stringify(opts.body);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const delays = opts.pollDelaysMs ?? POLL_DELAYS_MS;
  const deadline = Date.now() + timeoutMs;

  let pending = false;
  let pollCount = 0;
  let failures = 0;

  const cancel = () => {
    void fetch(url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(6000) }).catch(() => {});
  };
  if (opts.signal?.aborted) throw new Error('הבקשה בוטלה.');
  opts.signal?.addEventListener('abort', cancel, { once: true });

  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        cancel();
        throw new Error('תם הזמן בהמתנה לתשובה משירות אמרי קודש.');
      }
      const stepTimeout = AbortSignal.timeout(Math.min(remaining, 35_000));
      const active = opts.signal ? AbortSignal.any([opts.signal, stepTimeout]) : stepTimeout;

      let res: Response;
      let text: string;
      try {
        res = await fetch(url, {
          method: pending ? 'GET' : 'POST',
          headers,
          body: pending ? undefined : payload,
          redirect: 'error',
          signal: active,
        });
        text = await res.text();
      } catch {
        if (opts.signal?.aborted) throw new Error('הבקשה בוטלה.');
        if (failures++ < (pending ? 6 : 2) && Date.now() < deadline) {
          await sleep(1500, opts.signal);
          continue;
        }
        throw new Error('החיבור לשירות אמרי קודש נכשל. בדקו את החיבור לאינטרנט ונסו שוב.');
      }

      const isHtml = /^\s*</.test(text) || !!res.headers.get('content-type')?.includes('text/html');
      if ((isHtml && (res.ok || res.status >= 500) || (pending && res.status === 404) || res.status === 502)
          && failures++ < 3 && Date.now() < deadline) {
        await sleep(1500, opts.signal);
        continue;
      }
      if (isHtml) {
        throw new Error(`החיבור לשירות אמרי קודש החזיר דף שגיאה (קוד ${res.status}). נסו שוב בעוד רגע`);
      }

      if (res.status === 202) {
        pending = true;
        failures = 0;
        let retryMs = delays[Math.min(pollCount, delays.length - 1)] ?? 2000;
        try {
          const parsed = JSON.parse(text) as { retry_after_ms?: unknown };
          if (typeof parsed.retry_after_ms === 'number' && parsed.retry_after_ms >= 250 && parsed.retry_after_ms <= 15_000) {
            retryMs = parsed.retry_after_ms;
          }
        } catch { /* ignore */ }
        pollCount++;
        await sleep(Math.min(retryMs, Math.max(200, deadline - Date.now())), opts.signal);
        continue;
      }

      if (!res.ok) {
        const err = new Error(parseErrorMessage(text, res.status)) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }

      let data: unknown;
      try { data = JSON.parse(text); } catch { data = null; }
      if (!data || typeof data !== 'object') throw new Error('תשובת השרת אינה תקינה.');
      const obj = data as Record<string, unknown>;
      if (obj.context_saved) obj.job = jobId;
      return obj;
    }
  } finally {
    opts.signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Anthropic / OpenAI with an API key: their OpenAI-compatible chat API (tools as tool_calls), straight to the provider.
 * One request per round; the conversation is kept here.
 */
export async function runDirectChat(opts: { baseUrl: string; apiKey: string; body: Record<string, unknown>; signal?: AbortSignal }): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(DEFAULT_JOB_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${opts.apiKey.trim()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(opts.body),
      redirect: 'error',
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
  } catch {
    if (opts.signal?.aborted) throw new Error('הבקשה בוטלה.');
    throw new Error('החיבור לספק נכשל. בדקו את החיבור לאינטרנט ונסו שוב.');
  }
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(parseErrorMessage(text, res.status)) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  try { return JSON.parse(text) as Record<string, unknown>; } catch { throw new Error('תשובת הספק אינה תקינה.'); }
}

class McpStdioClient {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = '';
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
    this.child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'MCP error'));
            else p.resolve(msg.result);
          }
        } catch { /* ignore non-JSON */ }
      }
    });
    this.child.on('close', () => {
      for (const [, p] of this.pending) p.reject(new Error('MCP server closed'));
      this.pending.clear();
    });
  }

  request(method: string, params: object = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close(): void {
    try { this.child.stdin.end(); } catch { /* ignore */ }
    if (this.child.exitCode == null) this.child.kill('SIGTERM');
  }
}

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface AntigravityChatParams {
  apiKey: string;
  model: string;
  systemPrompt: string;
  message: string;
  sessionId?: string;
  mcpServer: { command: string; args: string[]; env: NodeJS.ProcessEnv };
  skillsDir: string;
  skillNames: string[];
  emit: AgEmit;
  signal?: AbortSignal;
  /** Anthropic / OpenAI with an API key: straight to the provider instead of the imreykodesh.com job API. */
  directBaseUrl?: string;
  /** A tool on this computer (Codex / Antigravity CLI, localTools.ts) answers each round instead of an HTTP API. */
  complete?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export async function runAntigravityChat(params: AntigravityChatParams): Promise<void> {
  pruneSessions();
  const requested = params.sessionId?.replace(/^ag-/, '');
  const rawId = requested && /^[0-9a-f-]{8,64}$/i.test(requested) && SESSIONS.has(requested) ? requested : randomUUID();
  const fullSessionId = `ag-${rawId}`;
  const session: AgSession = SESSIONS.get(rawId) ?? {
    messages: [{ role: 'system', content: params.systemPrompt }],
    updatedAt: Date.now(),
  };
  SESSIONS.set(rawId, session);
  session.updatedAt = Date.now();
  // Keep system prompt fresh while preserving user/assistant/tool history.
  if (session.messages[0]?.role === 'system') session.messages[0].content = params.systemPrompt;
  session.messages.push({ role: 'user', content: params.message });

  params.emit({ type: 'session', sessionId: fullSessionId });

  const mcp = new McpStdioClient(params.mcpServer.command, params.mcpServer.args, params.mcpServer.env);
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'familycfo', version: '1.0.0' } });
    const listRes = await mcp.request('tools/list') as { tools?: { name: string; description?: string; inputSchema?: object }[] };
    const tools: OpenAiToolDef[] = (listRes?.tools ?? []).map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } },
    }));
    if (params.skillNames.length) {
      tools.push({
        type: 'function',
        function: {
          name: 'activate_skill',
          description: `Load a household guide/skill by name. Available skills: ${params.skillNames.join(', ')}`,
          parameters: { type: 'object', properties: { name: { type: 'string', enum: params.skillNames } }, required: ['name'] },
        },
      });
    }

    let lastWasTool = false;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const encoded = session.messages.map(m => JSON.stringify(m));
      const prior = session.savedJob;
      const canDelta = prior && prior.encoded.length < encoded.length && prior.encoded.every((line, i) => line === encoded[i]);
      const baseBody: Record<string, unknown> = {
        model: params.model,
        messages: session.messages,
        tools,
        tool_choice: 'auto',
        ...(params.directBaseUrl || params.complete ? {} : { save_context: true }),
      };
      const reqBody = canDelta && !params.directBaseUrl && !params.complete
        ? { ...baseBody, previous_job: prior.id, messages: session.messages.slice(prior.encoded.length) }
        : baseBody;

      let data: Record<string, unknown>;
      if (params.complete) {
        data = await params.complete(baseBody);
      } else if (params.directBaseUrl) {
        data = await runDirectChat({ baseUrl: params.directBaseUrl, apiKey: params.apiKey, body: baseBody, signal: params.signal });
      } else {
        try {
          data = await runAntigravityJob({ apiKey: params.apiKey, body: reqBody, signal: params.signal });
        } catch (err) {
          if (!canDelta || (err as { status?: number }).status !== 410) throw err;
          data = await runAntigravityJob({ apiKey: params.apiKey, body: baseBody, signal: params.signal });
        }
      }
      session.savedJob = typeof data.job === 'string' ? { id: data.job, encoded } : undefined;

      const choice = (data.choices as { message?: { content?: unknown; tool_calls?: OpenAiToolCall[] } }[] | undefined)?.[0]?.message;
      const text = typeof choice?.content === 'string' ? choice.content : '';
      const calls = Array.isArray(choice?.tool_calls) ? choice!.tool_calls : [];

      if (text.trim()) {
        if (lastWasTool) params.emit({ type: 'block' });
        lastWasTool = false;
        params.emit({ type: 'text', text });
      }

      if (!calls.length) {
        if (!text.trim()) throw new Error('השירות החזיר תשובה ריקה.');
        session.messages.push({ role: 'assistant', content: text });
        session.updatedAt = Date.now();
        params.emit({ type: 'done', sessionId: fullSessionId, error: null });
        return;
      }

      const normalizedCalls: OpenAiToolCall[] = calls.map((c, idx) => ({
        id: `ac_${String(c.id ?? `${Date.now().toString(36)}${idx}`).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 56)}`,
        type: 'function',
        function: { name: String(c.function?.name ?? ''), arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}) },
      }));
      session.messages.push({ role: 'assistant', content: text || null, tool_calls: normalizedCalls });

      for (const call of normalizedCalls) {
        const args = parseToolArgs(call.function.arguments);
        const toolName = call.function.name;
        lastWasTool = true;
        params.emit({
          type: 'tool',
          name: toolName === 'activate_skill' ? 'Skill' : toolName,
          input: toolName === 'activate_skill' ? { skill: args.name } : args,
        });

        let resultText = '';
        if (toolName === 'activate_skill') {
          const skill = String(args.name ?? '');
          const file = params.skillNames.includes(skill) ? join(params.skillsDir, skill, 'SKILL.md') : '';
          resultText = file && existsSync(file) ? readFileSync(file, 'utf8') : `unknown skill: ${skill}`;
        } else {
          try {
            const res = await mcp.request('tools/call', { name: toolName, arguments: args }) as { content?: { type?: string; text?: string }[] };
            resultText = (res?.content ?? []).map(c => c.text ?? '').filter(Boolean).join('\n') || '(empty)';
          } catch (err) {
            resultText = `Error: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        session.messages.push({ role: 'tool', tool_call_id: call.id, content: resultText });
      }
    }
    params.emit({ type: 'done', sessionId: fullSessionId, error: 'העוזר הגיע למספר המרבי של שלבי בדיקה. נסו לנסח שאלה ממוקדת יותר.' });
  } catch (err) {
    params.emit({ type: 'done', sessionId: fullSessionId, error: err instanceof Error ? err.message : String(err) });
  } finally {
    mcp.close();
  }
}

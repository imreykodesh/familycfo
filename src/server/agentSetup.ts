import { spawn, type ChildProcess } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { delimiter, dirname, join } from 'path';
import type { FastifyInstance } from 'fastify';
import { APP_DIR, IN_DESKTOP, dataPath } from '../paths.js';
import { findTool, toolModels, type LocalTool } from './localTools.js';

/**
 * Connecting the chat's AI tools from the app itself, without a terminal:
 * - Kiro CLI: found in its usual install folders (not only PATH); the account from `kiro-cli whoami`; sign-in with
 *   `kiro-cli login` (opens the browser, falls back to a device code); on Windows an install with the official script.
 * - Gemini CLI: shipped with the app (the @google/gemini-cli bundle, run by this Node / Electron's Node), signed in with
 *   a Gemini API key the user pastes once. The key is kept in a file in the data folder — not in the database, so
 *   neither the settings API nor the chat's read-only SQL can see it.
 */

const IS_WIN = process.platform === 'win32';

// ---- small process helper -------------------------------------------------------------------------------------------

function run(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    let out = '';
    let child: ChildProcess;
    try {
      child = spawn(command, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: homedir() });
    } catch (err) {
      resolve({ code: null, out: String(err) });
      return;
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.on('data', d => { out += d.toString(); });
    child.stderr?.on('data', d => { out += d.toString(); });
    child.on('error', err => { clearTimeout(timer); resolve({ code: null, out: String(err) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
  });
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '');

// ---- Kiro CLI -------------------------------------------------------------------------------------------------------

function kiroCandidates(): string[] {
  const exe = IS_WIN ? 'kiro-cli.exe' : 'kiro-cli';
  const home = homedir();
  const known = IS_WIN
    ? [
      ...[process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files'].filter(Boolean).map(p => join(p!, 'Kiro-Cli', exe)),
      join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Kiro-Cli', exe),
      join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'Kiro-Cli', exe),
      join(home, '.local', 'bin', exe),
    ]
    : [join(home, '.local', 'bin', exe), '/opt/homebrew/bin/kiro-cli', '/usr/local/bin/kiro-cli', '/usr/bin/kiro-cli'];
  const onPath = (process.env.PATH || '').split(delimiter).filter(Boolean).map(d => join(d, exe));
  return [...known, ...onPath];
}

/** The kiro-cli binary, or null when it isn't installed. KIRO_PATH overrides. */
export function findKiro(): string | null {
  if (process.env.KIRO_PATH) return existsSync(process.env.KIRO_PATH) ? process.env.KIRO_PATH : null;
  for (const c of kiroCandidates()) {
    try { if (statSync(c).isFile()) return c; } catch { /* not here */ }
  }
  return null;
}

/** Environment for kiro-cli: its own folder first on PATH (it starts kiro-cli-chat from there). */
export function kiroEnv(kiro: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, NO_COLOR: '1' };
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  env[key] = [dirname(kiro), env[key] ?? ''].join(delimiter);
  return env;
}

export interface KiroStatus { installed: boolean; loggedIn: boolean; account: string | null }
let kiroCache: { at: number; value: KiroStatus } | null = null;

async function kiroStatus(force = false): Promise<KiroStatus> {
  if (!force && kiroCache && Date.now() - kiroCache.at < 5000) return kiroCache.value;
  const kiro = findKiro();
  let value: KiroStatus = { installed: false, loggedIn: false, account: null };
  if (kiro) {
    const who = await run(kiro, ['whoami', '--format', 'json'], kiroEnv(kiro), 30_000);
    let account: string | null = null;
    try {
      const j = JSON.parse(stripAnsi(who.out).trim().split('\n').pop() || 'null') as Record<string, unknown> | null;
      if (j && typeof j === 'object') account = String(j.email ?? j.username ?? j.name ?? j.accountType ?? '') || null;
    } catch { /* plain text */ }
    value = { installed: true, loggedIn: who.code === 0, account: who.code === 0 ? account ?? 'מחובר' : null };
  }
  kiroCache = { at: Date.now(), value };
  return value;
}

export interface TaskState { state: 'idle' | 'running' | 'success' | 'error'; message?: string; url?: string; code?: string }

let kiroLogin: TaskState = { state: 'idle' };
let kiroLoginProc: ChildProcess | null = null;

function startKiroLogin(deviceFlow = false): TaskState {
  const kiro = findKiro();
  if (!kiro) return (kiroLogin = { state: 'error', message: 'Kiro CLI לא מותקן' });
  kiroLoginProc?.kill();
  kiroLogin = { state: 'running' };
  let out = '';
  const child = spawn(kiro, deviceFlow ? ['login', '--use-device-flow'] : ['login'], {
    env: kiroEnv(kiro), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: homedir(),
  });
  kiroLoginProc = child;
  const timer = setTimeout(() => child.kill(), 10 * 60_000);
  const onData = (d: Buffer) => {
    out = (out + stripAnsi(d.toString())).slice(-20_000);
    const url = out.match(/https?:\/\/[^\s"'<>]+/);
    const code = out.match(/Code:\s*([A-Z0-9]{3,}-[A-Z0-9]{3,})/i);
    if (url) kiroLogin.url = url[0];
    if (code) kiroLogin.code = code[1];
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', err => { kiroLogin = { state: 'error', message: err.message }; });
  child.on('close', code => {
    clearTimeout(timer);
    if (kiroLoginProc === child) kiroLoginProc = null;
    kiroCache = null;
    if (code === 0 || /already logged in/i.test(out)) { kiroLogin = { state: 'success' }; modelCache.delete('kiro'); }
    else if (!deviceFlow && /failed to open browser|use-device-flow/i.test(out)) startKiroLogin(true);
    else if (kiroLogin.state === 'running') {
      kiroLogin = { state: 'error', message: /network|connect|timed? ?out|ENOTFOUND|ECONN/i.test(out)
        ? 'אין חיבור לשרת ההתחברות של Kiro. בדקו את החיבור לאינטרנט ונסו שוב.'
        : 'ההתחברות לא הושלמה (הדפדפן נסגר או שתם הזמן). נסו שוב.' };
    }
  });
  return kiroLogin;
}

let kiroInstall: TaskState = { state: 'idle' };

/** Windows: the official installer (https://cli.kiro.dev/install.ps1) in an elevated PowerShell — one UAC prompt. */
function startKiroInstall(): TaskState {
  if (kiroInstall.state === 'running') return kiroInstall;
  if (!IS_WIN) return (kiroInstall = { state: 'error', message: 'התקנה אוטומטית זמינה רק בווינדוס. התקינו מ-kiro.dev/cli.' });
  kiroInstall = { state: 'running' };
  const dir = dataPath('setup');
  mkdirSync(dir, { recursive: true });
  const log = join(dir, 'kiro-install.log');
  const script = join(dir, 'install-kiro.ps1');
  writeFileSync(script, '\uFEFF' + [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    `& { irm 'https://cli.kiro.dev/install.ps1' | iex } *> '${log.replace(/'/g, "''")}'`,
    'exit $LASTEXITCODE',
  ].join('\r\n'));
  const inner = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`;
  const cmd = `$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '${inner.replace(/'/g, "''")}'; exit $p.ExitCode`;
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], process.env, 15 * 60_000).then(r => {
    kiroCache = null;
    kiroInstall = findKiro() ? { state: 'success' }
      : { state: 'error', message: r.code === 0 ? 'ההתקנה הסתיימה אבל Kiro CLI לא נמצא' : 'ההתקנה בוטלה או נכשלה (ייתכן שלא אושרה הרשאת מנהל)' };
  });
  return kiroInstall;
}

// ---- Gemini CLI -----------------------------------------------------------------------------------------------------

/** How to start Gemini CLI: the copy shipped with the app (run by this Node), else a `gemini` on PATH. */
export function geminiCommand(): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const bundled = [
    process.env.HOUSEHOLD_GEMINI_SCRIPT,
    join(APP_DIR, 'gemini-cli', 'bundle', 'gemini.js'), // the desktop app's resources
    join(APP_DIR, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js'), // from the repo
  ].find(p => p && existsSync(p));
  if (bundled) return { command: process.execPath, args: [bundled], env: IN_DESKTOP ? { ELECTRON_RUN_AS_NODE: '1' } : {} };
  return { command: 'gemini', args: [], env: {} };
}

const GEMINI_KEY_FILE = () => dataPath('secrets', 'gemini-api-key');

/** The Gemini API key: GEMINI_API_KEY env, else the one saved in the app (always trimmed). */
export function geminiApiKey(): string | null {
  const fromEnv = process.env.GEMINI_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  try { return readFileSync(GEMINI_KEY_FILE(), 'utf8').trim() || null; } catch { return null; }
}

/**
 * The AI server every Gemini call goes through, and only through it (a Cloudflare worker that picks AI Studio or
 * Vertex by the key it gets). The key is sent exactly as it would be sent to Google (x-goog-api-key); the Google-format
 * paths are under `<address>/v1beta`. The Gemini CLI gets the same address in GOOGLE_GEMINI_BASE_URL (agent.ts).
 * There is no fallback to Google: when the server doesn't answer, the user gets a clear error.
 */
export const GEMINI_SERVER_DEFAULT = 'https://imreykodesh.com/ai';
/** Personal Antigravity chat service on imreykodesh.com (`/a/chat/v1`, OpenAI-style jobs API). */
export const ANTIGRAVITY_BASE_URL = 'https://imreykodesh.com/a/chat/v1';
export const ANTIGRAVITY_CONNECT_URL = 'https://imreykodesh.com/ai-connect?provider=antigravity';
/** Local account keys from /ai-connect: Antigravity has no tag, Codex and Claude carry theirs. */
const ACCOUNT_KEY_RE = /^ikchat\.[a-z0-9-]{1,34}\.(?:gabi\.)?(?:(codex|claude)\.)?[a-f0-9]{64}$/;
const CODEX_KEY_RE = /\.codex\.[a-f0-9]{64}$/;
const KIRO_KEY_RE = /^ksk_[A-Za-z0-9_-]{16,512}$/;

export const accountKindOf = (key: string | null | undefined): 'antigravity' | 'codex' | 'claude' | null => {
  const m = ACCOUNT_KEY_RE.exec(String(key ?? '').trim());
  return m ? ((m[1] as 'codex' | 'claude' | undefined) ?? 'antigravity') : null;
};

/**
 * The chat's providers besides Gemini (user decision, 30.12.2026). API key: Kiro (ksk_, through imreykodesh.com),
 * Anthropic and OpenAI (their OpenAI-compatible chat API). Local account, only through imreykodesh.com/a/chat/v1:
 * Antigravity, Codex and Claude. Each key is kept in data/secrets/<provider>-key.
 */
export const KEY_PROVIDERS = ['kiro-api', 'anthropic', 'openai', 'antigravity', 'codex', 'claude-account'] as const;
export type KeyProvider = typeof KEY_PROVIDERS[number];
export const isKeyProvider = (p: string): p is KeyProvider => (KEY_PROVIDERS as readonly string[]).includes(p);
/** Answered through imreykodesh.com (job API); the others go straight to the provider. */
export const viaGateway = (p: string) => p === 'kiro-api' || p === 'antigravity' || p === 'codex' || p === 'claude-account';
export const DIRECT_BASE: Partial<Record<KeyProvider, string>> = { anthropic: 'https://api.anthropic.com/v1', openai: 'https://api.openai.com/v1' };

export function keyFits(provider: KeyProvider, raw: string | null | undefined): boolean {
  const key = String(raw ?? '').trim();
  if (!key) return false;
  if (provider === 'kiro-api') return KIRO_KEY_RE.test(key);
  const kind = accountKindOf(key);
  if (provider === 'anthropic' || provider === 'openai') return kind === null && !KIRO_KEY_RE.test(key) && /^[\x21-\x7e]{20,400}$/.test(key);
  return kind !== null && (kind === 'claude' ? 'claude-account' : kind) === provider;
}

const keyFile = (p: KeyProvider) => dataPath('secrets', `${p}-key`);
export function providerKey(p: KeyProvider): string | null {
  try { return readFileSync(keyFile(p), 'utf8').trim() || null; } catch { return null; }
}
function saveProviderKey(p: KeyProvider, key: string | null): void {
  for (const k of modelCache.keys()) if (k.startsWith(`${p}:`)) modelCache.delete(k);
  const file = keyFile(p);
  const trimmed = key?.trim() || null;
  if (!trimmed) { rmSync(file, { force: true }); return; }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, trimmed, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows: the user's own profile folder */ }
}

/** Until 30.12.2026 a local account key (ikchat.) could sit in the Gemini field: move it once to its own account. */
export function migrateAccountKey(): KeyProvider | null {
  if (process.env.GEMINI_API_KEY) return null;
  const key = geminiApiKey();
  const kind = accountKindOf(key);
  if (!key || !kind) return null;
  const target: KeyProvider = kind === 'claude' ? 'claude-account' : kind;
  if (!providerKey(target)) saveProviderKey(target, key);
  saveGeminiKey(null);
  return target;
}

export const isAccountChatKey = (key: string | null | undefined): boolean => !!key && ACCOUNT_KEY_RE.test(key.trim());
export const isCodexAccountKey = (key: string | null | undefined): boolean =>
  !!key && ACCOUNT_KEY_RE.test(key.trim()) && CODEX_KEY_RE.test(key.trim());
export const isAntigravityKey = (key: string | null | undefined): boolean => accountKindOf(key) === 'antigravity';
/** A key the imreykodesh.com chat service takes: a local account (ikchat.) or a Kiro API key (ksk_). */
export const isGatewayKey = (key: string | null | undefined): boolean => accountKindOf(key) !== null || KIRO_KEY_RE.test(String(key ?? '').trim());

export function selectAntigravityDefaultModel(models: { id: string }[]): string | null {
  const ids = models.map(m => m.id).filter(Boolean);
  if (!ids.length) return null;
  return ids.find(id => id.toLowerCase() === 'gemini-4-neon-medium')
    ?? ids.find(id => /^gemini-.*-medium$/i.test(id))
    ?? ids.find(id => /-medium$/i.test(id))
    ?? ids.find(id => /-low$/i.test(id))
    ?? ids[0];
}
/** Hosts an older setup may have saved (Render, Google, workers.dev, blocked ai.imreykodesh.com): replaced by the default. */
const OLD_GEMINI_HOSTS = /^(?:ai\.imreykodesh\.com|(?:.+\.)?(?:onrender\.com|workers\.dev|googleapis\.com))$/i;

/** A clean https address without a trailing slash, or null when the text can't be used. Old hosts → the default. */
export function normalizeGeminiServer(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 300) return null;
  let u: URL;
  try { u = new URL(text); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (OLD_GEMINI_HOSTS.test(u.hostname)) return GEMINI_SERVER_DEFAULT;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

const GEMINI_SERVER_FILE = () => dataPath('gemini-server.txt');

/** The AI server address: GEMINI_SERVER env, else the one saved in the app, else the default. */
export function geminiServer(): string {
  const fromEnv = normalizeGeminiServer(process.env.GEMINI_SERVER);
  if (fromEnv) return fromEnv;
  const file = GEMINI_SERVER_FILE();
  try {
    const raw = readFileSync(file, 'utf8').trim();
    const normalized = normalizeGeminiServer(raw);
    if (!normalized) return GEMINI_SERVER_DEFAULT;
    // Automatically persist migration when an older blocked/legacy host was saved on disk
    if (normalized === GEMINI_SERVER_DEFAULT && raw !== GEMINI_SERVER_DEFAULT) {
      try { rmSync(file, { force: true }); } catch { /* ignore cleanup error */ }
    }
    return normalized;
  } catch {
    return GEMINI_SERVER_DEFAULT;
  }
}

/** The base of the Google-format paths. */
export const geminiBase = () => `${geminiServer()}/v1beta`;

function saveGeminiServer(url: string | null): void {
  for (const k of modelCache.keys()) if (k.startsWith('gemini:')) modelCache.delete(k);
  const file = GEMINI_SERVER_FILE();
  if (!url || url === GEMINI_SERVER_DEFAULT) { rmSync(file, { force: true }); return; }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, url);
}

/** GET <address>/health must answer HTTP 200 with valid JSON {"status":"ok"} (catches NetFree 418 / HTML pages). */
export async function checkGeminiServer(url: string): Promise<string | null> {
  const host = new URL(url).host;
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10_000) });
    const j = await res.json().catch(() => null) as { status?: unknown } | null;
    if (res.status !== 200 || !j || j.status !== 'ok') return `השרת ${host} לא ענה כראוי (בדיקת החיים נכשלה)`;
    return null;
  } catch {
    return `השרת ${host} לא עונה. בדקו את הכתובת ואת החיבור לאינטרנט (או סינון)`;
  }
}

function saveGeminiKey(key: string | null): void {
  for (const k of modelCache.keys()) if (k.startsWith('gemini:')) modelCache.delete(k);
  const file = GEMINI_KEY_FILE();
  const trimmed = key?.trim() || null;
  if (!trimmed) { rmSync(file, { force: true }); return; }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, trimmed, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows: the user's own profile folder */ }
}

/** What people paste: the key with spaces / line breaks, in quotes, or as `GEMINI_API_KEY=…`. */
export function cleanGeminiKey(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^(export\s+)?(GEMINI_API_KEY|GOOGLE_API_KEY)\s*[=:]\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, '');
}

/** Generic key format check: 20–400 printable ASCII chars with no whitespace (accepts AIza…, AQ…, vx-…, password:key, sk-…). */
export const isValidGeminiKey = (key: string): boolean => /^[\x21-\x7e]{20,400}$/.test(key);

/** What the chat / the settings say when the key's Google project has no prepaid credit left (HTTP 402). */
export const GEMINI_NO_CREDIT = 'המפתח תקין, אבל ביתרת התשלום מראש (Prepay) של חשבון החיוב שלו ב-Google אין כסף, ולכן Google לא עונה. הזיכוי של התקופה החינמית של Google Cloud (300$) לא משלם על Gemini API. אפשר ליצור ב-aistudio.google.com/apikey מפתח בפרויקט בלי חשבון חיוב (המסלול החינמי, עם מגבלה יומית) ולהחליף אותו בהגדרות ← עוזר AI, או להוסיף כסף ב-aistudio.google.com/billing';
export const isGeminiNoCredit = (text: string) => /prepayment credits|credits are depleted|"code":\s*402/i.test(text);

/**
 * Explain a non-200 error from the Gemini relay (AI Studio or Vertex).
 * HTTP 403 / Google API Error: 403 is always a key / permission / billing error — never a NetFree block.
 */
export function explainGeminiApiError(status: number, body: string): 'invalid' | string {
  if (status === 402 || isGeminiNoCredit(body)) return GEMINI_NO_CREDIT;
  if (/API_KEY_INVALID|API key not valid|API key expired|UNAUTHENTICATED/i.test(body) || status === 401) return 'invalid';
  if (/SERVICE_DISABLED|has not been used|is disabled/i.test(body)) {
    return 'המפתח תקין, אבל ה-Gemini API לא מופעל בפרויקט שלו ב-Google. בדקו שהשירות מופעל או צרו מפתח חדש';
  }
  if (/location is not supported|FAILED_PRECONDITION/i.test(body)) return 'Google לא מאפשרת את ה-Gemini API מהמיקום הזה';
  if (status === 403 || /Google API Error:\s*403|PERMISSION_DENIED/i.test(body)) {
    return 'שגיאת מפתח, הרשאה או חיוב (403) מול Google / Vertex — זו אינה חסימת נטפרי. בדקו שהמפתח תקין, ללא הגבלות, ושחשבון החיוב וההרשאות מופעלים.';
  }
  if (status === 418 || /<!doctype html|<html/i.test(body)) {
    return `השרת (${new URL(geminiServer()).host}) החזיר תגובה לא תקינה (ייתכן חסימת סינון / נטפרי).`;
  }
  return `השרת החזיר שגיאה (${status}). נסו שוב בעוד רגע`;
}

/**
 * Ask the AI server whether the key works: the model list (free, also catches HTML/filter responses), then a tiny
 * generateContent probe (catches invalid Vertex keys, 403 billing/permission errors and 402 depleted credit).
 * If a model returns 404 (e.g. an AI Studio alias not present on Vertex), moves on to the next model from the list.
 */
export async function checkGeminiKey(key: string): Promise<'ok' | 'invalid' | 'offline' | string> {
  const trimmed = key.trim();
  if (isCodexAccountKey(trimmed)) {
    return 'המפתח שהוזן הוא מפתח קודקס, ואינו מתאים לשדה Gemini / אנטי גרביטי.';
  }
  if (isAntigravityKey(trimmed)) {
    try {
      const res = await fetch(`${ANTIGRAVITY_BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${trimmed}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      });
      const body = await res.text();
      if (/^\s*</.test(body) || res.headers.get('content-type')?.includes('text/html')) {
        return `שירות אמרי קודש החזיר דף שגיאה זמני (קוד ${res.status}). נסו שוב בעוד רגע`;
      }
      if (res.status === 401 || res.status === 403) return 'invalid';
      if (res.status !== 200) {
        try {
          const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
          const msg = typeof j.error === 'string' ? j.error : j.error?.message ?? j.message;
          if (msg) return msg;
        } catch { /* non-JSON */ }
        return `שגיאה בבדיקת מפתח אנטי גרביטי (${res.status}). נסו שוב בעוד רגע`;
      }
      let parsed: { data?: unknown[]; models?: unknown[] } | null = null;
      try { parsed = JSON.parse(body) as { data?: unknown[]; models?: unknown[] }; } catch { /* non-JSON */ }
      const list = parsed?.data ?? parsed?.models;
      if (!Array.isArray(list) || !list.length) return 'לא נמצאו מודלים בחשבון אנטי גרביטי.';
      return 'ok';
    } catch {
      return 'offline';
    }
  }
  try {
    const res = await fetch(`${geminiBase()}/models?pageSize=100`, {
      headers: { 'x-goog-api-key': trimmed }, signal: AbortSignal.timeout(15_000),
    });
    const body = await res.text();
    if (res.status !== 200) return explainGeminiApiError(res.status, body);

    type ModelsListResp = { models?: { name?: string; supportedGenerationMethods?: string[] }[] };
    let parsed: ModelsListResp | null = null;
    try { parsed = JSON.parse(body) as ModelsListResp; } catch { /* non-JSON (e.g. HTML block page) */ }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
      return `השרת (${new URL(geminiServer()).host}) החזיר תגובה לא תקינה (לא JSON). בדקו את כתובת השרת או הסינון`;
    }

    const fromList = parsed.models
      .filter(m => typeof m.name === 'string' && m.name.startsWith('models/gemini') && m.supportedGenerationMethods?.includes('generateContent'))
      .map(m => m.name!.replace(/^models\//, ''));
    const preferred = fromList.find(id => id === 'gemini-2.5-flash') ?? fromList.find(id => /flash/i.test(id)) ?? fromList[0];
    const probeModels = [...new Set([GEMINI_DEFAULT_MODEL, preferred, ...fromList].filter((m): m is string => !!m))].slice(0, 3);

    for (const model of probeModels) {
      const ask = await fetch(`${geminiBase()}/models/${model}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': trimmed, 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } }),
      }).catch(() => null);
      if (!ask) return 'ok';
      const askBody = await ask.text();
      if (ask.status === 200) {
        try { JSON.parse(askBody); return 'ok'; } catch {
          return `השרת (${new URL(geminiServer()).host}) החזיר תגובה לא תקינה (לא JSON). בדקו את כתובת השרת או הסינון`;
        }
      }
      // 404 on a model not available on Vertex: try the next model instead of stopping immediately
      if (ask.status === 404 || /Google API Error:\s*404|NOT_FOUND/i.test(askBody)) continue;
      if (ask.status === 402 || isGeminiNoCredit(askBody)) return GEMINI_NO_CREDIT;
      if (ask.status === 401 || /API_KEY_INVALID|API key not valid|API key expired|UNAUTHENTICATED/i.test(askBody)) return 'invalid';
      if (ask.status === 403 || /Google API Error:\s*403|PERMISSION_DENIED/i.test(askBody)) return explainGeminiApiError(403, askBody);
      if (ask.status === 418 || /<!doctype html|<html/i.test(askBody)) return explainGeminiApiError(ask.status, askBody);
      // other answers (a used-up daily quota 429, a busy model 503) don't make the key wrong: the chat explains them
      return 'ok';
    }
    return 'ok';
  } catch {
    return 'offline'; // no internet right now: keep the key, the chat will report it if it's wrong
  }
}

// ---- models -------------------------------------------------------------------------------------------------------

export interface AgentModel {
  id: string;
  name: string;
  description?: string;
  /** context window, tokens */
  contextTokens?: number;
  /** Kiro: credits per request relative to the base rate (e.g. 2 = twice) */
  rate?: number;
}
export interface ModelList { models: AgentModel[]; defaultModel: string | null; error?: string; source?: string }

const MODEL_CACHE_MS = 10 * 60_000;
const modelCache = new Map<string, { at: number; value: ModelList }>();
const cached = async (key: string, force: boolean, load: () => Promise<ModelList>): Promise<ModelList> => {
  const hit = modelCache.get(key);
  if (!force && hit && Date.now() - hit.at < MODEL_CACHE_MS) return hit.value;
  const value = await load();
  if (!value.error) modelCache.set(key, { at: Date.now(), value });
  return value;
};

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Kiro: `kiro-cli chat --list-models --format json` — the account's models right now, with credits and context (no credits used). */
async function kiroModelsFromCli(kiro: string): Promise<ModelList | null> {
  const r = await run(kiro, ['chat', '--list-models', '--format', 'json'], kiroEnv(kiro), 60_000);
  const line = stripAnsi(r.out).split('\n').map(l => l.trim()).reverse().find(l => l.startsWith('{'));
  if (r.code !== 0 || !line) return null;
  try {
    const j = JSON.parse(line) as { models?: Record<string, unknown>[]; default_model?: string };
    const models = (j.models ?? []).map(m => ({
      id: String(m.model_id ?? m.modelId ?? m.id ?? ''),
      name: String(m.model_name ?? m.name ?? m.model_id ?? m.id ?? ''),
      description: typeof m.description === 'string' ? m.description : undefined,
      contextTokens: num(m.context_window_tokens),
      rate: num(m.rate_multiplier),
    })).filter(m => m.id);
    return models.length ? { models, defaultModel: j.default_model ? String(j.default_model) : null, source: 'cli' } : null;
  } catch { return null; }
}

/** Kiro fallback: the models a new ACP session offers (`kiro-cli acp` → initialize → session/new). */
function kiroModelsFromAcp(kiro: string): Promise<ModelList | null> {
  return new Promise(resolve => {
    const child = spawn(kiro, ['acp'], { env: kiroEnv(kiro), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd: homedir() });
    let buf = '', done = false;
    const finish = (v: ModelList | null) => { if (done) return; done = true; clearTimeout(timer); child.kill(); resolve(v); };
    const timer = setTimeout(() => finish(null), 60_000);
    const send = (id: number, method: string, params: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdout.on('data', d => {
      buf += d.toString();
      let n: number;
      while ((n = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, n).trim();
        buf = buf.slice(n + 1);
        let m: { id?: number; result?: Record<string, any>; error?: unknown };
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          if (m.error) return finish(null);
          send(2, 'session/new', { cwd: homedir(), mcpServers: [] });
        } else if (m.id === 2) {
          const models = m.result?.models;
          if (m.error || !Array.isArray(models?.availableModels)) return finish(null);
          finish({
            models: models.availableModels.map((x: Record<string, unknown>) => ({
              id: String(x.modelId ?? x.id), name: String(x.name ?? x.modelId ?? x.id),
              description: typeof x.description === 'string' ? x.description : undefined,
            })),
            defaultModel: models.currentModelId ?? null,
            source: 'acp',
          });
        }
      }
    });
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'familycfo', version: '1' } });
  });
}

async function kiroModels(force: boolean): Promise<ModelList> {
  const kiro = findKiro();
  if (!kiro) return { models: [], defaultModel: null, error: 'Kiro CLI לא מותקן' };
  // signed out, these commands start a sign-in of their own (and wait for it): check first
  if (!(await kiroStatus(force)).loggedIn) return { models: [], defaultModel: null, error: 'Kiro לא מחובר — התחברו כדי לראות את המודלים' };
  return cached('kiro', force, async () => (await kiroModelsFromCli(kiro)) ?? (await kiroModelsFromAcp(kiro))
    ?? { models: [], defaultModel: null, error: 'Kiro לא החזיר רשימת מודלים. נסו שוב בעוד רגע' });
}

/** The models of a local account or a Kiro API key, from imreykodesh.com (no tokens used). */
async function gatewayModels(provider: KeyProvider, force: boolean): Promise<ModelList> {
  const key = providerKey(provider);
  if (!key) return { models: [], defaultModel: null, error: 'הדביקו את המפתח כדי לראות את המודלים' };
  if (!keyFits(provider, key)) return { models: [], defaultModel: null, error: 'המפתח השמור שייך לספק אחר. החליפו אותו' };
  {
    return cached(`${provider}:${key.slice(-6)}`, force, async () => {
      try {
        const res = await fetch(`${ANTIGRAVITY_BASE_URL}/models`, {
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(25_000),
        });
        const body = await res.text();
        if (/^\s*</.test(body) || res.headers.get('content-type')?.includes('text/html')) {
          return { models: [], defaultModel: null, error: `שירות אמרי קודש החזיר דף שגיאה זמני (קוד ${res.status})` };
        }
        if (res.status === 401 || res.status === 403) {
          return { models: [], defaultModel: null, error: provider === 'kiro-api' ? 'מפתח ה-API של Kiro אינו תקין או שבוטל' : 'המפתח אינו תקין או פג תוקף - הנפיקו מפתח חדש באתר אמרי קודש' };
        }
        if (res.status !== 200) {
          return { models: [], defaultModel: null, error: `שגיאה בטעינת המודלים משירות אמרי קודש (${res.status})` };
        }
        const j = JSON.parse(body) as { data?: { id?: string; name?: string }[]; models?: { id?: string; name?: string }[] };
        const raw = j.data ?? j.models ?? [];
        const models: AgentModel[] = raw
          .map(m => ({ id: String(m.id ?? m.name ?? '').trim(), name: String(m.name ?? m.id ?? '').trim() }))
          .filter(m => m.id);
        return { models, defaultModel: selectAntigravityDefaultModel(models), source: 'imreykodesh' };
      } catch {
        return { models: [], defaultModel: null, error: 'אין חיבור לשירות אמרי קודש (imreykodesh.com) כרגע' };
      }
    });
  }
}

/** Anthropic / OpenAI with an API key: their own model list, chat models only, newest first. */
async function directModels(provider: 'anthropic' | 'openai', force: boolean): Promise<ModelList> {
  const key = providerKey(provider);
  if (!key) return { models: [], defaultModel: null, error: 'הדביקו מפתח API כדי לראות את המודלים' };
  return cached(`${provider}:${key.slice(-6)}`, force, async () => {
    try {
      const res = await fetch(provider === 'anthropic' ? 'https://api.anthropic.com/v1/models?limit=100' : 'https://api.openai.com/v1/models', {
        headers: provider === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 401 || res.status === 403) return { models: [], defaultModel: null, error: 'המפתח נדחה (לא תקין או פג תוקף)' };
      if (res.status !== 200) return { models: [], defaultModel: null, error: `שגיאה בטעינת המודלים (${res.status})` };
      const j = await res.json() as { data?: { id: string; display_name?: string; created?: number }[] };
      const rows = (j.data ?? []).filter(m => provider === 'anthropic'
        ? m.id.startsWith('claude')
        : /^(gpt-|o\d|chatgpt-)/.test(m.id) && !/embedding|whisper|tts|dall-e|realtime|audio|transcribe|image|search|moderation|instruct|-oss/i.test(m.id));
      if (provider === 'openai') rows.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
      const models = rows.map(m => ({ id: m.id, name: m.display_name ?? m.id }));
      const stable = models.filter(m => !/preview|latest|exp/.test(m.id));
      const pref = provider === 'anthropic' ? /sonnet/ : /^gpt-\d+(\.\d+)?(-[a-z]+)?$/;
      return { models, defaultModel: (stable.find(m => pref.test(m.id)) ?? stable[0] ?? models[0])?.id ?? null, source: 'api' };
    } catch {
      return { models: [], defaultModel: null, error: 'אין חיבור לספק כרגע' };
    }
  });
}

/** Gemini: the models the key may use (Google's model list; no tokens used), only those that can chat. */
async function geminiModels(force: boolean): Promise<ModelList> {
  const key = geminiApiKey();
  if (!key) return { models: [], defaultModel: null, error: 'הזינו מפתח Gemini API כדי לראות את המודלים' };
  if (accountKindOf(key)) {
    return { models: [], defaultModel: null, error: 'זה מפתח של חשבון מקומי מאמרי קודש. בחרו את החשבון שלו תחת "חשבון מקומי".' };
  }
  return cached(`gemini:${key.slice(-6)}`, force, async () => {
    try {
      const res = await fetch(`${geminiBase()}/models?pageSize=1000`, {
        headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20_000),
      });
      if (res.status !== 200) {
        const body = await res.text().catch(() => '');
        const msg = explainGeminiApiError(res.status, body);
        return { models: [], defaultModel: null, error: msg === 'invalid' ? 'המפתח לא תקין או פג תוקף — בדקו בהגדרות ← עוזר AI' : msg };
      }
      const j = await res.json().catch(() => null) as { models?: { name: string; displayName?: string; description?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[] } | null;
      if (!j || !Array.isArray(j.models)) {
        return { models: [], defaultModel: null, error: `השרת (${new URL(geminiServer()).host}) החזיר תגובה לא תקינה (לא JSON)` };
      }
      const models = (j.models ?? [])
        .filter(m => m.name.startsWith('models/gemini') && m.supportedGenerationMethods?.includes('generateContent'))
        // speech / image / live / embedding variants can't answer a text chat with tools
        .filter(m => !/(embed|aqa|imagen|veo|tts|image|audio|speech|live|realtime|native|robotics|computer-use|learnlm|gemma|banana|lyria|music|transcri|diffusion|vision)/i.test(m.name))
        .map(m => ({ id: m.name.replace(/^models\//, ''), name: m.displayName ?? m.name, description: m.description, contextTokens: m.inputTokenLimit }))
        .sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }));
      // Live list only (30.12.2026): the newest stable Flash of the key's own list.
      const stable = models.filter(m => !/preview|exp|latest/.test(m.id));
      return { models, defaultModel: (stable.find(m => /flash(?!-lite)/.test(m.id)) ?? stable[0] ?? models[0])?.id ?? null, source: 'api' };
    } catch {
      return { models: [], defaultModel: null, error: `אין חיבור לשרת ה-AI (${new URL(geminiServer()).host}) כרגע` };
    }
  });
}

/**
 * The model the chat uses when none was picked. Not the CLI's own default (gemini-2.5-pro): a free API key usually has
 * no quota for Pro, so the chat would fail out of the box. The \-latest\ alias follows Google's current Flash.
 */
export const GEMINI_DEFAULT_MODEL = 'gemini-flash-latest';

/** A tool on this computer (Claude Code, Codex, Antigravity): the models of its own sign-in. Empty choice = its default. */
async function localToolModels(tool: LocalTool, force: boolean): Promise<ModelList> {
  if (!findTool(tool)) return { models: [], defaultModel: null, error: 'התוכנה לא מותקנת במחשב הזה (או שאינה ב-PATH). אחרי ההתקנה וההתחברות צריך להפעיל מחדש את האפליקציה' };
  return cached(`local:${tool}`, force, async () => {
    try {
      return { models: await toolModels(tool), defaultModel: null, source: 'tool' };
    } catch (err) {
      return { models: [], defaultModel: null, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export type ListProvider = 'gemini' | 'kiro' | LocalTool | KeyProvider;
export const LIST_PROVIDERS: readonly string[] = ['gemini', 'kiro', 'claude', 'codex-cli', 'agy-cli', ...KEY_PROVIDERS];
export async function listModels(provider: ListProvider, force = false): Promise<ModelList> {
  if (provider === 'gemini') return geminiModels(force);
  if (provider === 'kiro') return kiroModels(force);
  if (provider === 'claude' || provider === 'codex-cli' || provider === 'agy-cli') return localToolModels(provider, force);
  if (provider === 'anthropic' || provider === 'openai') return directModels(provider, force);
  return gatewayModels(provider, force);
}

/** Setting key of the model chosen for a provider (empty / missing = the tool's own default). */
export const modelSettingKey = (provider: string) => `agent_model_${provider}`;
export const MODEL_SETTING_KEYS = ['agent_model_claude', 'agent_model_gemini', 'agent_model_kiro', 'agent_model_codex-cli', 'agent_model_agy-cli', ...KEY_PROVIDERS.map(p => `agent_model_${p}`)];
export const isModelId = (v: string) => /^[\w.:/@-]{0,120}$/.test(v);

// ---- routes ---------------------------------------------------------------------------------------------------------

export function agentSetupRoutes(app: FastifyInstance): void {
  app.get('/api/agent/setup', async req => {
    const force = (req.query as { refresh?: string }).refresh === '1';
    migrateAccountKey();
    const gemini = geminiCommand();
    const key = geminiApiKey();
    return {
      // the tools on this computer: Kiro with its sign-in state and the buttons' tasks, the others found or not
      kiro: { ...(await kiroStatus(force)), login: kiroLogin, install: kiroInstall },
      tools: { claude: !!findTool('claude'), 'codex-cli': !!findTool('codex-cli'), 'agy-cli': !!findTool('agy-cli') },
      keys: Object.fromEntries(KEY_PROVIDERS.map(p => {
        const k = providerKey(p);
        return [p, { hasKey: !!k, hint: k ? k.slice(-4) : null, fits: keyFits(p, k) }];
      })),
      gemini: {
        bundled: gemini.command !== 'gemini',
        hasKey: !!key,
        keyType: key ? 'gemini' : null,
        keyFromEnv: !!process.env.GEMINI_API_KEY,
        server: geminiServer(),
        serverIsDefault: geminiServer() === GEMINI_SERVER_DEFAULT,
        serverFromEnv: !!normalizeGeminiServer(process.env.GEMINI_SERVER),
      },
    };
  });

  app.get('/api/agent/models', async (req, reply) => {
    const q = req.query as { provider?: string; refresh?: string };
    if (!LIST_PROVIDERS.includes(String(q.provider))) return reply.code(400).send({ error: `provider must be one of ${LIST_PROVIDERS.join(', ')}` });
    return listModels(q.provider as ListProvider, q.refresh === '1');
  });

  // The key of a provider besides Gemini: must belong to it, then checked by reading its model list.
  app.put('/api/agent/key/:provider', async (req, reply) => {
    const provider = (req.params as { provider: string }).provider;
    if (!isKeyProvider(provider)) return reply.code(400).send({ error: 'ספק לא מוכר' });
    const key = cleanGeminiKey(String((req.body as { key?: unknown } | null)?.key ?? ''));
    if (!keyFits(provider, key)) {
      return reply.code(400).send({ error: provider === 'kiro-api' ? 'נדרש מפתח API של Kiro (מתחיל ב-ksk_), שנוצר ב-app.kiro.dev'
        : viaGateway(provider) ? 'נדרש המפתח האישי של החשבון הזה מאתר אמרי קודש (ikchat.…). מפתח של ספק אחר אינו מתאים'
          : 'זה לא נראה כמו מפתח API של הספק הזה (מפתח ikchat. או ksk_ שייך לספק אחר)' });
    }
    const before = providerKey(provider);
    saveProviderKey(provider, key);
    const list = await listModels(provider, true);
    if (list.error && /נדחה|אינו תקין|בוטל/.test(list.error)) {
      saveProviderKey(provider, before);
      return reply.code(400).send({ error: list.error });
    }
    return { ok: true, verified: !list.error };
  });
  app.delete('/api/agent/key/:provider', async (req, reply) => {
    const provider = (req.params as { provider: string }).provider;
    if (!isKeyProvider(provider)) return reply.code(400).send({ error: 'ספק לא מוכר' });
    saveProviderKey(provider, null);
    return { ok: true };
  });

  app.post('/api/agent/kiro/login', async req => startKiroLogin((req.body as { deviceFlow?: boolean } | null)?.deviceFlow === true));
  app.post('/api/agent/kiro/install', async () => startKiroInstall());

  app.put('/api/agent/gemini/key', async (req, reply) => {
    const key = cleanGeminiKey(String((req.body as { key?: unknown } | null)?.key ?? ''));
    // Accept any key format (AIza…, AQ…, vx-…, password:key, sk-…) and let the AI server route it
    if (accountKindOf(key) || KIRO_KEY_RE.test(key)) {
      return reply.code(400).send({ error: 'המפתח שייך לספק אחר: מפתח ikchat. שייך לחשבון המקומי שלו, ומפתח ksk_ ל-Kiro' });
    }
    if (!isValidGeminiKey(key)) {
      return reply.code(400).send({ error: 'זה לא נראה כמו מפתח תקין (נדרשים 20–400 תווים ללא רווחים, למשל AIza… / AQ… / vx-…)' });
    }
    const check = await checkGeminiKey(key);
    if (check === 'invalid') return reply.code(400).send({ error: 'המפתח נדחה (לא תקין או פג תוקף). ודאו שהעתקתם אותו במלואו ונסו שוב' });
    if (check !== 'ok' && check !== 'offline') return reply.code(400).send({ error: check });
    saveGeminiKey(key);
    return { ok: true, verified: check === 'ok' };
  });
  // The AI server of the Gemini calls: checked with its /health first; empty / null = the default address.
  app.put('/api/agent/gemini/server', async (req, reply) => {
    const raw = (req.body as { url?: unknown } | null)?.url;
    const url = raw === null || raw === undefined || String(raw).trim() === '' ? GEMINI_SERVER_DEFAULT : normalizeGeminiServer(raw);
    if (!url) return reply.code(400).send({ error: `כתובת השרת לא תקינה. היא חייבת להתחיל ב-https:// (למשל ${GEMINI_SERVER_DEFAULT})` });
    const bad = await checkGeminiServer(url);
    if (bad) return reply.code(400).send({ error: bad });
    saveGeminiServer(url);
    return { ok: true, server: geminiServer() };
  });
  app.delete('/api/agent/gemini/key', async () => { saveGeminiKey(null); return { ok: true }; });
}

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';

interface TaskState { state: 'idle' | 'running' | 'success' | 'error'; message?: string; url?: string; code?: string }

interface SetupStatus {
  kiro: { installed: boolean; loggedIn: boolean; account: string | null; login: TaskState; install: TaskState };
  tools: Record<'claude' | 'codex-cli' | 'agy-cli', boolean>;
  keys: Record<string, { hasKey: boolean; hint: string | null; fits: boolean }>;
  gemini: { bundled: boolean; hasKey: boolean; keyType?: 'gemini' | 'antigravity' | null; keyFromEnv: boolean; server: string; serverIsDefault: boolean; serverFromEnv: boolean };
}

interface AgentModel { id: string; name: string; description?: string; contextTokens?: number; rate?: number }
interface ModelList { models: AgentModel[]; defaultModel: string | null; error?: string; source?: string }

const tokens = (n: number) => (n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}K`);

/**
 * The provider's models, as its own tool / account lists them right now, and the one the chat uses.
 * Empty choice = the tool's default. Saved per provider (agent_model_<provider>).
 */
export function ModelPicker({ provider, value, onChange }: { provider: string; value: string; onChange: (id: string) => void }) {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['agent-models', provider],
    queryFn: () => api.get<ModelList>(`/agent/models?provider=${provider}`),
    staleTime: 5 * 60_000,
  });
  const refresh = useMutation({
    mutationFn: () => api.get<ModelList>(`/agent/models?provider=${provider}&refresh=1`),
    onSuccess: data => qc.setQueryData(['agent-models', provider], data),
  });
  const data = list.data;
  const models = data?.models ?? [];
  const loading = list.isLoading || refresh.isPending;
  // a saved model the list no longer offers (plan changed, model retired): keep showing it so it can be changed
  const missing = value && !models.some(m => m.id === value) && !loading && models.length > 0;
  const defaultName = data?.defaultModel ? (models.find(m => m.id === data.defaultModel)?.name ?? data.defaultModel) : null;
  const selected = models.find(m => m.id === value);

  return (
    <div className="mt-4 max-w-3xl space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">מודל</span>
        <select className="input max-w-md" dir="ltr" value={value} disabled={loading && !models.length} onChange={e => onChange(e.target.value)}>
          <option value="">{`אוטומטי מהרשימה${defaultName ? ` (${defaultName})` : ''}`}</option>
          {missing && <option value={value}>{`${value} — לא זמין יותר`}</option>}
          {models.map(m => (
            <option key={m.id} value={m.id}>
              {[m.name !== m.id ? `${m.name} (${m.id})` : m.id, m.rate != null ? `×${m.rate} קרדיטים` : null, m.contextTokens ? `${tokens(m.contextTokens)} הקשר` : null]
                .filter(Boolean).join(' · ')}
            </option>
          ))}
        </select>
        <button className="btn btn-sm" disabled={loading} onClick={() => refresh.mutate()}>{loading ? 'טוען…' : 'רענן רשימה'}</button>
      </div>
      {data?.error && <p className="text-amber-700">{data.error}</p>}
      {list.isError && <p className="text-red-600">{(list.error as Error).message}</p>}
      {missing && <p className="text-amber-700">המודל שנבחר לא מופיע עכשיו ברשימה של החשבון. בחרו מודל אחר או את ברירת המחדל.</p>}
      {selected?.description && <p className="text-zinc-500">{selected.description}</p>}
      {models.length > 0 && <p className="text-xs text-zinc-500">הרשימה היא מה שהמפתח או החשבון שלך מאפשרים כרגע, ישירות מהספק.</p>}
    </div>
  );
}

const Dot = ({ ok }: { ok: boolean }) => <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${ok ? 'bg-green-500' : 'bg-amber-500'}`} />;

function useSetup() {
  return useQuery({
    queryKey: ['agent-setup'],
    queryFn: () => api.get<SetupStatus>('/agent/setup'),
    // while a sign-in / install runs, keep checking until it ends
    refetchInterval: q => {
      const k = q.state.data?.kiro;
      return k && (k.login.state === 'running' || k.install.state === 'running') ? 2000 : false;
    },
  });
}

const KEY_INFO: Record<string, { label: string; placeholder: string; page: string; pageLabel: string; note?: string }> = {
  anthropic: { label: 'מפתח API של Anthropic', placeholder: 'sk-ant-…', page: 'https://platform.claude.com/settings/keys', pageLabel: 'יצירת מפתח ב-Claude Console' },
  openai: { label: 'מפתח API של OpenAI', placeholder: 'sk-…', page: 'https://platform.openai.com/api-keys', pageLabel: 'יצירת מפתח ב-OpenAI' },
  'kiro-api': { label: 'מפתח API של Kiro', placeholder: 'ksk_…', page: 'https://app.kiro.dev', pageLabel: 'יצירת מפתח ב-Kiro', note: 'דורש מנוי Kiro בתשלום. Kiro עונה דרך שרת אמרי קודש, בלי להתקין דבר.' },
  antigravity: { label: 'מפתח אישי מאמרי קודש', placeholder: 'ikchat.…', page: 'https://imreykodesh.com/ai-connect?provider=antigravity', pageLabel: 'חיבור החשבון והנפקת מפתח' },
  codex: { label: 'מפתח אישי מאמרי קודש', placeholder: 'ikchat.…', page: 'https://imreykodesh.com/ai-connect?provider=codex', pageLabel: 'חיבור החשבון והנפקת מפתח' },
  'claude-account': { label: 'מפתח אישי מאמרי קודש', placeholder: 'ikchat.…', page: 'https://imreykodesh.com/ai-connect?provider=claude', pageLabel: 'חיבור החשבון והנפקת מפתח', note: 'נדרש מנוי Claude בתשלום. לפי תנאי Anthropic, שימוש במנוי מחוץ לכלים שלה עלול להוביל לחסימת החשבון.' },
};

/** The key of a provider besides Gemini (API key, or the personal key of a local account). */
export function KeySetup({ provider }: { provider: string }) {
  const qc = useQueryClient();
  const setup = useSetup();
  const [key, setKey] = useState('');
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['agent-setup'] });
    qc.invalidateQueries({ queryKey: ['agent-models'] });
  };
  const save = useMutation({ mutationFn: (k: string) => api.put(`/agent/key/${provider}`, { key: k }), onSuccess: () => { setKey(''); refresh(); } });
  const remove = useMutation({ mutationFn: () => api.del(`/agent/key/${provider}`), onSuccess: refresh });
  const info = KEY_INFO[provider];
  const state = setup.data?.keys?.[provider];
  if (!info) return null;
  if (!state) return <p className="text-sm text-zinc-500">בודק…</p>;
  if (state.hasKey && state.fits) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Dot ok />{`מחובר (מפתח שמסתיים ב-${state.hint}). אפשר לשאול בצ׳אט (✨).`}
        <button className="btn btn-sm" onClick={() => remove.mutate()}>החלף מפתח</button>
      </div>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <p className="flex items-center gap-2"><Dot ok={false} />{state.hasKey ? 'המפתח השמור שייך לספק אחר. הדביקו את המפתח הנכון:' : `${info.label}:`}
        <a className="underline" href={info.page} target="_blank" rel="noreferrer">{info.pageLabel}</a></p>
      {info.note && <p className="text-xs text-zinc-500">{info.note}</p>}
      <div className="flex max-w-xl gap-2">
        <input className="input" dir="ltr" type="password" placeholder={info.placeholder} value={key} onChange={e => setKey(e.target.value)} autoComplete="off" />
        <button className="btn btn-primary" disabled={!key.trim() || save.isPending} onClick={() => save.mutate(key.trim())}>{save.isPending ? 'בודק…' : 'שמור'}</button>
      </div>
      {save.isError && <p className="text-red-600">{(save.error as Error).message}</p>}
    </div>
  );
}

/** Kiro: installed? signed in? — with buttons that do it from here (no terminal). */
export function KiroSetup() {
  const qc = useQueryClient();
  const setup = useSetup();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['agent-setup'] });
    qc.invalidateQueries({ queryKey: ['agent-models'] });
  };
  const login = useMutation({ mutationFn: (deviceFlow: boolean) => api.post('/agent/kiro/login', { deviceFlow }), onSuccess: refresh });
  const install = useMutation({ mutationFn: () => api.post('/agent/kiro/install', {}), onSuccess: refresh });
  const k = setup.data?.kiro;
  if (!k) return <p className="text-sm text-zinc-500">בודק את Kiro…</p>;

  if (!k.installed) {
    return (
      <div className="space-y-2 text-sm">
        <p className="flex items-center gap-2"><Dot ok={false} />Kiro CLI לא מותקן במחשב.</p>
        <button className="btn btn-primary" disabled={k.install.state === 'running'} onClick={() => install.mutate()}>
          {k.install.state === 'running' ? 'מתקין… (אשרו את חלון ההרשאות של Windows)' : 'התקן את Kiro'}
        </button>
        {k.install.state === 'error' && <p className="text-red-600">{k.install.message}</p>}
      </div>
    );
  }
  if (k.loggedIn) {
    return (
      <p className="flex items-center gap-2 text-sm"><Dot ok />מחובר ל-Kiro{k.account ? <> בתור <b dir="ltr">{k.account}</b></> : null}. אפשר לשאול בצ׳אט (✨).</p>
    );
  }
  const running = k.login.state === 'running';
  return (
    <div className="space-y-2 text-sm">
      <p className="flex items-center gap-2"><Dot ok={false} />Kiro מותקן אבל לא מחובר.</p>
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={running} onClick={() => login.mutate(false)}>
          {running ? 'ממתין להתחברות בדפדפן…' : 'התחבר ל-Kiro'}
        </button>
        {!running && <button className="btn" onClick={() => login.mutate(true)}>התחבר עם קוד</button>}
      </div>
      {running && k.login.url && (
        <p>אם הדפדפן לא נפתח: <a className="underline" href={k.login.url} target="_blank" rel="noreferrer" dir="ltr">{k.login.url}</a>
          {k.login.code && <> · קוד: <b dir="ltr">{k.login.code}</b></>}</p>
      )}
      {k.login.state === 'error' && <p className="text-red-600">{k.login.message}</p>}
    </div>
  );
}

const TOOL_INFO: Record<'claude' | 'codex-cli' | 'agy-cli', { name: string; how: string }> = {
  claude: { name: 'Claude Code', how: 'אפליקציית Claude לבדה לא מספיקה. ב-Windows מריצים ב-PowerShell: irm https://claude.ai/install.ps1 | iex, ואז מקלידים claude ומתחברים עם המנוי.' },
  'codex-cli': { name: 'Codex', how: 'אפליקציית שולחן העבודה לבדה לא מספיקה. ב-Windows מריצים ב-PowerShell: irm https://chatgpt.com/codex/install.ps1 | iex, ואז מקלידים codex login עם חשבון ChatGPT.' },
  'agy-cli': { name: 'Antigravity', how: 'אפליקציית Antigravity לבדה לא מספיקה. ב-Windows מריצים ב-PowerShell: irm https://antigravity.google/cli/install.ps1 | iex, ואז מקלידים agy ומתחברים.' },
};

/** A tool on this computer besides Kiro: found or not, and how to get it. */
export function LocalToolSetup({ tool }: { tool: 'claude' | 'codex-cli' | 'agy-cli' }) {
  const qc = useQueryClient();
  const setup = useSetup();
  const found = setup.data?.tools?.[tool];
  if (setup.data == null) return <p className="text-sm text-zinc-500">בודק את התוכנה…</p>;
  const info = TOOL_INFO[tool];
  return (
    <div className="space-y-2 text-sm">
      {found
        ? <p className="flex items-center gap-2"><Dot ok />{info.name} נמצא במחשב. הוא עונה עם החשבון שמחובר בו. אם הוא לא מחובר, הצ׳אט יגיד את זה.</p>
        : <p className="flex items-center gap-2"><Dot ok={false} />{info.name} לא נמצא במחשב.</p>}
      {!found && <p className="text-zinc-600">{info.how} אחר כך צריך להפעיל מחדש את האפליקציה.</p>}
      <button className="btn btn-sm" onClick={() => { qc.invalidateQueries({ queryKey: ['agent-setup'] }); qc.invalidateQueries({ queryKey: ['agent-models'] }); }}>בדיקה שוב</button>
    </div>
  );
}

/** The AI server every Gemini call goes through (a setting; empty = the default address). */
function GeminiServerField({ server, isDefault, fromEnv }: { server: string; isDefault: boolean; fromEnv: boolean }) {
  const qc = useQueryClient();
  const [url, setUrl] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (u: string) => api.put('/agent/gemini/server', { url: u }),
    onSuccess: () => { setUrl(null); qc.invalidateQueries({ queryKey: ['agent-setup'] }); qc.invalidateQueries({ queryKey: ['agent-models'] }); },
  });
  const value = url ?? server;
  return (
    <div className="space-y-1 text-sm">
      <label className="block text-zinc-600">כתובת שרת ה-AI {isDefault ? '(ברירת מחדל)' : '(מותאמת)'}</label>
      <div className="flex max-w-xl gap-2">
        <input className="input" dir="ltr" type="text" value={value} disabled={fromEnv} onChange={e => setUrl(e.target.value)} autoComplete="off" spellCheck={false} />
        <button className="btn" disabled={fromEnv || save.isPending || value.trim() === server} onClick={() => save.mutate(value.trim())}>{save.isPending ? 'בודק…' : 'שמור'}</button>
        {!isDefault && !fromEnv && <button className="btn" disabled={save.isPending} onClick={() => save.mutate('')}>ברירת מחדל</button>}
      </div>
      <p className="text-xs text-zinc-500">כל הקריאות ל-Gemini, והמפתח, נשלחות רק לשרת הזה, והוא מעביר אותן לגוגל (לפי סוג המפתח){fromEnv ? '. הכתובת נקבעה במשתנה הסביבה GEMINI_SERVER' : ''}.</p>
      {save.isError && <p className="text-red-600">{(save.error as Error).message}</p>}
    </div>
  );
}

/** Gemini: shipped with the app; needs only an API key, pasted once. */
export function GeminiSetup() {
  const qc = useQueryClient();
  const setup = useSetup();
  const [key, setKey] = useState('');
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['agent-setup'] });
    qc.invalidateQueries({ queryKey: ['agent-models'] });
  };
  const save = useMutation({ mutationFn: (k: string) => api.put('/agent/gemini/key', { key: k }), onSuccess: () => { setKey(''); refresh(); } });
  const remove = useMutation({ mutationFn: () => api.del('/agent/gemini/key'), onSuccess: refresh });
  const g = setup.data?.gemini;
  if (!g) return <p className="text-sm text-zinc-500">בודק את Gemini…</p>;

  if (g.hasKey) {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Dot ok />Gemini מחובר עם מפתח API. אפשר לשאול בצ׳אט (✨).
          {!g.keyFromEnv && <button className="btn btn-sm" onClick={() => remove.mutate()}>החלף מפתח</button>}
        </div>
        <GeminiServerField server={g.server} isDefault={g.serverIsDefault} fromEnv={g.serverFromEnv} />
      </div>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <p className="flex items-center gap-2"><Dot ok={false} />צריך מפתח Gemini API: פתחו את <a className="underline" href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer" dir="ltr">aistudio.google.com/apikey</a>, צרו מפתח והדביקו כאן. חשבון Antigravity נבחר תחת ״חשבון מקומי״.</p>
      <div className="flex max-w-xl gap-2">
        <input className="input" dir="ltr" type="password" placeholder="AIza… / AQ… / vx-…" value={key} onChange={e => setKey(e.target.value)} autoComplete="off" />
        <button className="btn btn-primary" disabled={!key.trim() || save.isPending} onClick={() => save.mutate(key.trim())}>שמור</button>
      </div>
      {save.isError && <p className="text-red-600">{(save.error as Error).message}</p>}
      <GeminiServerField server={g.server} isDefault={g.serverIsDefault} fromEnv={g.serverFromEnv} />
      {!g.bundled && <p className="text-xs text-zinc-500">Gemini CLI לא נמצא בהתקנה הזו. להתקנתו יש להתקין מחדש את הגרסה האחרונה.</p>}
    </div>
  );
}

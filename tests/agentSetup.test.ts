import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GEMINI_NO_CREDIT,
  GEMINI_SERVER_DEFAULT,
  checkGeminiKey,
  checkGeminiServer,
  cleanGeminiKey,
  explainGeminiApiError,
  isValidGeminiKey,
  normalizeGeminiServer,
} from '../src/server/agentSetup.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cleanGeminiKey', () => {
  it('keeps only the key from what people paste', () => {
    expect(cleanGeminiKey('  AIzaSyABC_def-123  \n')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('"AIzaSyABC_def-123"')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('GEMINI_API_KEY=AIzaSyABC_def-123')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('export GEMINI_API_KEY="AIzaSy ABC_def-123"')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('\uFEFFAQ.Ab8RN6abc.def')).toBe('AQ.Ab8RN6abc.def');
  });
});

describe('isValidGeminiKey', () => {
  it('accepts any key format (AIza, AQ, vx-, password:key, sk-) of length 20-400 printable ASCII', () => {
    for (const k of [
      'AIzaSyDummyKeyValue1234567890',
      'AQ.Ab8RN6abc_def.1234567890',
      'vx-abcdef12345678901234',
      'mypassword:mysecretkey12345',
      'sk-1234567890abcdefghij',
    ]) {
      expect(isValidGeminiKey(k)).toBe(true);
    }
  });
  it('rejects too short, whitespace, non-ASCII, or overly long keys', () => {
    for (const bad of ['short', 'has space in key 123456789', 'מפתח_בעברית_12345678901234', 'a'.repeat(401)]) {
      expect(isValidGeminiKey(bad)).toBe(false);
    }
  });
});

describe('normalizeGeminiServer', () => {
  it('accepts a clean https address and drops the trailing slash', () => {
    expect(normalizeGeminiServer('https://imreykodesh.com/ai/')).toBe('https://imreykodesh.com/ai');
    expect(normalizeGeminiServer('  https://example.org/ai  ')).toBe('https://example.org/ai');
  });
  it('replaces an old Render / Google / workers.dev / ai.imreykodesh.com address with the default', () => {
    for (const old of [
      'https://x.onrender.com',
      'https://generativelanguage.googleapis.com/v1beta',
      'https://aiplatform.googleapis.com',
      'https://a.b.workers.dev',
      'https://ai.imreykodesh.com',
      'https://ai.imreykodesh.com/v1beta',
    ]) {
      expect(normalizeGeminiServer(old)).toBe(GEMINI_SERVER_DEFAULT);
    }
  });
  it('rejects anything that is not a plain https address', () => {
    for (const bad of ['http://imreykodesh.com/ai', 'https://u:p@imreykodesh.com/ai', 'not a url', '', undefined, 5]) {
      expect(normalizeGeminiServer(bad)).toBeNull();
    }
  });
});

describe('explainGeminiApiError', () => {
  it('treats 403 / Google API Error: 403 as a key/permission/billing error and not NetFree', () => {
    const msg = explainGeminiApiError(403, 'Google API Error: 403 PERMISSION_DENIED');
    expect(msg).toContain('403');
    expect(msg).toContain('אינה חסימת נטפרי');
  });
  it('maps 401 to invalid and 402 to no-credit', () => {
    expect(explainGeminiApiError(401, 'UNAUTHENTICATED')).toBe('invalid');
    expect(explainGeminiApiError(402, 'credits are depleted')).toBe(GEMINI_NO_CREDIT);
  });
  it('detects 418 / HTML filter block pages', () => {
    expect(explainGeminiApiError(418, '<html>Blocked</html>')).toContain('נטפרי');
  });
});

describe('checkGeminiServer', () => {
  it('accepts HTTP 200 with valid JSON {"status":"ok"}', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), { status: 200 })));
    expect(await checkGeminiServer(GEMINI_SERVER_DEFAULT)).toBeNull();
  });
  it('rejects 418 or HTML block pages even if status is 200', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>NetFree</html>', { status: 200 })));
    expect(await checkGeminiServer(GEMINI_SERVER_DEFAULT)).toBeTruthy();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>Blocked</html>', { status: 418 })));
    expect(await checkGeminiServer(GEMINI_SERVER_DEFAULT)).toBeTruthy();
  });
});

describe('checkGeminiKey', () => {
  it('falls back to the next model on Vertex 404 instead of stopping immediately', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response('Google API Error: 404 NOT_FOUND', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [] }), { status: 200 }));
    vi.stubGlobal('fetch', mockFetch);
    expect(await checkGeminiKey('AQ.valid_vertex_key_1234567890')).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('catches invalid Vertex key (401) and billing/permission error (403) during generateContent probe', async () => {
    const modelsOk = () => new Response(JSON.stringify({
      models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }],
    }), { status: 200 });

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(modelsOk())
      .mockResolvedValueOnce(new Response('UNAUTHENTICATED', { status: 401 })));
    expect(await checkGeminiKey('AQ.bad_vertex_key_1234567890')).toBe('invalid');

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(modelsOk())
      .mockResolvedValueOnce(new Response('Google API Error: 403 PERMISSION_DENIED', { status: 403 })));
    const err403 = await checkGeminiKey('AQ.forbidden_key_1234567890');
    expect(err403).toContain('403');
    expect(err403).toContain('אינה חסימת נטפרי');
  });

  it('rejects HTML block pages returned with status 200', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>Blocked</html>', { status: 200 })));
    const err = await checkGeminiKey('AQ.any_key_123456789012345678');
    expect(err).not.toBe('ok');
    expect(err).not.toBe('offline');
  });
});

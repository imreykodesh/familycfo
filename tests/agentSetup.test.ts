import { describe, expect, it } from 'vitest';
import { GEMINI_SERVER_DEFAULT, cleanGeminiKey, normalizeGeminiServer } from '../src/server/agentSetup.js';

describe('cleanGeminiKey', () => {
  it('keeps only the key from what people paste', () => {
    expect(cleanGeminiKey('  AIzaSyABC_def-123  \n')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('"AIzaSyABC_def-123"')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('GEMINI_API_KEY=AIzaSyABC_def-123')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('export GEMINI_API_KEY="AIzaSy ABC_def-123"')).toBe('AIzaSyABC_def-123');
    expect(cleanGeminiKey('\uFEFFAQ.Ab8RN6abc.def')).toBe('AQ.Ab8RN6abc.def');
  });
});

describe('normalizeGeminiServer', () => {
  it('accepts a clean https address and drops the trailing slash', () => {
    expect(normalizeGeminiServer('https://imreykodesh.com/ai/')).toBe('https://imreykodesh.com/ai');
    expect(normalizeGeminiServer('  https://example.org/ai  ')).toBe('https://example.org/ai');
  });
  it('replaces an old Render / Google / workers.dev address with the default', () => {
    for (const old of ['https://x.onrender.com', 'https://generativelanguage.googleapis.com/v1beta', 'https://aiplatform.googleapis.com', 'https://a.b.workers.dev']) {
      expect(normalizeGeminiServer(old)).toBe(GEMINI_SERVER_DEFAULT);
    }
  });
  it('rejects anything that is not a plain https address', () => {
    for (const bad of ['http://imreykodesh.com/ai', 'https://u:p@imreykodesh.com/ai', 'not a url', '', undefined, 5]) {
      expect(normalizeGeminiServer(bad)).toBeNull();
    }
  });
});

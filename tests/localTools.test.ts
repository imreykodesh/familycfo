import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { findTool, localChat, readToolCalls, toolModels, toolPrompt } from '../src/server/localTools.js';

const tools = [{ type: 'function' as const, function: { name: 'sql', description: 'run a query', parameters: { type: 'object' } } }];

describe('tool calls as text (the imreykodesh.com contract)', () => {
  it('reads one JSON object of tool calls, and nothing else', () => {
    const found = readToolCalls('{"tool_calls":[{"name":"sql","arguments":{"q":"select 1"}}]}', ['sql']);
    expect(found && 'calls' in found && found.calls[0].function).toEqual({ name: 'sql', arguments: '{"q":"select 1"}' });
    expect(readToolCalls('just an answer', ['sql'])).toBeNull();
    expect(readToolCalls('{"tool_calls":[{"name":"rm","arguments":{}}]}', ['sql'])).toEqual({ error: true });
  });
  it('puts the rules, the tools and the conversation in one prompt', () => {
    const p = toolPrompt([{ role: 'user', content: 'כמה הוצאתי?' }], tools);
    expect(p).toContain('never run commands');
    expect(p).toContain('"name":"sql"');
    expect(p).toContain('כמה הוצאתי?');
  });
});

// A fake `codex` on PATH: lists models, asks for the sql tool first, then answers.
describe('Codex CLI on this computer', () => {
  let dir = '';
  let oldPath = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fake-codex-'));
    const script = join(dir, 'codex');
    writeFileSync(script, `#!/bin/sh
if [ "$1" = "debug" ]; then echo '{"models":[{"slug":"gpt-6","display_name":"GPT-6"},{"slug":"x","visibility":"hide"}]}'; exit 0; fi
input=$(cat)
case "$input" in
  *'"role":"tool"'*) echo 'הוצאת 120 ש"ח' ;;
  *) echo '{"tool_calls":[{"name":"sql","arguments":{"q":"select 1"}}]}' ;;
esac
for a in "$@"; do [ "$a" = "--model" ] && echo "model-flag" >&2; done
exit 0
`);
    chmodSync(script, 0o755);
    oldPath = process.env.PATH ?? '';
    process.env.PATH = dir + delimiter + oldPath;
  });
  afterEach(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is found, lists the models of its sign-in and answers in two rounds', async () => {
    if (process.platform === 'win32') return;
    expect(findTool('codex-cli')).toBe(join(dir, 'codex'));
    expect(await toolModels('codex-cli')).toEqual([{ id: 'gpt-6', name: 'GPT-6' }]);
    const first = await localChat('codex-cli', '', { messages: [{ role: 'user', content: 'כמה?' }], tools }) as { choices: { message: Record<string, any> }[] };
    expect(first.choices[0].message.tool_calls[0].function.name).toBe('sql');
    const second = await localChat('codex-cli', 'gpt-6', {
      messages: [{ role: 'user', content: 'כמה?' }, first.choices[0].message, { role: 'tool', tool_call_id: 'c', content: '120' }], tools,
    }) as { choices: { message: Record<string, any> }[] };
    expect(second.choices[0].message.content).toBe('הוצאת 120 ש"ח');
  });

  it('is found in its install folder when PATH does not have it', () => {
    const win = process.platform === 'win32';
    const key = win ? 'LOCALAPPDATA' : 'HOME';
    const old = process.env[key];
    process.env[key] = dir;
    process.env.PATH = '';
    try {
      const folder = win ? join(dir, 'agy', 'bin') : join(dir, '.local', 'bin');
      mkdirSync(folder, { recursive: true });
      const exe = join(folder, win ? 'agy.exe' : 'agy');
      writeFileSync(exe, '');
      expect(findTool('agy-cli')).toBe(exe);
    } finally {
      if (old === undefined) delete process.env[key]; else process.env[key] = old;
    }
  });
  it('says clearly when a tool is not installed', async () => {
    process.env.PATH = dir;
    await expect(toolModels('agy-cli')).rejects.toThrow('לא מותקנת');
  });
});

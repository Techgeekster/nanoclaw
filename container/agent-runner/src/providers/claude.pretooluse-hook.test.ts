import { beforeEach, describe, expect, it } from 'bun:test';

import { noteAgentText, noteUserText, preToolUseHook, setUserRequestedFable } from './claude.js';

const run = (tool_name: string, tool_input: Record<string, unknown>) =>
  preToolUseHook({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, {
    signal: new AbortController().signal,
  }) as Promise<{ continue?: boolean; hookSpecificOutput?: { permissionDecision?: string } }>;

describe('PreToolUse hook: sub-agent model ban', () => {
  beforeEach(() => setUserRequestedFable(false));

  it('allows Fable once the user has asked for it', async () => {
    setUserRequestedFable(true);
    expect(await run('Agent', { prompt: 'x', model: 'fable' })).toEqual({ continue: true });
  });

  it('allows Fable after the agent asked and the user said yes', async () => {
    noteAgentText('Want me to run this sub-agent on Fable?');
    noteUserText('yes please');
    expect(await run('Agent', { prompt: 'x', model: 'fable' })).toEqual({ continue: true });
  });

  it('still denies Fable when the user declines the agent question', async () => {
    noteAgentText('Want me to run this sub-agent on Fable?');
    noteUserText("no, don't");
    const result = await run('Agent', { prompt: 'x', model: 'fable' });
    expect(result.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('does not treat a bare yes as approval when the agent never mentioned Fable', async () => {
    noteAgentText('Want me to run this on Opus?');
    noteUserText('yes');
    const result = await run('Agent', { prompt: 'x', model: 'fable' });
    expect(result.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it.each(['fable', 'claude-fable-5', 'Claude-Fable-5'])('denies an Agent call on %s', async (model) => {
    const result = await run('Agent', { prompt: 'x', model });
    expect(result.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies the older Task tool name too', async () => {
    const result = await run('Task', { prompt: 'x', model: 'fable' });
    expect(result.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it.each(['haiku', 'sonnet', 'opus', 'claude-opus-5', undefined])('lets %s through', async (model) => {
    const result = await run('Agent', { prompt: 'x', model });
    expect(result).toEqual({ continue: true });
  });

  it('ignores a model field on other tools', async () => {
    const result = await run('Read', { file_path: '/x', model: 'fable' });
    expect(result).toEqual({ continue: true });
  });
});

import { describe, expect, it } from 'vitest';

import { seed } from './fork-seed-agent-permissions.js';

describe('fork-seed-agent-permissions', () => {
  it('locks Robert to his mail, Drive, sign-in and model hosts and leaves the others asking', () => {
    const data = seed([
      { folder: 'robert', name: 'Robert' },
      { folder: 'dm-with-tia', name: 'Ruby' },
    ]);
    expect(data.agents['dm-with-tia']).toEqual({ unlisted: 'ask', rules: [] });
    expect(data.agents.robert.unlisted).toBe('never');
    expect(data.agents.robert.rules.map((r) => r.host)).toEqual([
      'gmail.googleapis.com',
      'www.googleapis.com',
      'oauth2.googleapis.com',
      'accounts.google.com',
      'api.anthropic.com',
    ]);
    expect(data.agents.robert.rules.every((r) => r.level === 'allow')).toBe(true);
    expect(data.research).toEqual([]);
  });
});

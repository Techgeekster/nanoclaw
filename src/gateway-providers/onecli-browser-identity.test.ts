/** Fork: the agent's credential-free browser identity (FORK-README "Browser identity"). */
import { describe, expect, it, vi } from 'vitest';

import {
  browserAgentIdentifier,
  browserAgentName,
  emptinessProblem,
  ensureBrowserIdentity,
  proxyAuthorizationFromUrl,
  type BrowserIdentityClient,
} from './onecli-browser-identity.js';

const COMPANION_TOKEN = 'aoc_companion0123456789abcdef';

/** A OneCLI 1.45 API as the throwaway e2e instance answers it, for one fresh companion agent. */
function api(overrides: Record<string, unknown> = {}, agent: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    '/v1/agents': [
      { id: 'id-default', identifier: 'default', isDefault: true, secretMode: 'selective', accessToken: 'aoc_default' },
      { id: 'id-main', identifier: 'ag-1', isDefault: false, secretMode: 'selective', accessToken: 'aoc_main' },
      {
        id: 'id-browser',
        identifier: 'ag-1-browser',
        isDefault: false,
        secretMode: 'selective',
        accessToken: COMPANION_TOKEN,
        ...agent,
      },
    ],
    '/v1/agents/id-browser/effective-credentials': {
      agentId: 'id-browser',
      mode: 'selective',
      secrets: [],
      connections: [],
    },
    '/v1/agents/id-browser/grants': { agentId: 'id-browser', mode: 'grants', connections: [], secrets: [] },
    '/v1/vaults': [],
    ...overrides,
  };
  return vi.fn(async (path: string) => {
    if (!(path in answers)) throw new Error(`unexpected ${path}`);
    const value = answers[path];
    if (value instanceof Error) throw value;
    return value;
  });
}

function client(fetchJson = api(), proxy = `http://x:${COMPANION_TOKEN}@host.docker.internal:10255`) {
  return {
    ensureAgent: vi.fn(async () => ({ created: false })),
    proxyUrl: vi.fn(async () => proxy),
    fetchJson,
  } satisfies BrowserIdentityClient;
}

describe('browser agent naming', () => {
  it('is <identifier>-browser, and stays a valid OneCLI identifier for long ones', () => {
    expect(browserAgentIdentifier('ag-1a1770d8-18e1-43b1-a89d-34f19052f3d6')).toBe(
      'ag-1a1770d8-18e1-43b1-a89d-34f19052f3d6-browser',
    );
    const long = `ag-${'a'.repeat(47)}`;
    const id = browserAgentIdentifier(long);
    expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,49}$/);
    expect(id.endsWith('-browser')).toBe(true);
    expect(browserAgentIdentifier(`${long}b`)).not.toBe(id);
    expect(browserAgentName('Ruby')).toBe('Ruby (browser)');
  });
});

describe('proxyAuthorizationFromUrl', () => {
  it('is what an HTTP client would send, and never puts the token in an error', () => {
    expect(proxyAuthorizationFromUrl('http://x:aoc_t@onecli:10255').header).toBe(
      `Basic ${Buffer.from('x:aoc_t').toString('base64')}`,
    );
    expect(() => proxyAuthorizationFromUrl('http://onecli:10255')).toThrow(/without a credential/);
    expect(() => proxyAuthorizationFromUrl('not a url aoc_secret')).toThrow(/^((?!aoc_secret).)*$/);
  });
});

describe('emptinessProblem (OneCLI 1.45)', () => {
  it('accepts a fresh companion with nothing attached', async () => {
    expect(await emptinessProblem(api(), 'ag-1-browser')).toBe('');
  });

  it('refuses whatever could inject: grants, effective rules, another secret mode, the default agent, a vault', async () => {
    const secret = { secretId: 's1', name: 'Supabase secret', type: 'generic', scope: 'project' };
    const cases: Array<[Parameters<typeof api>[0], Parameters<typeof api>[1], RegExp]> = [
      [{ '/v1/agents/id-browser/grants': { mode: 'grants', connections: [], secrets: [secret] } }, {}, /grants/],
      [
        { '/v1/agents/id-browser/grants': { mode: 'grants', connections: [{ connectionId: 'c1' }], secrets: [] } },
        {},
        /grants/,
      ],
      // A rule on a user or group, or a project-wide target: only effective-credentials shows it.
      [
        { '/v1/agents/id-browser/effective-credentials': { mode: 'selective', secrets: [secret], connections: [] } },
        {},
        /effective-credentials/,
      ],
      [
        { '/v1/agents/id-browser/effective-credentials': { mode: 'selective', secrets: [], connections: [{}] } },
        {},
        /effective-credentials/,
      ],
      [
        { '/v1/agents/id-browser/effective-credentials': { mode: 'all', secrets: [], connections: [] } },
        {},
        /effective/,
      ],
      [{ '/v1/agents/id-browser/effective-credentials': { mode: 'selective' } }, {}, /effective/],
      [{}, { secretMode: 'all' }, /secret mode "all"/],
      [{}, { secretMode: undefined }, /secret mode null/],
      [{}, { isDefault: true }, /default agent/],
      [{}, { isDefault: undefined }, /default agent/],
      [{ '/v1/vaults': [{ provider: 'bitwarden' }] }, {}, /vault/],
      [{}, { identifier: 'someone-else' }, /not found/],
    ];
    for (const [overrides, agent, problem] of cases) {
      expect(await emptinessProblem(api(overrides, agent), 'ag-1-browser'), String(problem)).toMatch(problem);
    }
  });

  it('throws (callers refuse) when OneCLI cannot be asked or answers something else', async () => {
    await expect(
      emptinessProblem(api({ '/v1/vaults': new Error('OneCLI /v1/vaults returned 500') }), 'ag-1-browser'),
    ).rejects.toThrow(/500/);
    await expect(emptinessProblem(api({ '/v1/agents': { nope: true } }), 'ag-1-browser')).rejects.toThrow(/list/);
  });
});

describe('ensureBrowserIdentity', () => {
  it('ensures the companion, checks it is empty, and returns its own proxy credential', async () => {
    const c = client();
    const header = await ensureBrowserIdentity(c, { identifier: 'ag-1', name: 'Robert' });
    expect(c.ensureAgent).toHaveBeenCalledWith({ identifier: 'ag-1-browser', name: 'Robert (browser)' });
    expect(c.proxyUrl).toHaveBeenCalledWith('ag-1-browser');
    expect(header).toBe(`Basic ${Buffer.from(`x:${COMPANION_TOKEN}`).toString('base64')}`);
  });

  it('refuses a companion that is not empty before asking for its credential', async () => {
    const c = client(api({ '/v1/agents/id-browser/grants': { connections: [], secrets: [{ secretId: 's' }] } }));
    await expect(ensureBrowserIdentity(c, { identifier: 'ag-1', name: 'Robert' })).rejects.toThrow(/grants/);
    expect(c.proxyUrl).not.toHaveBeenCalled();
  });

  it('refuses a proxy URL that carries another agent’s token, the main or default one included', async () => {
    for (const token of ['aoc_main', 'aoc_default']) {
      const c = client(api(), `http://x:${token}@host.docker.internal:10255`);
      const attempt = ensureBrowserIdentity(c, { identifier: 'ag-1', name: 'Robert' });
      await expect(attempt).rejects.toThrow(/does not carry that agent's token/);
      await expect(attempt).rejects.not.toThrow(new RegExp(token));
    }
  });

  it('refuses when OneCLI does not list the companion’s token, rather than skip the check (L1)', async () => {
    for (const accessToken of [undefined, '', null]) {
      const c = client(api({}, { accessToken }));
      await expect(ensureBrowserIdentity(c, { identifier: 'ag-1', name: 'Robert' })).rejects.toThrow(
        /does not list the token/,
      );
    }
  });

  it('passes a creation failure on, so the session gets no browser identity', async () => {
    const c = client();
    c.ensureAgent.mockRejectedValueOnce(new Error('OneCLI returned 500'));
    await expect(ensureBrowserIdentity(c, { identifier: 'ag-1', name: 'Robert' })).rejects.toThrow(/500/);
  });
});

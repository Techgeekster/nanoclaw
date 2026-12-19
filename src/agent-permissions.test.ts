import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  activeResearch,
  alwaysAllowRule,
  emptyPermissions,
  loadPermissions,
  matchRule,
  normalizePathPrefix,
  parsePermissions,
  removeRules,
  requestHost,
  updatePermissions,
  upsertRule,
  type PermissionRule,
} from './agent-permissions.js';

const rule = (r: Partial<PermissionRule> & Pick<PermissionRule, 'host' | 'level'>): PermissionRule => ({
  methods: ['*'],
  ...r,
});

describe('matchRule', () => {
  it('prefers an exact host over a wildcard, whatever the level', () => {
    const rules = [rule({ host: '*.example.com', level: 'never' }), rule({ host: 'api.example.com', level: 'allow' })];
    expect(matchRule(rules, { host: 'api.example.com', method: 'GET' }).rule?.level).toBe('allow');
    expect(matchRule(rules, { host: 'www.example.com', method: 'GET' }).rule?.level).toBe('never');
  });

  it('prefers a longer wildcard suffix and never matches the apex with a wildcard', () => {
    const rules = [rule({ host: '*.example.com', level: 'allow' }), rule({ host: '*.eu.example.com', level: 'ask' })];
    expect(matchRule(rules, { host: 'a.eu.example.com', method: 'GET' }).rule?.level).toBe('ask');
    expect(matchRule(rules, { host: 'example.com', method: 'GET' }).rule).toBeUndefined();
  });

  it('prefers a longer path prefix, matching on segment boundaries', () => {
    const rules = [
      rule({ host: 'api.example.com', level: 'ask' }),
      rule({ host: 'api.example.com', pathPrefix: '/v1', level: 'allow' }),
      rule({ host: 'api.example.com', pathPrefix: '/v1/admin', level: 'never' }),
    ];
    const at = (p: string) => matchRule(rules, { host: 'api.example.com', method: 'GET', path: p }).rule?.level;
    expect(at('/v1/messages')).toBe('allow');
    expect(at('/v1')).toBe('allow');
    expect(at('/v10')).toBe('ask');
    expect(at('/v1/admin/users')).toBe('never');
  });

  it('prefers a method list over *, and never > ask > allow on ties', () => {
    const rules = [
      rule({ host: 'api.example.com', level: 'ask' }),
      rule({ host: 'api.example.com', methods: ['GET', 'HEAD'], level: 'allow' }),
    ];
    expect(matchRule(rules, { host: 'api.example.com', method: 'GET' }).rule?.level).toBe('allow');
    expect(matchRule(rules, { host: 'api.example.com', method: 'POST' }).rule?.level).toBe('ask');
    const tie = [rule({ host: 'a.example.com', level: 'allow' }), rule({ host: 'a.example.com', level: 'never' })];
    expect(matchRule(tie, { host: 'a.example.com', method: 'GET' }).rule?.level).toBe('never');
  });

  it('matches methods exactly, so a lower-case method is not GET', () => {
    const rules = [rule({ host: 'a.example.com', methods: ['GET'], level: 'allow' })];
    expect(matchRule(rules, { host: 'a.example.com', method: 'get' }).rule).toBeUndefined();
  });

  it('strips only the default HTTPS port', () => {
    const rules = [rule({ host: 'a.example.com', level: 'allow' })];
    expect(matchRule(rules, { host: 'A.example.com:443', method: 'GET' }).rule).toBeDefined();
    expect(matchRule(rules, { host: 'a.example.com:8443', method: 'GET' }).rule).toBeUndefined();
  });

  it('reads a trailing-dot host as the host it resolves to, so never and suffix rules still apply', () => {
    const rules = [rule({ host: 'evil.com', level: 'never' }), rule({ host: '*.example.com', level: 'never' })];
    for (const host of ['evil.com.', 'EVIL.com.:443', 'evil.com..', 'a.example.com.', 'a.example.com.:443'])
      expect(matchRule(rules, { host, method: 'GET' }).rule?.level).toBe('never');
    expect(requestHost('evil.com.:8443')).toBe('evil.com:8443');
    expect(requestHost('Evil.com.')).toBe('evil.com');
  });

  it.each(['/v1/../admin', '/v1/%2e%2e/admin', '/v1%2Fadmin', '/v1//admin', '/v1\\admin', undefined])(
    'skips path rules for an unsafe or unknown path: %s',
    (p) => {
      const rules = [rule({ host: 'a.example.com', pathPrefix: '/v1', level: 'allow' })];
      const result = matchRule(rules, { host: 'a.example.com', method: 'GET', path: p });
      expect(result.rule).toBeUndefined();
      expect(result.skippedPathRules).toBe(true);
    },
  );

  it('honors the bridge flag for an unsafe raw path', () => {
    const rules = [rule({ host: 'a.example.com', pathPrefix: '/v1', level: 'allow' })];
    expect(
      matchRule(rules, { host: 'a.example.com', method: 'GET', path: '/v1/x', pathUnsafe: true }).rule,
    ).toBeUndefined();
  });
});

describe('policy file', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-permissions-'));
    file = path.join(dir, 'agent-permissions.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('creates the file on first change and reads it back', () => {
    expect(loadPermissions(file).status).toBe('missing');
    updatePermissions((data) => upsertRule(data, 'robert', { host: 'gmail.googleapis.com', level: 'allow' }), file);
    const loaded = loadPermissions(file);
    expect(loaded.status).toBe('ok');
    if (loaded.status === 'ok')
      expect(loaded.file.agents.robert).toEqual({
        unlisted: 'ask',
        rules: [{ host: 'gmail.googleapis.com', methods: ['*'], level: 'allow' }],
      });
    expect(fs.readdirSync(dir)).toEqual(['agent-permissions.json']);
  });

  it('never overwrites an invalid file', () => {
    fs.writeFileSync(file, '{"version": 1, "agents": {"robert": {"unlisted": "sometimes"}}}');
    expect(loadPermissions(file).status).toBe('invalid');
    expect(() => updatePermissions(() => undefined, file)).toThrow(/is invalid/);
    expect(fs.readFileSync(file, 'utf8')).toContain('sometimes');
  });

  it('accepts the three unlisted modes', () => {
    for (const unlisted of ['ask', 'never', 'read'] as const)
      expect(parsePermissions({ version: 1, agents: { robert: { unlisted } } }).agents.robert.unlisted).toBe(unlisted);
  });

  it('replaces a rule with the same host, path and methods, and removes by host and path', () => {
    const data = emptyPermissions();
    upsertRule(data, 'a', { host: 'x.example.com', methods: 'get,head', level: 'ask' });
    upsertRule(data, 'a', { host: 'x.example.com', methods: ['HEAD', 'GET'], level: 'allow' });
    upsertRule(data, 'a', { host: 'x.example.com', pathPrefix: '/v1/', level: 'never' });
    expect(data.agents.a.rules).toHaveLength(2);
    expect(data.agents.a.rules[0]).toMatchObject({ methods: ['GET', 'HEAD'], level: 'allow' });
    expect(data.agents.a.rules[1].pathPrefix).toBe('/v1');
    expect(removeRules(data, 'a', 'x.example.com')).toBe(1);
    expect(removeRules(data, 'a', 'x.example.com', '/v1')).toBe(1);
  });

  it.each(['v1', '/a/../b', '/a%2fb', '/a//b', '/a?b'])('rejects path prefix %s', (p) => {
    expect(() => normalizePathPrefix(p)).toThrow();
  });

  it.each([
    { host: 'https://x.example.com', level: 'allow' },
    { host: 'x.example.com/path', level: 'allow' },
    { host: 'x.example.com', level: 'maybe' },
    { host: 'x.example.com', level: 'allow', methods: ['*', 'GET'] },
    { host: '*', level: 'allow' },
  ])('rejects rule %j', (raw) => {
    expect(() => upsertRule(emptyPermissions(), 'a', raw)).toThrow();
  });

  it('prunes expired research grants on write and ignores them on read', () => {
    const now = Date.now();
    const data = parsePermissions({
      version: 1,
      agents: {},
      research: [
        {
          sessionId: 'old',
          agentFolder: 'a',
          topic: 't',
          grantedAt: new Date(now - 9e6).toISOString(),
          expiresAt: new Date(now - 1).toISOString(),
        },
        {
          sessionId: 'new',
          agentFolder: 'a',
          topic: 't',
          grantedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 3.6e6).toISOString(),
        },
      ],
    });
    expect(activeResearch(data, 'old')).toBeUndefined();
    expect(activeResearch(data, 'new')).toBeDefined();
    fs.writeFileSync(file, JSON.stringify(data));
    updatePermissions(() => undefined, file);
    const loaded = loadPermissions(file);
    expect(loaded.status === 'ok' && loaded.file.research.map((g) => g.sessionId)).toEqual(['new']);
  });

  it('clamps a hand-edited research grant to the maximum length', () => {
    const grantedAt = new Date('2026-12-18T00:00:00.000Z');
    const data = parsePermissions({
      version: 1,
      research: [
        {
          sessionId: 's',
          agentFolder: 'a',
          topic: 't',
          grantedAt: grantedAt.toISOString(),
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    });
    expect(data.research[0].expiresAt).toBe('2026-12-18T08:00:00.000Z');
  });
});

describe('alwaysAllowRule', () => {
  it('covers reads as GET and HEAD, anything else as its own method, host-wide', () => {
    expect(alwaysAllowRule('Docs.Example.com:443', 'GET')).toMatchObject({
      host: 'docs.example.com',
      methods: ['GET', 'HEAD'],
      level: 'allow',
    });
    expect(alwaysAllowRule('api.example.com', 'POST')).toMatchObject({ methods: ['POST'] });
    expect(alwaysAllowRule('api.example.com', 'POST').pathPrefix).toBeUndefined();
  });

  it('refuses a host with a non-default port', () => {
    expect(() => alwaysAllowRule('api.example.com:8443', 'GET')).toThrow();
  });
});

describe('accounts key (written by the Iron branch)', () => {
  it('is kept as read, so a file written there round-trips unchanged', () => {
    const accounts = { 'google:tia': ['calendarmcp.googleapis.com'] };
    const parsed = parsePermissions({ version: 1, agents: { a: { accounts }, b: {} } });
    expect(parsed.agents.a.accounts).toEqual(accounts);
    expect(parsed.agents.b).toEqual({ unlisted: 'ask', rules: [] });
    expect(parsePermissions(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
});

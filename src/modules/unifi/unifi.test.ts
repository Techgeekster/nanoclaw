/**
 * `ncl unifi` — allowlist, argument checks, broker transport errors, and the
 * create-only command surface. The broker itself is not part of NanoClaw; a
 * fake one on a temp Unix socket stands in.
 */
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { dispatch } from '../../cli/dispatch.js';
import type { CallerContext } from '../../cli/frame.js';
import { getResource } from '../../cli/crud.js';
import { listVerbs } from '../../cli/help-render.js';
import { listCommands } from '../../cli/registry.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { ACTION_TIMEOUT_MS, type BrokerRequest } from './broker-client.js';
import { parseMac } from './resource.js';
import './index.js';

const MANAGER = 'ag-unifi';
const OTHER = 'ag-other';
const manager: CallerContext = { caller: 'agent', agentGroupId: MANAGER, sessionId: 'sess-u', messagingGroupId: 'mg' };
const other: CallerContext = { caller: 'agent', agentGroupId: OTHER, sessionId: 'sess-o', messagingGroupId: 'mg' };
const MAC = 'aa:bb:cc:dd:ee:ff';

let socketPath: string;
let server: net.Server | undefined;
let received: BrokerRequest[];

/** Fake broker: records each request and answers with `reply(request)` (a raw line, or nothing to stay silent). */
async function startBroker(reply: (req: BrokerRequest) => string | null): Promise<void> {
  server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (!buf.includes('\n')) return;
      const req = JSON.parse(buf) as BrokerRequest;
      received.push(req);
      const line = reply(req);
      if (line !== null) conn.end(line + '\n');
    });
    conn.on('error', () => {});
  });
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
}

const ok = (data: Record<string, unknown>) => () => JSON.stringify({ ok: true, data });

async function run(command: string, args: Record<string, unknown>, ctx: CallerContext) {
  return dispatch({ id: 'r1', command, args }, ctx);
}

function errorOf(res: Awaited<ReturnType<typeof run>>): string {
  if (res.ok) throw new Error(`expected an error, got ${JSON.stringify(res.data)}`);
  return res.error.message;
}

beforeEach(async () => {
  // Unix socket paths have a small OS limit — keep them short.
  socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unifi-')), 'b.sock');
  vi.stubEnv('NANOCLAW_UNIFI_BROKER_SOCKET', socketPath);
  vi.stubEnv('NANOCLAW_UNIFI_BROKER_READ_TIMEOUT_MS', '150');
  vi.stubEnv('NANOCLAW_UNIFI_BROKER_WRITE_TIMEOUT_MS', '150');
  received = [];
  await runMigrations(await initTestDb());
  const now = new Date().toISOString();
  await createAgentGroup({
    id: MANAGER,
    name: 'Unifi Manager',
    folder: 'unifi-manager',
    agent_provider: null,
    created_at: now,
  });
  // Same display name on purpose: the name is not what grants access.
  await createAgentGroup({
    id: OTHER,
    name: 'Unifi Manager',
    folder: 'unifi-manager-2',
    agent_provider: null,
    created_at: now,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  await closeDb();
});

describe('ncl unifi command surface', () => {
  it('has exactly status, audit and quarantine — nothing that releases, deletes or disables', () => {
    const verbs = ['audit', 'quarantine', 'status'];
    expect(listVerbs(getResource('unifi')!).sort()).toEqual(verbs);
    const commands = listCommands()
      .filter((c) => c.resource === 'unifi')
      .map((c) => c.name)
      .sort();
    expect(commands).toEqual(verbs.map((v) => `unifi-${v}`));
  });

  it.each(['release', 'unblock', 'unquarantine', 'delete', 'remove', 'disable', 'update', 'enable'])(
    'does not know "unifi %s", and sends nothing to the broker',
    async (verb) => {
      await startBroker(ok({}));
      const res = await run(`unifi-${verb}`, { mac: MAC }, manager);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('unknown-command');
      expect(received).toEqual([]);
    },
  );
});

describe('ncl unifi allowlist', () => {
  it.each([
    ['quarantine', { mac: MAC }],
    ['status', {}],
    ['audit', {}],
  ])('refuses %s from an agent group that is not unifi-manager', async (verb, args) => {
    await startBroker(ok({}));
    expect(errorOf(await run(`unifi-${verb}`, args, other))).toMatch(/refused for this agent: only unifi-manager/);
    expect(received).toEqual([]);
  });

  it('ignores a caller-supplied group id: identity comes from the session', async () => {
    await startBroker(ok({}));
    const res = await run('unifi-quarantine', { mac: MAC, agent_group_id: MANAGER, group: MANAGER }, other);
    expect(res.ok).toBe(false);
    expect(received).toEqual([]);
  });

  it.each([
    ['status', {}],
    ['audit', { limit: 5 }],
  ])('lets the host read %s', async (verb, args) => {
    await startBroker(ok({ entries: [] }));
    expect((await run(`unifi-${verb}`, args, { caller: 'host' })).ok).toBe(true);
    expect(received).toHaveLength(1);
  });

  it('refuses quarantine from a host caller, and sends nothing to the broker', async () => {
    await startBroker(ok({}));
    const message = errorOf(await run('unifi-quarantine', { mac: MAC }, { caller: 'host' }));
    expect(message).toMatch(/refused for host callers: only unifi-manager/);
    expect(message).toMatch(/Nothing was sent to it/);
    expect(received).toEqual([]);
  });

  it('refuses quarantine from a host caller even with --dry-run', async () => {
    await startBroker(ok({}));
    expect(errorOf(await run('unifi-quarantine', { mac: MAC, dry_run: true }, { caller: 'host' }))).toMatch(
      /refused for host callers/,
    );
    expect(received).toEqual([]);
  });

  it('refuses a host quarantine before it looks at the arguments', async () => {
    await startBroker(ok({}));
    // A bad MAC would be the error for anyone allowed to write: the refusal comes first.
    expect(errorOf(await run('unifi-quarantine', { mac: 'junk' }, { caller: 'host' }))).toMatch(
      /refused for host callers/,
    );
    expect(received).toEqual([]);
  });

  it('still allows quarantine from unifi-manager', async () => {
    await startBroker(ok({ quarantined: true }));
    expect((await run('unifi-quarantine', { mac: MAC }, manager)).ok).toBe(true);
    expect(received).toEqual([
      {
        v: 1,
        action: 'quarantine',
        args: { mac: MAC, reason: null, dry_run: false },
        caller: { kind: 'agent', agent_group_id: MANAGER, folder: 'unifi-manager', session_id: 'sess-u' },
      },
    ]);
  });

  it('forwards the host-resolved caller for unifi-manager, and for the host itself', async () => {
    await startBroker(ok({ entries: [] }));
    expect((await run('unifi-audit', {}, manager)).ok).toBe(true);
    expect((await run('unifi-audit', { limit: 5 }, { caller: 'host' })).ok).toBe(true);
    expect(received).toEqual([
      {
        v: 1,
        action: 'audit',
        args: { limit: 20 },
        caller: { kind: 'agent', agent_group_id: MANAGER, folder: 'unifi-manager', session_id: 'sess-u' },
      },
      { v: 1, action: 'audit', args: { limit: 5 }, caller: { kind: 'host' } },
    ]);
  });
});

describe('ncl unifi quarantine arguments', () => {
  it.each([
    'junk',
    '',
    'aa:bb:cc:dd:ee',
    'aa:bb:cc:dd:ee:ff:00',
    'aa-bb-cc-dd-ee-ff',
    'aabbccddeeff',
    'aabb.ccdd.eeff',
    'gg:bb:cc:dd:ee:ff',
    ' aa:bb:cc:dd:ee:ff',
    'aa:bb:cc:dd:ee:ff\n',
    'aa:bb:cc:dd:ee:ff,11:22:33:44:55:66',
    '00:00:00:00:00:00',
    'ff:ff:ff:ff:ff:ff',
    '01:00:5e:00:00:01',
    '192.168.0.1',
  ])('rejects MAC %j', (mac) => {
    expect(() => parseMac(mac)).toThrow(/--mac/);
  });

  it('accepts a unicast MAC and lowercases it', () => {
    expect(parseMac('AA:BB:CC:DD:EE:FE')).toBe('aa:bb:cc:dd:ee:fe');
  });

  it('rejects a bad MAC, a missing MAC, an unknown flag and a multi-line reason before the broker is called', async () => {
    await startBroker(ok({}));
    expect(errorOf(await run('unifi-quarantine', { mac: 'junk' }, manager))).toMatch(/--mac must be a MAC address/);
    expect(errorOf(await run('unifi-quarantine', {}, manager))).toMatch(/--mac is required/);
    expect(errorOf(await run('unifi-quarantine', { mac: MAC, release: true }, manager))).toMatch(
      /unknown flag --release/,
    );
    expect(errorOf(await run('unifi-quarantine', { mac: MAC, reason: 'a\nb' }, manager))).toMatch(/--reason/);
    expect(errorOf(await run('unifi-audit', { limit: 0 }, manager))).toMatch(/--limit/);
    expect(received).toEqual([]);
  });

  it('passes --dry-run through, and sends dry_run false when it is absent', async () => {
    await startBroker((req) => JSON.stringify({ ok: true, data: { would_write: !req.args.dry_run } }));
    const dry = await run(
      'unifi-quarantine',
      { mac: 'AA:BB:CC:DD:EE:FE', reason: 'IDS hit', 'dry-run': true },
      manager,
    );
    expect(dry).toMatchObject({ ok: true, data: { would_write: false } });
    await run('unifi-quarantine', { mac: MAC.replace('ff', 'fe') }, manager);
    expect(received.map((r) => [r.action, r.args])).toEqual([
      ['quarantine', { mac: 'aa:bb:cc:dd:ee:fe', reason: 'IDS hit', dry_run: true }],
      ['quarantine', { mac: 'aa:bb:cc:dd:ee:fe', reason: null, dry_run: false }],
    ]);
  });
});

describe('ncl unifi when the broker is not healthy', () => {
  it('missing socket: a clean error for quarantine and audit, and status answers "not reachable"', async () => {
    const q = await run('unifi-quarantine', { mac: 'aa:bb:cc:dd:ee:fe' }, manager);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.error.code).toBe('handler-error');
    expect(errorOf(q)).toMatch(/UniFi broker unavailable: its socket does not exist/);
    expect(errorOf(await run('unifi-audit', {}, manager))).toMatch(/UniFi broker unavailable/);

    const status = await run('unifi-status', {}, manager);
    expect(status).toMatchObject({ ok: true, data: { reachable: false, code: 'broker_down' } });
    if (status.ok) expect(status.human).toMatch(/UniFi broker unavailable/);
  });

  it('socket file with no listener: connection refused is reported as unavailable', async () => {
    // A crashed broker's leftover: the file exists but nothing answers.
    fs.writeFileSync(socketPath, '');
    expect(errorOf(await run('unifi-audit', {}, manager))).toMatch(
      /UniFi broker unavailable: its socket exists but nothing is listening/,
    );
  });

  it('no answer: times out, and tells the caller a quarantine may have happened', async () => {
    await startBroker(() => null);
    expect(errorOf(await run('unifi-quarantine', { mac: 'aa:bb:cc:dd:ee:fe' }, manager))).toMatch(
      /timed out.*may or may not have been carried out.*ncl unifi audit/s,
    );
  });

  it.each([
    ['not JSON', 'hello'],
    ['JSON of the wrong shape', '{"result":"fine"}'],
    ['ok without data', '{"ok":true}'],
    ['an error without a code', '{"ok":false,"error":"nope"}'],
  ])('malformed response (%s) is a clean error', async (_label, line) => {
    await startBroker(() => line);
    expect(errorOf(await run('unifi-audit', {}, manager))).toMatch(/UniFi broker gave an unusable answer/);
    expect(await run('unifi-status', {}, manager)).toMatchObject({
      ok: true,
      data: { reachable: false, code: 'broker_bad_response' },
    });
  });

  it("relays the broker's own refusal", async () => {
    await startBroker(() => JSON.stringify({ ok: false, error: { code: 'never_touch', message: 'protected device' } }));
    expect(errorOf(await run('unifi-quarantine', { mac: 'aa:bb:cc:dd:ee:fe' }, manager))).toBe(
      'UniFi broker refused (never_touch): protected device',
    );
  });

  it('treats a close with no reply as the broker being unavailable, not a bad response', async () => {
    // The broker closes connections it will not serve (its connection cap).
    await startBroker(() => {
      return null;
    });
    server!.on('connection', (conn) => setImmediate(() => conn.end()));
    expect(errorOf(await run('unifi-audit', {}, manager))).toMatch(/closed it without answering/);
    expect(await run('unifi-status', {}, manager)).toMatchObject({
      ok: true,
      data: { reachable: false, code: 'broker_down' },
    });
  });

  it('a quarantine whose connection dies with no reply is reported as "may have happened"', async () => {
    // The broker can take the request and then go: an uncaught exception, a
    // restart, or its connection lifetime. "broker_down" would read as "nothing
    // happened", which is exactly what is not known here.
    await startBroker(() => null);
    server!.on('connection', (conn) => conn.on('data', () => conn.end()));
    const err = errorOf(await run('unifi-quarantine', { mac: 'aa:bb:cc:dd:ee:fe' }, manager));
    expect(err).toMatch(/closed it without answering/);
    expect(err).toMatch(/may or may not have been carried out.*ncl unifi audit/s);
    expect(received.map((r) => r.action)).toEqual(['quarantine']);
  });

  it('a read budget set short does not shorten a write', async () => {
    // One key per kind: a read set to fail fast must never cut a write's wait.
    vi.stubEnv('NANOCLAW_UNIFI_BROKER_READ_TIMEOUT_MS', '60');
    vi.stubEnv('NANOCLAW_UNIFI_BROKER_WRITE_TIMEOUT_MS', '400');
    await startBroker(() => null);
    expect(errorOf(await run('unifi-audit', {}, manager))).toMatch(/did not answer within 60ms/);
    expect(errorOf(await run('unifi-quarantine', { mac: 'aa:bb:cc:dd:ee:fe' }, manager))).toMatch(
      /did not answer within 400ms/,
    );
  });

  it('waits far longer for a real write than for a read', () => {
    // Timing out on a write that actually happened is the worst answer this
    // client can give, so quarantine gets its own, much longer budget.
    expect(ACTION_TIMEOUT_MS.quarantine).toBeGreaterThan(ACTION_TIMEOUT_MS.status * 5);
    expect(ACTION_TIMEOUT_MS.audit).toBe(ACTION_TIMEOUT_MS.status);
  });
});

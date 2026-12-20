/**
 * `ncl unifi` — forward a fixed set of actions to the UniFi broker (fork).
 *
 * Verbs: status, audit, quarantine. That is the whole surface, on purpose:
 * there is no verb that releases, unblocks, deletes or disables anything.
 * The broker is create-only toward the gateway, and releasing a device is a
 * human action in the UniFi app.
 *
 * Who may call: the read-only verbs (status, audit) are open to the host and
 * to the agent groups in ALLOWED_FOLDERS. The one write, quarantine, is open
 * to those agent groups only — a host caller is refused, so every quarantine
 * on the gateway is attributable to the agent group that asked for it, and the
 * host keeps no write path of its own.
 *
 * The caller is the agent group dispatch resolved from the session the request
 * arrived in (CallerContext) — never an argument, so a container cannot claim
 * to be someone else. `folder` is the key because it is unique and cannot be
 * changed after creation; a group's `name` is neither.
 */
import { registerResource } from '../../cli/crud.js';
import type { CallerContext } from '../../cli/frame.js';
import { getAgentGroup } from '../../db/index.js';
import { log } from '../../log.js';
import { BrokerError, callBroker, type BrokerCaller, type BrokerErrorCode } from './broker-client.js';

/** Agent group folders allowed to use `ncl unifi`. Code, not data: changing it is a reviewed change. */
const ALLOWED_FOLDERS: ReadonlySet<string> = new Set(['unifi-manager']);

/**
 * Verbs no host caller may use. Quarantine is the only verb that writes, and a
 * write must name the agent group answerable for it; status and audit stay open
 * to the host so an operator can still see the broker and read its log.
 */
const AGENT_ONLY_VERBS: ReadonlySet<string> = new Set(['quarantine']);

const AUDIT_DEFAULT_LIMIT = 20;
const AUDIT_MAX_LIMIT = 200;
const REASON_MAX_LENGTH = 200;

/**
 * The only failures that prove a write never happened: the broker was never
 * connected to (`broker_down`), or it answered and said no (`broker_refused`).
 * Anything else — a timeout, an unusable answer, or a connection that died
 * mid-request (`broker_closed`) — may have been carried out, and the caller is
 * told to check the audit log instead of retrying blind.
 */
const DEFINITELY_NOT_DONE: ReadonlySet<BrokerErrorCode> = new Set<BrokerErrorCode>(['broker_down', 'broker_refused']);

/** The broker's view of the caller, or a refusal: an agent off the list, or a host asking for a write. */
async function authorize(ctx: CallerContext, verb: string): Promise<BrokerCaller> {
  if (ctx.caller === 'host') {
    if (!AGENT_ONLY_VERBS.has(verb)) return { kind: 'host' };
    log.warn('ncl unifi refused: host callers may not ask for a write', { verb });
    throw new Error(
      `ncl unifi ${verb} is refused for host callers: only ${[...ALLOWED_FOLDERS].join(', ')} may ask the broker for a write. ` +
        'Nothing was sent to it. The read-only verbs (status, audit) are available here.',
    );
  }
  const folder = (await getAgentGroup(ctx.agentGroupId))?.folder;
  if (!folder || !ALLOWED_FOLDERS.has(folder)) {
    log.warn('ncl unifi refused: agent group not on the allowlist', { verb, agentGroupId: ctx.agentGroupId, folder });
    throw new Error(
      `ncl unifi ${verb} is refused for this agent: only ${[...ALLOWED_FOLDERS].join(', ')} may use the UniFi broker. Nothing was sent to it.`,
    );
  }
  return { kind: 'agent', agent_group_id: ctx.agentGroupId, folder, session_id: ctx.sessionId };
}

/**
 * Exactly six colon-separated hex pairs, returned lowercase. Also rejects
 * addresses no single device can have: all zeros, and group addresses
 * (multicast and broadcast, the low bit of the first byte).
 */
export function parseMac(raw: string): string {
  if (!/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(raw)) {
    throw new Error('--mac must be a MAC address like aa:bb:cc:dd:ee:ff (six hex pairs, colon-separated)');
  }
  const mac = raw.toLowerCase();
  if (mac === '00:00:00:00:00:00' || Number.parseInt(mac.slice(0, 2), 16) & 1) {
    throw new Error(`--mac ${mac} is not a single device's address (all zeros, multicast or broadcast)`);
  }
  return mac;
}

function parseReason(raw: unknown): string | null {
  if (raw === undefined) return null;
  const reason = String(raw).trim();
  // eslint-disable-next-line no-control-regex
  if (reason.length > REASON_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(reason)) {
    throw new Error(`--reason must be one line of at most ${REASON_MAX_LENGTH} characters`);
  }
  return reason || null;
}

const json = (data: unknown) => JSON.stringify(data, null, 2);

registerResource({
  name: 'unifi',
  plural: 'unifi',
  // No table: there are no generic operations, so nothing reads it.
  table: 'unifi',
  description:
    'UniFi broker — the only way an agent reaches the UniFi gateway. Fixed actions: status, audit, quarantine. ' +
    `Only ${[...ALLOWED_FOLDERS].join(', ')} may use it, and quarantine only from there — the host may read status and audit, never write. ` +
    'There is no release or unblock: that is done by a person in the UniFi app.',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    status: {
      access: 'open',
      description: 'Whether the UniFi broker is reachable and has its config loaded. Read-only.',
      args: [],
      handler: async (_args, ctx) => {
        const caller = await authorize(ctx, 'status');
        try {
          return { ...(await callBroker('status', {}, caller)), reachable: true };
        } catch (err) {
          // "Broker down" is what status is for: an answer, not a failure.
          if (err instanceof BrokerError) return { reachable: false, code: err.code, message: err.message };
          throw err;
        }
      },
      formatHuman: (data) => {
        const d = data as { reachable: boolean; message?: string };
        return d.reachable ? json(d) : (d.message ?? 'UniFi broker unavailable.');
      },
    },
    audit: {
      access: 'open',
      description: 'Recent entries from the UniFi broker audit log, newest last. Read-only.',
      examples: ['ncl unifi audit', 'ncl unifi audit --limit 50'],
      args: [
        {
          name: 'limit',
          type: 'number',
          description: `How many entries (1-${AUDIT_MAX_LIMIT}).`,
          default: AUDIT_DEFAULT_LIMIT,
        },
      ],
      handler: async (args, ctx) => {
        const caller = await authorize(ctx, 'audit');
        const limit = args.limit as number;
        if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_MAX_LIMIT) {
          throw new Error(`--limit must be a whole number from 1 to ${AUDIT_MAX_LIMIT}`);
        }
        return callBroker('audit', { limit }, caller);
      },
      formatHuman: json,
    },
    quarantine: {
      access: 'open',
      description:
        'Ask the UniFi broker to quarantine one device by MAC address.\n\n' +
        'The broker creates a new quarantine object on the gateway; it never edits or removes an existing one. ' +
        '--dry-run makes the broker run its checks and report what it would do, without writing anything. ' +
        'There is no command to release a device: a person does that in the UniFi app.',
      examples: [
        'ncl unifi quarantine --mac aa:bb:cc:dd:ee:ff --reason "IDS hit: malware C2" --dry-run',
        'ncl unifi quarantine --mac aa:bb:cc:dd:ee:ff --reason "IDS hit: malware C2"',
      ],
      args: [
        {
          name: 'mac',
          type: 'string',
          description: 'Device MAC address, aa:bb:cc:dd:ee:ff.',
          required: true,
        },
        { name: 'reason', type: 'string', description: 'Why, in one line. Written to the audit log.' },
        {
          name: 'dry_run',
          type: 'boolean',
          description: 'Check and report only; write nothing.',
          default: false,
        },
      ],
      handler: async (args, ctx) => {
        // Authorize first: a caller off the list learns nothing else.
        const caller = await authorize(ctx, 'quarantine');
        const request = {
          mac: parseMac(args.mac as string),
          reason: parseReason(args.reason),
          dry_run: args.dry_run === true,
        };
        try {
          return await callBroker('quarantine', request, caller);
        } catch (err) {
          if (err instanceof BrokerError && !DEFINITELY_NOT_DONE.has(err.code)) {
            // The request may have reached the broker before the answer was lost.
            throw new Error(
              `${err.message} The request may or may not have been carried out: check \`ncl unifi audit\` before retrying.`,
              { cause: err },
            );
          }
          throw err;
        }
      },
      formatHuman: json,
    },
  },
});

/**
 * Host-side client for the UniFi broker (fork).
 *
 * The broker is a separate service on this machine that holds the UniFi
 * gateway credential. NanoClaw never talks to the gateway itself: it forwards
 * one of a fixed set of actions to the broker over a Unix socket and relays
 * the answer.
 *
 * `BrokerAction` is the whole vocabulary. Every action is a read or a
 * create: there is deliberately none that releases, unblocks, deletes,
 * disables or updates anything on the gateway. Releasing a device is a human
 * action in the UniFi app. Adding such an action is a decision, not a tweak.
 *
 * Wire format (line-delimited JSON, one request per connection):
 *   → { "v": 1, "action": "...", "args": {...}, "caller": {...} }
 *   ← { "ok": true, "data": {...} }
 *   ← { "ok": false, "error": { "code": "...", "message": "..." } }
 */
import { LineJsonError, requestLineJson } from '../../cli/line-json.js';
import { readEnvOrProcess } from '../../env.js';

export type BrokerAction = 'status' | 'audit' | 'quarantine';

/** Who asked, as the host knows it. Never built from anything the container sent. */
export type BrokerCaller =
  { kind: 'host' } | { kind: 'agent'; agent_group_id: string; folder: string; session_id: string };

export interface BrokerRequest {
  v: 1;
  action: BrokerAction;
  args: Record<string, unknown>;
  caller: BrokerCaller;
}

export type BrokerErrorCode =
  | 'broker_down' // never connected: no socket, nothing listening, no permission
  | 'broker_closed' // connected, then the connection died without an answer
  | 'broker_timeout' // connected (or tried to) but no answer in time
  | 'broker_bad_response' // answered with something that is not the wire format
  | 'broker_refused'; // answered ok:false — the broker's own decision

export class BrokerError extends Error {
  constructor(
    readonly code: BrokerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const DEFAULT_BROKER_SOCKET = '/run/unifi-broker/broker.sock';
/**
 * Reads answer fast. A real write talks to the gateway and verifies the result,
 * so it gets far longer: timing out on a write that actually happened is the
 * worst outcome this client can produce.
 */
const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 90_000;

/** Actions that can change something on the gateway. Everything else is a read. */
const WRITE_ACTIONS: ReadonlySet<BrokerAction> = new Set<BrokerAction>(['quarantine']);
export const isWriteAction = (action: BrokerAction): boolean => WRITE_ACTIONS.has(action);

export const ACTION_TIMEOUT_MS: Record<BrokerAction, number> = {
  status: READ_TIMEOUT_MS,
  audit: READ_TIMEOUT_MS,
  quarantine: WRITE_TIMEOUT_MS,
};

const SOCKET_KEY = 'NANOCLAW_UNIFI_BROKER_SOCKET';
/**
 * One key per kind, never one key for both: a short budget set to make reads
 * fail fast must not reach a write, where giving up early turns a write that
 * did happen into a timeout.
 */
const READ_TIMEOUT_KEY = 'NANOCLAW_UNIFI_BROKER_READ_TIMEOUT_MS';
const WRITE_TIMEOUT_KEY = 'NANOCLAW_UNIFI_BROKER_WRITE_TIMEOUT_MS';

/** Read on every call: a host setting, never reachable from a container. */
function settings(action: BrokerAction): { socketPath: string; timeoutMs: number } {
  const env = readEnvOrProcess([SOCKET_KEY, READ_TIMEOUT_KEY, WRITE_TIMEOUT_KEY]);
  const timeout = Number.parseInt(env[isWriteAction(action) ? WRITE_TIMEOUT_KEY : READ_TIMEOUT_KEY] ?? '', 10);
  return {
    socketPath: env[SOCKET_KEY] || DEFAULT_BROKER_SOCKET,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : ACTION_TIMEOUT_MS[action],
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Socket errors that can only happen before anything was sent, so the request
 * provably never reached the broker. Every other failure after connecting may
 * have arrived first, which for a write is `broker_closed`, not `broker_down`.
 */
const NEVER_CONNECTED: ReadonlySet<string> = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ENOTSOCK']);

function connectFailure(err: unknown, action: BrokerAction): BrokerError {
  // A connection that dies without a reply is the broker declining to serve it
  // (its connection cap), restarting, or crashing — not a protocol fault. For a
  // read that is simply "unavailable". For a write the request may have landed
  // before the connection went, so it gets its own code and the caller warns.
  const died = (why: string): BrokerError =>
    isWriteAction(action)
      ? new BrokerError('broker_closed', `UniFi broker did not answer: ${why}.`)
      : new BrokerError('broker_down', `UniFi broker unavailable: ${why}.`);

  if (err instanceof LineJsonError) {
    if (err.kind === 'timeout') return new BrokerError('broker_timeout', `UniFi broker timed out: ${err.message}.`);
    if (err.kind === 'closed') {
      return died(
        'it accepted the connection and closed it without answering (it may be at its connection limit, restarting, or it crashed)',
      );
    }
    return new BrokerError('broker_bad_response', `UniFi broker gave an unusable answer: ${err.message}.`);
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const why =
    code === 'ENOENT'
      ? 'its socket does not exist (the broker is not installed or not running)'
      : code === 'ECONNREFUSED'
        ? 'its socket exists but nothing is listening (the broker is not running)'
        : code === 'EACCES' || code === 'EPERM'
          ? 'its socket refused this process (it is not in the broker socket group)'
          : `the connection to its socket failed (${code ?? (err instanceof Error ? err.message : String(err))})`;
  if (code !== undefined && NEVER_CONNECTED.has(code)) {
    return new BrokerError('broker_down', `UniFi broker unavailable: ${why}.`);
  }
  return died(why);
}

/**
 * Send one action to the broker and return its `data`. Always rejects with a
 * BrokerError — a missing broker is an ordinary answer, not a crash.
 */
export async function callBroker(
  action: BrokerAction,
  args: Record<string, unknown>,
  caller: BrokerCaller,
): Promise<Record<string, unknown>> {
  const { socketPath, timeoutMs } = settings(action);
  const request: BrokerRequest = { v: 1, action, args, caller };

  let reply: unknown;
  try {
    reply = await requestLineJson(socketPath, request, { peer: 'unifi broker', timeoutMs });
  } catch (err) {
    throw connectFailure(err, action);
  }

  if (isObject(reply) && reply.ok === true && isObject(reply.data)) return reply.data;
  if (isObject(reply) && reply.ok === false && isObject(reply.error)) {
    const { code, message } = reply.error;
    if (typeof code === 'string' && typeof message === 'string') {
      throw new BrokerError('broker_refused', `UniFi broker refused (${code}): ${message}`);
    }
  }
  throw new BrokerError(
    'broker_bad_response',
    'UniFi broker gave an unusable answer: not {ok:true,data} or {ok:false,error}.',
  );
}

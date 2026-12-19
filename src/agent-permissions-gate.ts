/**
 * Coordinator hook for per-agent network permissions (fork; FORK-README
 * "Per-agent network permissions"). `gateway-approval-coordinator.ts` calls
 * `agentPermissionGate` once per gateway request, before its own auto-approve
 * shortcuts, and `recordAlwaysAllow` after a human picks "Always allow".
 *
 * Order for a default (network) request with a destination:
 *   0. an account-marked request (`audit.account`, set by the bridge from front
 *      metadata when Authorization carries an `nc-google-<slug>` placeholder) is
 *      denied: this branch has no account grants, OneCLI owns accounts;
 *   1. model host of the session's provider → existing behavior (approved there);
 *   2. research mode for this session → reads to non-credentialed hosts pass,
 *      credentialed hosts and unlisted writes are denied (a `never` rule still denies);
 *   3. most specific rule: allow → approve, never → deny, ask → card (no shortcuts);
 *   4. no rule: unlisted host → the agent's `unlisted` mode: never → deny; read →
 *      a research-style read (same check as step 2) to a host with no credential
 *      passes, task sessions included, and anything else falls to ask; ask → a
 *      card (task sessions: deny);
 *      listed host → existing behavior, with "Always allow" on the card.
 * Unlisted hosts never reach the coordinator's shortcuts (configured read hosts,
 * uncredentialed reads): they end here as approve, deny or a card.
 */
import type { RawOption } from './channels/ask-question.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getContainerConfig } from './db/container-configs.js';
import type { GatewayApprovalRequest, GatewayProviderDefinition } from './gateway-providers/index.js';
import { log } from './log.js';
import { getProviderHostContract } from './provider-contracts/index.js';
import { resolveProviderName } from './providers/provider-name.js';
import type { PendingApproval, Session } from './types.js';
import {
  activeResearch,
  alwaysAllowRule,
  loadPermissions,
  matchRule,
  requestHost,
  updatePermissions,
  upsertRule,
} from './agent-permissions.js';

export const ALWAYS_ALLOW_VALUE = 'always_allow';

export const AGENT_PERMISSION_OPTIONS: RawOption[] = [
  { label: 'Allow once', selectedLabel: '✅ Allowed once', value: 'approve', style: 'primary' },
  { label: 'Always allow for this agent', selectedLabel: '✅ Always allowed', value: ALWAYS_ALLOW_VALUE },
  { label: 'Deny', selectedLabel: '❌ Denied', value: 'reject', style: 'danger' },
];

const CREDENTIAL_SCOPE_TIMEOUT_MS = 5_000;

export interface AgentPermissionResult {
  /** Final answer: the coordinator returns it without a card. */
  decision?: 'approve' | 'deny';
  /** Skip the coordinator's auto-approve shortcuts and show a card. */
  cardOnly?: boolean;
  /** Card options to use instead of Approve/Reject. */
  options?: RawOption[];
}

type CredentialScope = NonNullable<GatewayProviderDefinition['approvals']['credentialScope']>;

/**
 * Research mode skips cards only for names on the public internet. Names that
 * resolve on the proxy's own networks (the LAN relay's *.home.lan, mDNS,
 * .internal) still go through the rules and cards.
 */
const PRIVATE_SUFFIXES = [
  '.lan',
  '.local',
  '.internal',
  '.home.arpa',
  '.localhost',
  '.localdomain',
  '.intranet',
  '.corp',
  '.private',
  '.test',
  '.example',
  '.invalid',
];
function publicName(raw: string): boolean {
  const host = requestHost(raw);
  return !host.includes(':') && !PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * The read research mode and `unlisted: read` skip cards for: exactly GET or
 * HEAD, adapter-attested no body and no protocol upgrade (`sendsPayload` false),
 * to a public name. Account-marked requests are denied before this is asked.
 * Callers still need `hostHasCredential` to be false before approving.
 */
function researchStyleRead(destination: NonNullable<GatewayApprovalRequest['destination']>): boolean {
  return (
    (destination.method === 'GET' || destination.method === 'HEAD') &&
    destination.sendsPayload === false &&
    publicName(destination.host)
  );
}

function isTaskSession(session: Session | undefined): boolean {
  const thread = session?.thread_id ?? '';
  return thread === 'system:tasks' || thread.startsWith('system:tasks:');
}

async function isModelHost(request: GatewayApprovalRequest, session: Session): Promise<boolean> {
  const config = await getContainerConfig(request.agentGroupId);
  const contract = getProviderHostContract(resolveProviderName(session.agent_provider, config?.provider));
  const raw = request.destination!.host.toLowerCase();
  const host = requestHost(raw);
  return (
    (contract?.modelDomains ?? []).some((domain) => host === domain || host.endsWith(`.${domain}`)) ||
    (contract?.modelAuthorities ?? []).includes(raw)
  );
}

/** True unless the gateway answers a timely, explicit "none" for the host (any method). */
async function hostHasCredential(scope: CredentialScope | undefined, host: string): Promise<boolean> {
  if (!scope) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      scope({ host }),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), CREDENTIAL_SCOPE_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    return answer !== 'none';
  } catch {
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function agentPermissionGate(
  request: GatewayApprovalRequest,
  session: Session | undefined,
  credentialScope: CredentialScope | undefined,
): Promise<AgentPermissionResult> {
  try {
    return await gate(request, session, credentialScope);
  } catch (err) {
    // Fail closed: a card, never a shortcut.
    log.error('Agent permission check failed; asking instead', { requestId: request.id, err });
    return { cardOnly: true };
  }
}

async function gate(
  request: GatewayApprovalRequest,
  session: Session | undefined,
  credentialScope: CredentialScope | undefined,
): Promise<AgentPermissionResult> {
  const destination = request.destination;
  if (request.trigger !== 'default' || !destination) return {};
  // Only the Iron bridge sets this, from front-produced gRPC metadata.
  const unlisted = request.audit?.unlisted === true;
  const read = (destination.method === 'GET' || destination.method === 'HEAD') && destination.sendsPayload === false;
  const pureRead = researchStyleRead(destination);
  const decided = (
    decision: 'approve' | 'deny',
    why: string,
    extra: Record<string, unknown> = {},
  ): AgentPermissionResult => {
    log.info('Agent permission decision', {
      decision,
      why,
      requestId: request.id,
      agentGroupId: request.agentGroupId,
      sessionId: request.sessionId,
      host: destination.host,
      method: destination.method,
      unlisted,
      ...extra,
    });
    return { decision };
  };

  const group = await getAgentGroup(request.agentGroupId);
  const folder = group?.folder;
  const loaded = loadPermissions();

  // Account-marked requests (front-produced, see the bridge) are refused: the
  // placeholder they carry means something only to the Iron branch.
  const account = typeof request.audit?.account === 'string' ? request.audit.account : undefined;
  if (account !== undefined) return decided('deny', 'account placeholders are not supported', { account });

  if (session && (await isModelHost(request, session))) return {};
  if (loaded.status === 'invalid') {
    log.error('Agent permissions file is invalid; every request asks', { error: loaded.error });
    if (unlisted && isTaskSession(session)) return decided('deny', 'invalid policy, unattended');
    return { cardOnly: true };
  }
  if (loaded.status === 'missing' || !folder) {
    if (!unlisted) return {};
    if (isTaskSession(session)) return decided('deny', 'unlisted, unattended');
    return { cardOnly: true };
  }

  const policy = loaded.file.agents[folder] ?? { unlisted: 'ask' as const, rules: [] };
  const match = matchRule(policy.rules, {
    host: destination.host,
    method: destination.method,
    path: typeof request.audit?.path === 'string' ? request.audit.path : undefined,
    pathUnsafe: request.audit?.pathUnsafe === true,
  });

  const research = activeResearch(loaded.file, request.sessionId);
  if (research) {
    if (match.rule?.level === 'never') return decided('deny', 'never rule', { research: true });
    if (await hostHasCredential(credentialScope, destination.host))
      return decided('deny', 'credentialed host in research mode');
    if (pureRead) return decided('approve', 'research read');
    if (unlisted && !read) return decided('deny', 'unlisted write in research mode');
    // A local-network name, or a write to a listed uncredentialed host: the normal rules below decide.
  }

  const options = AGENT_PERMISSION_OPTIONS;
  const level = match.rule?.level;
  if (level === 'never') return decided('deny', 'never rule');
  if (level === 'allow' && !match.skippedPathRules) return decided('approve', 'allow rule');
  if (level === 'ask' || level === 'allow' || match.skippedPathRules) return { cardOnly: true, options };
  if (unlisted) {
    if (policy.unlisted === 'never') return decided('deny', 'unlisted');
    // Read mode: the research-mode read check, standing. A credentialed host, or
    // a credential check that fails, falls through to ask; it is never approved.
    if (policy.unlisted === 'read' && pureRead && !(await hostHasCredential(credentialScope, destination.host)))
      return decided('approve', 'unlisted read');
    if (isTaskSession(session)) return decided('deny', 'unlisted, unattended');
    return { cardOnly: true, options };
  }
  return { options };
}

/**
 * True only for the "Always allow" answer on a card that offered it. The
 * coordinator approves on this, so the value sent for any other card (an old
 * card, an approval for another action, a crafted click) is a denial.
 */
export function alwaysAllowOffered(approval: Pick<PendingApproval, 'options_json'>, value: string): boolean {
  if (value !== ALWAYS_ALLOW_VALUE) return false;
  try {
    const options = JSON.parse(approval.options_json ?? '[]') as unknown;
    return (
      Array.isArray(options) && options.some((o) => (o as { value?: unknown } | null)?.value === ALWAYS_ALLOW_VALUE)
    );
  } catch {
    return false;
  }
}

/**
 * After "Always allow" won the approval claim: add an allow rule for the card's
 * host and method to that agent's list. Only cards that offered the choice
 * count. Errors are logged; the one-time approval already stands.
 */
export async function recordAlwaysAllow(approval: PendingApproval, value: string): Promise<void> {
  if (!alwaysAllowOffered(approval, value)) return;
  try {
    const audit = (JSON.parse(approval.payload).audit ?? {}) as Record<string, unknown>;
    const group = approval.agent_group_id ? await getAgentGroup(approval.agent_group_id) : undefined;
    if (!group || typeof audit.host !== 'string' || typeof audit.method !== 'string') {
      log.warn('Always allow not recorded: card lacks agent, host or method', { approvalId: approval.approval_id });
      return;
    }
    const rule = alwaysAllowRule(audit.host, audit.method);
    updatePermissions((data) => upsertRule(data, group.folder, rule));
    log.info('Always allow recorded', { approvalId: approval.approval_id, agent: group.folder, rule });
  } catch (err) {
    log.error('Always allow not recorded', { approvalId: approval.approval_id, err });
  }
}

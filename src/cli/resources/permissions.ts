/**
 * `ncl permissions` — per-agent network permissions (fork; FORK-README
 * "Per-agent network permissions"). Edits `data/agent-permissions.json`,
 * which the gateway approval coordinator reads for every network request.
 *
 * Not in GROUP_SCOPE_RESOURCES, so a group-scoped agent cannot run any of it.
 * A global-scope agent (Ruby) can read freely; every change that can widen
 * access (set, remove, unlisted, research grant) is held for admin approval,
 * so no agent grants itself rules or research mode without Tia's yes. Ending
 * research mode early only narrows access and is open. The host runs all of
 * it freely.
 */
import { TIMEZONE } from '../../config.js';
import { getAgentGroup, getAgentGroupByFolder } from '../../db/agent-groups.js';
import { getSession } from '../../db/sessions.js';
import {
  emptyPermissions,
  loadPermissions,
  normalizeHost,
  normalizeMethods,
  normalizePathPrefix,
  permissionsFilePath,
  removeRules,
  RESEARCH_DEFAULT_HOURS,
  RESEARCH_MAX_HOURS,
  UNLISTED_MODES,
  updatePermissions,
  upsertRule,
  validateFolder,
  type PermissionsFile,
  type UnlistedMode,
} from '../../agent-permissions.js';
import { formatLocalTime } from '../../timezone.js';
import { registerResource } from '../crud.js';

function readCurrent(): PermissionsFile {
  const loaded = loadPermissions();
  if (loaded.status === 'invalid') throw new Error(`${permissionsFilePath()} is invalid: ${loaded.error}`);
  return loaded.status === 'ok' ? loaded.file : emptyPermissions();
}

async function knownFolder(raw: unknown): Promise<string> {
  const folder = validateFolder(raw);
  if (!(await getAgentGroupByFolder(folder))) throw new Error(`no agent group with folder "${folder}"`);
  return folder;
}

const live = (data: PermissionsFile, now = Date.now()) => data.research.filter((g) => Date.parse(g.expiresAt) > now);

registerResource({
  name: 'permission',
  plural: 'permissions',
  // No table: the policy is a JSON file, so no generic operations read it.
  table: 'agent_permissions',
  description:
    'Per-agent network permissions: which sites each agent may reach (allow), must ask about (ask) or may never reach (never), ' +
    'what happens for sites off the global allowlist (unlisted: ask, never or read), and time-boxed research mode for one session.',
  idColumn: 'agent',
  columns: [],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      description: 'Show the rules, unlisted mode and active research grants. Use --agent <folder> for one agent.',
      args: [{ name: 'agent', type: 'string', description: 'Agent group folder, e.g. robert.' }],
      handler: async (args) => {
        const data = readCurrent();
        const agent = args.agent === undefined ? undefined : validateFolder(args.agent);
        const agents = agent ? { [agent]: data.agents[agent] ?? { unlisted: 'ask', rules: [] } } : data.agents;
        const research = live(data).filter((g) => !agent || g.agentFolder === agent);
        return { file: permissionsFilePath(), agents, research };
      },
    },
    set: {
      access: 'approval',
      description:
        'Add or replace a rule for one agent (same host, path prefix and methods replaces). Most specific rule wins: ' +
        'exact host over *.domain, longer path prefix, a method list over *, then never > ask > allow.',
      args: [
        { name: 'agent', type: 'string', required: true, description: 'Agent group folder, e.g. robert.' },
        { name: 'host', type: 'string', required: true, description: 'api.example.com or *.example.com (subdomains).' },
        { name: 'methods', type: 'string', description: 'Comma list such as GET,HEAD, or * (default).' },
        { name: 'path_prefix', type: 'string', description: 'Only this path and below, e.g. /v1/messages.' },
        { name: 'level', type: 'string', required: true, enum: ['allow', 'ask', 'never'], description: 'Decision.' },
        { name: 'label', type: 'string', description: 'Why the rule exists.' },
      ],
      examples: ['ncl permissions set --agent robert --host gmail.googleapis.com --level allow --label "Gmail API"'],
      handler: async (args) => {
        const folder = await knownFolder(args.agent);
        const rule = {
          host: normalizeHost(String(args.host)),
          methods: normalizeMethods(args.methods),
          pathPrefix: normalizePathPrefix(args.path_prefix),
          level: args.level,
          label: args.label,
        };
        return { agent: folder, rule: updatePermissions((data) => upsertRule(data, folder, rule)) };
      },
    },
    remove: {
      access: 'approval',
      description: 'Remove the rules for a host (and --path-prefix, if given; without it, the host-wide rules).',
      args: [
        { name: 'agent', type: 'string', required: true, description: 'Agent group folder.' },
        { name: 'host', type: 'string', required: true, description: 'Host exactly as in the rule.' },
        { name: 'path_prefix', type: 'string', description: 'Path prefix exactly as in the rule.' },
      ],
      handler: async (args) => {
        const folder = validateFolder(args.agent);
        const removed = updatePermissions((data) =>
          removeRules(data, folder, String(args.host), args.path_prefix as string | undefined),
        );
        if (removed === 0) throw new Error('no matching rule');
        return { agent: folder, removed };
      },
    },
    unlisted: {
      access: 'approval',
      description:
        'What happens when this agent reaches a site off the global allowlist with no rule: ask (approval card), never, ' +
        'or read (plain GET/HEAD reads to sites with no credential pass without a card, in every session; ' +
        'anything else, and any read to a site with a credential, asks as in ask). ' +
        'In ask and read mode, scheduled-task sessions refuse whatever would need a card.',
      args: [
        { name: 'agent', type: 'string', required: true, description: 'Agent group folder.' },
        { name: 'mode', type: 'string', required: true, enum: [...UNLISTED_MODES], description: 'ask, never or read.' },
      ],
      handler: async (args) => {
        const folder = await knownFolder(args.agent);
        const mode = args.mode as UnlistedMode;
        updatePermissions((data) => {
          (data.agents[folder] ??= { unlisted: 'ask', rules: [] }).unlisted = mode;
        });
        return { agent: folder, unlisted: mode };
      },
    },
    'research grant': {
      access: 'approval',
      description:
        `Research mode for one session: reads (GET/HEAD) to any site without cards, for --hours (default ${RESEARCH_DEFAULT_HOURS}, ` +
        `max ${RESEARCH_MAX_HOURS}). Sites with a credential are blocked entirely while it lasts; writes to unlisted sites are denied; ` +
        'model traffic keeps working.',
      args: [
        { name: 'session', type: 'string', required: true, description: 'Session id.' },
        { name: 'hours', type: 'number', description: `1–${RESEARCH_MAX_HOURS}, default ${RESEARCH_DEFAULT_HOURS}.` },
        { name: 'topic', type: 'string', required: true, description: 'What the research is for.' },
      ],
      handler: async (args) => {
        const hours = args.hours === undefined ? RESEARCH_DEFAULT_HOURS : Number(args.hours);
        if (!(hours > 0 && hours <= RESEARCH_MAX_HOURS))
          throw new Error(`--hours must be more than 0 and at most ${RESEARCH_MAX_HOURS}`);
        const topic = String(args.topic).trim();
        if (!topic || topic.length > 300) throw new Error('--topic must be 1–300 characters');
        const session = await getSession(String(args.session));
        if (!session || session.status !== 'active') throw new Error(`no active session ${String(args.session)}`);
        const group = await getAgentGroup(session.agent_group_id);
        if (!group) throw new Error('session has no agent group');
        const now = new Date();
        const grant = {
          sessionId: session.id,
          agentFolder: group.folder,
          topic,
          grantedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + hours * 3_600_000).toISOString(),
        };
        updatePermissions((data) => {
          data.research = data.research.filter((g) => g.sessionId !== session.id);
          data.research.push(grant);
        });
        return { ...grant, until: formatLocalTime(grant.expiresAt, TIMEZONE) };
      },
    },
    'research revoke': {
      access: 'open',
      description: 'End research mode for a session now. Open to agents: it only narrows access.',
      args: [{ name: 'session', type: 'string', required: true, description: 'Session id.' }],
      handler: async (args) => {
        const sessionId = String(args.session);
        const removed = updatePermissions((data) => {
          const before = data.research.length;
          data.research = data.research.filter((g) => g.sessionId !== sessionId);
          return before - data.research.length;
        });
        return { session: sessionId, revoked: removed > 0 };
      },
    },
    'research list': {
      access: 'open',
      description: 'Active research grants.',
      args: [],
      handler: async () => live(readCurrent()).map((g) => ({ ...g, until: formatLocalTime(g.expiresAt, TIMEZONE) })),
    },
  },
});

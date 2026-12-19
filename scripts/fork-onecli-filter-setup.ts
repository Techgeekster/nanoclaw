/**
 * Fork (FORK-README "Egress filter in front of OneCLI"): build and start
 * NanoClaw's egress front as its own container, in front of OneCLI.
 *
 * What it does, in order:
 *   1. creates the front's material if absent, under
 *      data/session-materials/onecli-filter/ (never replaces an existing CA or
 *      identity key: running agents trust the CA and hold identities signed
 *      with the key);
 *   2. records OneCLI's CA as the only CA the front trusts upstream;
 *   3. writes front.json (no credential in it);
 *   4. builds the image from the pinned bases, running the front's Go tests;
 *   5. checks OneCLI's TLS settings (no wildcard in GATEWAY_SKIP_VERIFY_HOSTS,
 *      no GATEWAY_DANGER_ACCEPT_INVALID_CERTS) and the two networks (nothing but
 *      the front, the test-env forwarder and this install's agents on the
 *      agents' network), then replaces the front container: read-only,
 *      non-root, every capability dropped, on the OneCLI network, and attached
 *      to the agents' internal network under its own alias.
 *
 * What it does NOT do: touch OneCLI, `.env`, the host service or any agent
 * container. Selecting the provider and turning egress lockdown on are the
 * cutover steps in FORK-README, done by hand.
 *
 * Run from the repo root:
 *   pnpm exec tsx scripts/fork-onecli-filter-setup.ts            # all five steps
 *   pnpm exec tsx scripts/fork-onecli-filter-setup.ts --plan     # print what it would do
 *   pnpm exec tsx scripts/fork-onecli-filter-setup.ts --build    # steps 1-4, start nothing
 *
 * Environment (process or `.env`): NANOCLAW_ONECLI_FILTER_CONTAINER, _PORT,
 * _UPSTREAM (default http://onecli:10255), NANOCLAW_ONECLI_FILTER_UPSTREAM_NETWORK
 * (default onecli_onecli), NANOCLAW_EGRESS_NETWORK, ONECLI_URL, ONECLI_API_KEY,
 * ONECLI_GATEWAY_CONTAINER (default onecli), NANOCLAW_ONECLI_COMPOSE_DIR
 * (default ~/.onecli: its docker-compose.yml and docker-compose.override.yml).
 * No secret is printed: output is file names, image ids, network and container names.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OneCLI } from '@onecli-sh/sdk';
import { parse as parseYaml } from 'yaml';

import { EGRESS_NETWORK } from '../src/config.js';
import { GATEWAY_ROLE, LABELS } from '../src/drivers/types.js';
import { readEnvFile } from '../src/env.js';
import {
  egressMembershipProblem,
  FRONT_HOST,
  listEgressMembers,
  onecliFrontConfig,
  readOnecliFilterSettings,
  type OnecliFilterSettings,
} from '../src/gateway-providers/onecli-filtered.js';
import { getInstallSlug } from '../src/install-slug.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontSource = path.join(repo, '.claude/skills/add-iron-proxy/front-proxy');
const dockerfile = path.join(repo, 'scripts/fork-onecli-filter/Dockerfile');
const ironPins = JSON.parse(
  fs.readFileSync(path.join(repo, '.claude/skills/add-iron-proxy/versions.json'), 'utf8'),
) as Record<string, string>;

/** Changes whenever the front's source, its Dockerfile or the pinned Iron source (its gRPC types) changes. */
export function frontImageHash(): string {
  const hash = createHash('sha256').update(ironPins['iron-proxy-commit']).update(fs.readFileSync(dockerfile));
  for (const file of fs.readdirSync(frontSource).sort())
    hash.update(file).update(fs.readFileSync(path.join(frontSource, file)));
  return hash.digest('hex');
}

export const frontImageTag = (): string => `nanoclaw-egress-front:${frontImageHash().slice(0, 12)}`;

/** The `docker run` arguments for the front. Pure, so the hardening is a test, not a habit. */
export function frontRunArgs(
  settings: OnecliFilterSettings,
  options: { image: string; upstreamNetwork: string; slug: string; uid: number; gid: number },
): string[] {
  return [
    'run',
    '-d',
    '--name',
    settings.containerName,
    // Started on the network that reaches OneCLI; the agents' network is added after.
    '--network',
    options.upstreamNetwork,
    '--label',
    `${LABELS.install}=${options.slug}`,
    '--label',
    `${LABELS.role}=${GATEWAY_ROLE}`,
    '--user',
    `${options.uid}:${options.gid}`,
    '--restart',
    'unless-stopped',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '512m',
    // Whole directories, read-only: a single-file mount would keep the old file
    // after this script replaces one.
    '-v',
    `${settings.root}:/etc/nanoclaw-front:ro`,
    '-v',
    `${settings.approvalDir}:/run/nanoclaw-gateway:ro`,
    options.image,
  ];
}

function docker(args: string[], timeout = 60_000): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function dockerQuiet(args: string[]): string | undefined {
  try {
    return docker(args);
  } catch {
    return undefined;
  }
}

function writeAtomic(file: string, content: string | Buffer, mode: number): void {
  const pending = `${file}.pending-${process.pid}`;
  fs.writeFileSync(pending, content, { mode });
  fs.chmodSync(pending, mode);
  fs.renameSync(pending, file);
}

function ensureMaterial(settings: OnecliFilterSettings): void {
  fs.mkdirSync(settings.root, { recursive: true, mode: 0o700 });
  fs.chmodSync(settings.root, 0o700);
  fs.mkdirSync(settings.approvalDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(settings.caCert) !== fs.existsSync(settings.caKey))
    throw new Error(`Half a CA in ${settings.root}: restore the missing file or remove both, then run again`);
  if (!fs.existsSync(settings.caCert)) {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-keyout',
        settings.caKey,
        '-out',
        settings.caCert,
        '-days',
        '3650',
        '-subj',
        `/CN=NanoClaw Egress Front CA ${getInstallSlug(repo)}`,
        '-addext',
        'basicConstraints=critical,CA:TRUE,pathlen:0',
        '-addext',
        'keyUsage=critical,keyCertSign,cRLSign',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 },
    );
    fs.chmodSync(settings.caKey, 0o600);
    fs.chmodSync(settings.caCert, 0o644);
    console.log(`Created the front's CA: ${settings.caCert}`);
  }
  if (!fs.existsSync(settings.identityKey)) {
    writeAtomic(settings.identityKey, randomBytes(48), 0o600);
    console.log(`Created the front's identity key: ${settings.identityKey}`);
  }
  if (!fs.existsSync(settings.localHostsFile)) {
    writeAtomic(settings.localHostsFile, '[]\n', 0o600);
    console.log(`Created an empty local-hosts list: ${settings.localHostsFile}`);
  }
}

/** OneCLI's own CA, from the same API the host uses for every session. */
async function recordUpstreamCa(settings: OnecliFilterSettings): Promise<void> {
  const env = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
  const onecli = new OneCLI({
    url: process.env.ONECLI_URL || env.ONECLI_URL,
    apiKey: process.env.ONECLI_API_KEY || env.ONECLI_API_KEY,
  });
  const { caCertificate } = await onecli.getContainerConfig();
  const certificate = new X509Certificate(caCertificate);
  if (!certificate.ca) throw new Error('OneCLI returned a certificate that is not a CA');
  const changed = !fs.existsSync(settings.upstreamCa) || fs.readFileSync(settings.upstreamCa, 'utf8') !== caCertificate;
  if (changed) writeAtomic(settings.upstreamCa, caCertificate, 0o600);
  console.log(
    `OneCLI CA ${changed ? 'recorded' : 'unchanged'}: ${certificate.subject.replace(/\n/g, ', ')} (${certificate.fingerprint256.slice(0, 23)}…)`,
  );
}

function buildImage(): string {
  const tag = frontImageTag();
  const cached = dockerQuiet(['image', 'inspect', tag, '--format', '{{.Id}}']);
  if (cached) {
    console.log(`Image ${tag} is already built`);
    return tag;
  }
  const context = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-egress-front-'));
  try {
    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: context,
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 120_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    console.log(
      `Fetching the pinned Iron Proxy source (${ironPins['iron-proxy-commit'].slice(0, 12)}) for the front's gRPC types…`,
    );
    git(['init', '-q']);
    git(['remote', 'add', 'origin', ironPins['iron-proxy-source']]);
    git(['fetch', '-q', '--depth', '1', 'origin', ironPins['iron-proxy-commit']]);
    git(['checkout', '-q', '--detach', 'FETCH_HEAD']);
    fs.rmSync(path.join(context, '.git'), { recursive: true, force: true });
    fs.cpSync(frontSource, path.join(context, '_front-proxy'), { recursive: true });
    console.log(`Building ${tag} (runs the front's tests; a few minutes the first time)…`);
    docker(
      ['build', '-q', '-f', dockerfile, '-t', tag, '--label', `ai.nanoclaw.egress-front=${frontImageHash()}`, context],
      1_200_000,
    );
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
  return tag;
}

/**
 * L1: OneCLI may skip certificate checks for named hosts (the LAN relay's), but
 * never for a wildcard and never for every host: an approved site could then be
 * answered by anyone on the path, and the front cannot see it. Reads the
 * `environment` of every service in the compose files given (file name →
 * text). Returns the skip-verify hosts and the problems found.
 */
export function onecliTlsProblems(files: Record<string, string>): { skipVerifyHosts: string[]; problems: string[] } {
  const skipVerifyHosts: string[] = [];
  const problems: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    let doc: unknown;
    try {
      doc = parseYaml(text);
    } catch {
      problems.push(`${file} is not valid YAML`);
      continue;
    }
    const services = (doc as { services?: Record<string, { environment?: unknown }> } | null)?.services ?? {};
    for (const service of Object.values(services)) {
      const environment = service?.environment;
      const entries: Array<[string, string]> = Array.isArray(environment)
        ? environment.map((item) => {
            const [key, ...rest] = String(item).split('=');
            return [key.trim(), rest.join('=')];
          })
        : Object.entries((environment as Record<string, unknown> | undefined) ?? {}).map(([key, value]) => [
            key,
            value === null || value === undefined ? '' : String(value),
          ]);
      for (const [key, value] of entries) {
        // OneCLI reads this one with `is_ok()`: present at all, even empty, means every host.
        if (key === 'GATEWAY_DANGER_ACCEPT_INVALID_CERTS')
          problems.push(
            `${file} sets GATEWAY_DANGER_ACCEPT_INVALID_CERTS: OneCLI would verify no upstream certificate`,
          );
        if (key !== 'GATEWAY_SKIP_VERIFY_HOSTS') continue;
        for (const host of value.split(',').map((entry) => entry.trim().toLowerCase())) {
          if (!host) continue;
          skipVerifyHosts.push(host);
          if (host.includes('*'))
            problems.push(`${file}: GATEWAY_SKIP_VERIFY_HOSTS has the wildcard "${host}"; list exact names only`);
        }
      }
    }
  }
  return { skipVerifyHosts: [...new Set(skipVerifyHosts)], problems };
}

function checkOnecliTls(): void {
  const dir =
    process.env.NANOCLAW_ONECLI_COMPOSE_DIR ||
    readEnvFile(['NANOCLAW_ONECLI_COMPOSE_DIR']).NANOCLAW_ONECLI_COMPOSE_DIR ||
    path.join(os.homedir(), '.onecli');
  const files: Record<string, string> = {};
  for (const name of ['docker-compose.yml', 'docker-compose.override.yml']) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) files[file] = fs.readFileSync(file, 'utf8');
  }
  if (Object.keys(files).length === 0)
    throw new Error(
      `No OneCLI compose file in ${dir}; set NANOCLAW_ONECLI_COMPOSE_DIR to where OneCLI's compose files are`,
    );
  const { skipVerifyHosts, problems } = onecliTlsProblems(files);
  // Only this key is printed: it names hosts, never a credential.
  console.log(`OneCLI GATEWAY_SKIP_VERIFY_HOSTS: ${skipVerifyHosts.join(',') || '(none)'}`);
  if (problems.length > 0) throw new Error(problems.join('; '));
}

async function checkNetworks(settings: OnecliFilterSettings, upstreamNetwork: string): Promise<void> {
  if (dockerQuiet(['network', 'inspect', upstreamNetwork, '--format', '{{.Name}}']) === undefined)
    throw new Error(`Docker network "${upstreamNetwork}" (the one OneCLI is on) does not exist`);
  const internal = dockerQuiet(['network', 'inspect', EGRESS_NETWORK, '--format', '{{.Internal}}']);
  if (internal === undefined) {
    docker(['network', 'create', '--internal', EGRESS_NETWORK]);
    console.log(`Created the internal agents' network ${EGRESS_NETWORK}`);
  } else if (internal !== 'true') {
    throw new Error(`Docker network "${EGRESS_NETWORK}" is not internal; agents on it would have an uplink`);
  }
  // OneCLI (ONECLI_GATEWAY_CONTAINER) or anything else on the agents' network
  // would let an agent skip the front. The same check the provider runs.
  const problem = egressMembershipProblem(await listEgressMembers(EGRESS_NETWORK), {
    network: EGRESS_NETWORK,
    front: settings.containerName,
    installSlug: settings.installSlug,
    onecliContainer: settings.onecliContainer,
    upstreamHost: new URL(settings.upstreamProxy).hostname,
  });
  if (problem) throw new Error(problem);
}

function startFront(settings: OnecliFilterSettings, image: string, upstreamNetwork: string): void {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined || uid === 0)
    throw new Error('Run this as the (non-root) user that runs the NanoClaw host');
  if (dockerQuiet(['inspect', settings.containerName, '--format', '{{.Name}}']) !== undefined) {
    docker(['rm', '-f', settings.containerName]);
    console.log(`Removed the previous front container ${settings.containerName}`);
  }
  docker(frontRunArgs(settings, { image, upstreamNetwork, slug: getInstallSlug(repo), uid, gid }));
  docker(['network', 'connect', '--alias', FRONT_HOST, EGRESS_NETWORK, settings.containerName]);
  if (docker(['inspect', settings.containerName, '--format', '{{.State.Running}}']) !== 'true')
    throw new Error(`The front did not stay up; see: docker logs ${settings.containerName}`);
  console.log(
    `Front ${settings.containerName} is running on ${upstreamNetwork} and ${EGRESS_NETWORK} (as ${FRONT_HOST}:${settings.port}).`,
  );
}

async function main(): Promise<void> {
  const mode = process.argv.includes('--plan') ? 'plan' : process.argv.includes('--build') ? 'build' : 'all';
  const settings = readOnecliFilterSettings(process.env, repo);
  const upstreamNetwork =
    process.env.NANOCLAW_ONECLI_FILTER_UPSTREAM_NETWORK ||
    readEnvFile(['NANOCLAW_ONECLI_FILTER_UPSTREAM_NETWORK']).NANOCLAW_ONECLI_FILTER_UPSTREAM_NETWORK ||
    'onecli_onecli';
  if (mode === 'plan') {
    console.log(
      [
        `material:         ${settings.root}`,
        `image:            ${frontImageTag()}`,
        `container:        ${settings.containerName}`,
        `upstream proxy:   ${settings.upstreamProxy} (on network ${upstreamNetwork})`,
        `agents' network:  ${EGRESS_NETWORK} (alias ${FRONT_HOST}:${settings.port})`,
        'Nothing was changed.',
      ].join('\n'),
    );
    return;
  }
  checkOnecliTls();
  ensureMaterial(settings);
  await recordUpstreamCa(settings);
  writeAtomic(settings.frontConfig, `${JSON.stringify(onecliFrontConfig(settings), null, 2)}\n`, 0o600);
  console.log(`Wrote ${settings.frontConfig}`);
  const image = buildImage();
  if (mode === 'build') {
    console.log('Built; nothing started (--build).');
    return;
  }
  await checkNetworks(settings, upstreamNetwork);
  startFront(settings, image, upstreamNetwork);
  console.log('Next: the cutover steps in FORK-README, "Egress filter in front of OneCLI".');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // Message only: never an object that could carry a response body.
    console.error(`Failed: ${error instanceof Error ? error.message : 'unexpected error'}`);
    process.exitCode = 1;
  });
}

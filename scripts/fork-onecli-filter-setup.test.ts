import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readOnecliFilterSettings } from '../src/gateway-providers/onecli-filtered.js';
import { frontImageHash, frontImageTag, frontRunArgs, onecliTlsProblems } from './fork-onecli-filter-setup.js';

const settings = readOnecliFilterSettings({}, '/srv/nanoclaw', {});
const args = frontRunArgs(settings, {
  image: 'nanoclaw-egress-front:abc',
  upstreamNetwork: 'onecli_onecli',
  slug: 'a1b2c3d4',
  uid: 1000,
  gid: 1000,
});
const flag = (name: string) => args[args.indexOf(name) + 1];

describe('fork-onecli-filter-setup', () => {
  it('runs the front read-only, non-root, with every capability dropped', () => {
    expect(args).toContain('--read-only');
    expect(flag('--cap-drop')).toBe('ALL');
    expect(flag('--security-opt')).toBe('no-new-privileges');
    expect(flag('--user')).toBe('1000:1000');
    expect(args).not.toContain('--privileged');
    expect(args.some((arg) => arg.startsWith('--cap-add'))).toBe(false);
  });

  it('publishes no host port and starts on the OneCLI network only', () => {
    expect(args.some((arg) => arg === '-p' || arg === '--publish' || arg === '-P')).toBe(false);
    expect(args.filter((arg) => arg === '--network')).toHaveLength(1);
    expect(flag('--network')).toBe('onecli_onecli');
    expect(args.some((arg) => arg.includes('host.docker.internal'))).toBe(false);
  });

  it('mounts only its own material and the approval socket directory, read-only, and passes no environment', () => {
    const mounts = args.filter((_, i) => args[i - 1] === '-v');
    expect(mounts).toEqual([
      '/srv/nanoclaw/data/session-materials/onecli-filter:/etc/nanoclaw-front:ro',
      '/srv/nanoclaw/data/session-materials/onecli-filter/approval:/run/nanoclaw-gateway:ro',
    ]);
    expect(args.some((arg) => arg === '-e' || arg === '--env' || arg === '--env-file')).toBe(false);
    expect(args.some((arg) => arg.includes('docker.sock'))).toBe(false);
  });

  it('labels the container as this install’s gateway, so core never reaps it', () => {
    const labels = args.filter((_, i) => args[i - 1] === '--label');
    expect(labels).toEqual(['nanoclaw-install=a1b2c3d4', 'nanoclaw-role=gateway']);
    expect(args.at(-1)).toBe('nanoclaw-egress-front:abc');
  });

  it('tags the image by its inputs and builds from bases pinned by digest', () => {
    expect(frontImageTag()).toBe(`nanoclaw-egress-front:${frontImageHash().slice(0, 12)}`);
    const dockerfile = fs.readFileSync(path.join(process.cwd(), 'scripts/fork-onecli-filter/Dockerfile'), 'utf8');
    const bases = dockerfile.split('\n').filter((line) => line.startsWith('FROM '));
    expect(bases).toHaveLength(2);
    for (const base of bases) expect(base).toMatch(/@sha256:[0-9a-f]{64}/);
    expect(dockerfile).toMatch(/^USER 65532:65532$/m);
  });

  it('accepts exact skip-verify hosts and reports them (L1)', () => {
    const result = onecliTlsProblems({
      'docker-compose.yml': 'services:\n  onecli:\n    environment:\n      APP_URL: http://x\n',
      'docker-compose.override.yml':
        'services:\n  onecli:\n    environment:\n      GATEWAY_SKIP_VERIFY_HOSTS: unifi.home.lan, HA.home.lan\n',
    });
    expect(result).toEqual({ skipVerifyHosts: ['unifi.home.lan', 'ha.home.lan'], problems: [] });
  });

  it('fails on a wildcard skip-verify host or GATEWAY_DANGER_ACCEPT_INVALID_CERTS in any form (L1)', () => {
    for (const environment of [
      '      GATEWAY_SKIP_VERIFY_HOSTS: unifi.home.lan,*.home.lan',
      '      GATEWAY_SKIP_VERIFY_HOSTS: "*"',
      '      - GATEWAY_SKIP_VERIFY_HOSTS=*.lan',
      '      GATEWAY_DANGER_ACCEPT_INVALID_CERTS: "false"',
      '      GATEWAY_DANGER_ACCEPT_INVALID_CERTS:',
      '      - GATEWAY_DANGER_ACCEPT_INVALID_CERTS',
    ]) {
      const { problems } = onecliTlsProblems({
        'docker-compose.override.yml': `services:\n  onecli:\n    environment:\n${environment}\n`,
      });
      expect(problems, environment).toHaveLength(1);
    }
    expect(onecliTlsProblems({ 'x.yml': 'services: [unclosed' }).problems).toHaveLength(1);
  });
});

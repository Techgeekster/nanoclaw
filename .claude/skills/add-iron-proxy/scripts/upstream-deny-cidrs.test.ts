import { describe, expect, it } from 'vitest';

import { DEFAULT_UPSTREAM_DENY_CIDRS, upstreamDenyCidrArgs } from './setup.js';

// Fork (FORK-README "Per-agent network permissions"): Iron's env list replaces its
// defaults, so the fallback must keep every default and add the LAN ranges.
describe('upstream deny CIDRs for the central proxy', () => {
  it('keeps Iron defaults and the YAML list, and adds the LAN ranges but never 172.16/12', () => {
    for (const cidr of [
      '169.254.169.254/32',
      'fd00:ec2::254/128',
      'fd20:ce::254/128',
      '127.0.0.0/8',
      '::1/128',
      '169.254.0.0/16',
      'fe80::/10',
      '0.0.0.0/32',
      '::/128',
      '10.0.0.0/8',
      '192.168.0.0/16',
      '100.64.0.0/10',
      'fc00::/7',
    ])
      expect(DEFAULT_UPSTREAM_DENY_CIDRS).toContain(cidr);
    expect(DEFAULT_UPSTREAM_DENY_CIDRS).not.toContain('172.16.0.0/12');
    expect(upstreamDenyCidrArgs(undefined)).toEqual([
      '-e',
      `IRON_PROXY_UPSTREAM_DENY_CIDRS=${DEFAULT_UPSTREAM_DENY_CIDRS.join(',')}`,
    ]);
    expect(upstreamDenyCidrArgs('  ')).toEqual(upstreamDenyCidrArgs(undefined));
  });

  it('uses the project value as given', () => {
    expect(upstreamDenyCidrArgs('127.0.0.0/8, ::1/128')).toEqual([
      '-e',
      'IRON_PROXY_UPSTREAM_DENY_CIDRS=127.0.0.0/8,::1/128',
    ]);
  });

  it.each(['10.0.0.0', '10.0.0.0/33', 'fc00::/129', 'example.com/8', '10.0.0.0/8,,'])('refuses %s', (value) => {
    expect(() => upstreamDenyCidrArgs(value)).toThrow(/NANOCLAW_IRON_UPSTREAM_DENY_CIDRS/);
  });
});

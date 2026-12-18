import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { envValue, readEnvFile, readEnvOrProcess } from './env.js';

/**
 * `envValue` is the single-key form of `readEnvFile` — same file, same parser,
 * same rules. These pin that equivalence, because the reason it exists is that
 * a second hand-rolled parser drifted from this one on quoted values.
 */
describe('envValue', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-env-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const write = (content: string): void => fs.writeFileSync(path.join(root, '.env'), content);

  it('strips surrounding quotes, exactly as readEnvFile does', () => {
    write('TZ="America/New_York"\nPLAIN=bare\nSINGLE=\'quoted\'\n');
    expect(envValue('TZ', root)).toBe('America/New_York');
    expect(envValue('PLAIN', root)).toBe('bare');
    expect(envValue('SINGLE', root)).toBe('quoted');
    for (const key of ['TZ', 'PLAIN', 'SINGLE']) {
      expect(envValue(key, root)).toBe(readEnvFile([key], root)[key]);
    }
  });

  it('preserves a quoted value that contains spaces', () => {
    write('TEMPLATE_PATH="/opt/my templates"\n');
    expect(envValue('TEMPLATE_PATH', root)).toBe('/opt/my templates');
  });

  it('returns undefined for a missing key, an empty value, and a missing file', () => {
    write('SET=value\nEMPTY=\n# COMMENT=no\n');
    expect(envValue('ABSENT', root)).toBeUndefined();
    expect(envValue('EMPTY', root)).toBeUndefined();
    expect(envValue('COMMENT', root)).toBeUndefined();
    expect(envValue('SET', path.join(root, 'nowhere'))).toBeUndefined();
  });

  it('keeps = inside the value', () => {
    write('TOKEN=abc=def==\n');
    expect(envValue('TOKEN', root)).toBe('abc=def==');
  });
});

describe('readEnvOrProcess and NANOCLAW_SECRETS_FILE', () => {
  let root: string;
  const saved = { ...process.env };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-env-'));
    delete process.env.NANOCLAW_SECRETS_FILE;
    delete process.env.ENV_TEST_KEY;
  });

  afterEach(() => {
    process.env = { ...saved };
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('prefers the process environment over .env', () => {
    fs.writeFileSync(path.join(root, '.env'), 'ENV_TEST_KEY=from-file\n');
    expect(readEnvOrProcess(['ENV_TEST_KEY'], root).ENV_TEST_KEY).toBe('from-file');
    process.env.ENV_TEST_KEY = 'from-process';
    expect(readEnvOrProcess(['ENV_TEST_KEY'], root).ENV_TEST_KEY).toBe('from-process');
  });

  it('reads NANOCLAW_SECRETS_FILE, which wins over .env', () => {
    fs.writeFileSync(path.join(root, '.env'), 'ENV_TEST_KEY=from-env\nOTHER=kept\n');
    const secrets = path.join(root, 'secrets.env');
    fs.writeFileSync(secrets, 'ENV_TEST_KEY=from-secrets\n');
    process.env.NANOCLAW_SECRETS_FILE = secrets;
    expect(readEnvFile(['ENV_TEST_KEY', 'OTHER'], root)).toEqual({ ENV_TEST_KEY: 'from-secrets', OTHER: 'kept' });
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { CONNECTOR_STUB, syncConnectorLoginFile, withoutEnvToken } from './claude-connectors.js';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('claude connectors', () => {
  it('writes the placeholder login file for a listed group', () => {
    const d = tmp();
    expect(syncConnectorLoginFile(d, 'pawsavvy', new Set(['pawsavvy']))).toBe(true);
    const file = path.join(d, '.credentials.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(CONNECTOR_STUB);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('removes its own placeholder when the group leaves the list, but never a real login', () => {
    const d = tmp();
    const file = path.join(d, '.credentials.json');
    syncConnectorLoginFile(d, 'pawsavvy', new Set(['pawsavvy']));
    expect(syncConnectorLoginFile(d, 'pawsavvy', new Set())).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'real' } }));
    syncConnectorLoginFile(d, 'pawsavvy', new Set());
    expect(fs.existsSync(file)).toBe(true);
  });

  it('drops only the env token', () => {
    expect(withoutEnvToken({ CLAUDE_CODE_OAUTH_TOKEN: 'placeholder', HTTPS_PROXY: 'x' })).toEqual({ HTTPS_PROXY: 'x' });
  });
});

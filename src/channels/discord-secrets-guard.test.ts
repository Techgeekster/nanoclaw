/**
 * Fork guard: the main Discord bot's token may live outside `.env`, in the file
 * named by NANOCLAW_SECRETS_FILE (see FORK-README section 8 and docs/SECURITY.md).
 *
 * That works only because the registry-owned `discord.ts` reads its keys through
 * `readEnvFile`, which honors NANOCLAW_SECRETS_FILE. `/update-nanoclaw` replaces
 * `discord.ts` from the `channels` branch, and its validation runs this suite, so
 * an upstream change to how that file reads the token fails here instead of
 * silently disconnecting the bot once the token is gone from `.env`.
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.join(__dirname, 'discord.ts'), 'utf8');

describe('discord.ts still reads its token through readEnvFile', () => {
  it('imports readEnvFile from ../env.js', () => {
    expect(source).toMatch(/import\s*\{[^}]*\breadEnvFile\b[^}]*\}\s*from\s*'\.\.\/env\.js'/);
  });

  it('reads DISCORD_BOT_TOKEN with readEnvFile', () => {
    expect(source).toMatch(/readEnvFile\(\s*\[[^\]]*'DISCORD_BOT_TOKEN'/);
  });
});

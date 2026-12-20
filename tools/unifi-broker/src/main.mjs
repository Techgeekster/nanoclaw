#!/usr/bin/env node
// Entry point: load config and key, open the audit log, listen on the socket.

import { loadConfig, readApiKey, DEFAULT_CONFIG_PATH } from './config.mjs';
import { registerSecret, logLine, describeError } from './log.mjs';
import { AuditLog } from './audit.mjs';
import { startBroker, VERSION } from './server.mjs';

function die(message) {
  logLine(`fatal: ${message}`);
  process.exit(2);
}

async function main() {
  const configPath = process.env.UNIFI_BROKER_CONFIG || DEFAULT_CONFIG_PATH;
  let config;
  let apiKey;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    die(err && err.name === 'ConfigError' ? err.message : 'Could not load the config.');
  }
  try {
    apiKey = readApiKey(config.api_key_file);
  } catch (err) {
    die(err && err.name === 'ConfigError' ? err.message : 'Could not read the API key file.');
  }
  registerSecret(apiKey);

  let audit;
  try {
    audit = await AuditLog.open(config.audit_log);
  } catch (err) {
    die(`Could not open the audit log (${describeError(err)}).`);
  }
  if (!audit.chainOk) logLine('WARNING: the audit log hash chain is broken; status will report audit_chain_ok=false.');

  let broker;
  try {
    broker = await startBroker({ config, apiKey, audit });
  } catch (err) {
    die(err instanceof Error ? err.message : 'Could not start the socket server.');
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    logLine('stopping');
    // Stop taking new connections, then let a write already past its intent line
    // finish and reply (worst case about 62 s) before exiting. A hard stop would
    // leave the caller with a dropped connection for a write that may have happened.
    const timer = setTimeout(() => process.exit(0), 75_000);
    timer.unref();
    const closing = broker.close();
    try { await broker.drain(); } catch { /* ignore */ }
    await Promise.race([closing, new Promise((r) => setTimeout(r, 2000))]);
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('uncaughtException', (err) => {
    logLine(`uncaught exception: ${describeError(err)}`);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    logLine(`unhandled rejection: ${describeError(err)}`);
    process.exit(1);
  });

  logLine(`v${VERSION} listening on ${config.socket_path} (dry_run=${config.dry_run !== false})`);
}

main().catch((err) => die(describeError(err)));

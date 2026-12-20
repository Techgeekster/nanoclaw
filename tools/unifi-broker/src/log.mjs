// stderr logging with secret redaction. Every log line passes through redact(),
// so a registered secret can never reach stderr even by accident.

const secrets = new Set();

export function registerSecret(value) {
  if (typeof value === 'string' && value.length > 0) secrets.add(value);
}

export function redact(text) {
  let out = String(text);
  for (const s of secrets) out = out.split(s).join('[redacted]');
  return out;
}

export function logLine(message) {
  try {
    process.stderr.write(redact(`unifi-broker: ${message}`) + '\n');
  } catch {
    // stderr gone; nothing more we can do
  }
}

// A logger that writes at most `max` lines per `windowMs`, then one line saying
// how many were suppressed when the next window opens. For noise a client can
// trigger (bad JSON, oversized or slow requests).
export function rateLimitedLogger(max = 10, windowMs = 60_000, clock = () => Date.now()) {
  let windowStart = -Infinity;
  let used = 0;
  let suppressed = 0;
  return (message) => {
    const t = clock();
    if (t - windowStart >= windowMs) {
      if (suppressed > 0) logLine(`(${suppressed} similar lines suppressed)`);
      windowStart = t;
      used = 0;
      suppressed = 0;
    }
    if (used < max) {
      used += 1;
      logLine(message);
      return true;
    }
    suppressed += 1;
    return false;
  };
}

// Describe an unexpected error without its message text (which could echo
// untrusted data): name and code only.
export function describeError(err) {
  if (!err || typeof err !== 'object') return typeof err;
  const name = typeof err.name === 'string' ? err.name : 'Error';
  const code = typeof err.code === 'string' ? ` (${err.code})` : '';
  return `${name}${code}`;
}

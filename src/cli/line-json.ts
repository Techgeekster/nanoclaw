/**
 * One line-delimited JSON exchange over a Unix socket: connect, write one
 * JSON line, read one JSON line back, close. Shared by the `ncl` host client
 * (socket-client.ts) and the host's own outbound calls to local services
 * (modules/unifi/broker-client.ts).
 *
 * Rejects with the raw `net` error for connection failures (so callers can
 * read `code`: ENOENT, ECONNREFUSED, EACCES…) and with a LineJsonError for
 * everything that goes wrong after connecting.
 */
import net from 'net';

export class LineJsonError extends Error {
  constructor(
    readonly kind: 'timeout' | 'malformed' | 'closed',
    message: string,
  ) {
    super(message);
  }
}

export interface LineJsonOptions {
  /** Names the other end in error messages ("host", "unifi broker"). */
  peer: string;
  /** Give up after this long, connect and reply together. Omit to wait forever. */
  timeoutMs?: number;
}

export function requestLineJson(socketPath: string, payload: unknown, opts: LineJsonOptions): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buffer = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settle = (action: 'resolve' | 'reject', valueOrErr: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // destroy, not end: after a timeout the peer may never read or close.
      client.destroy();
      if (action === 'resolve') resolve(valueOrErr);
      else reject(valueOrErr);
    };

    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(
        () => settle('reject', new LineJsonError('timeout', `${opts.peer} did not answer within ${opts.timeoutMs}ms`)),
        opts.timeoutMs,
      );
    }

    client.on('connect', () => {
      client.write(JSON.stringify(payload) + '\n');
    });

    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      const line = buffer.slice(0, idx);
      try {
        settle('resolve', JSON.parse(line));
      } catch (e) {
        settle(
          'reject',
          new LineJsonError(
            'malformed',
            `malformed response from ${opts.peer}: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      }
    });

    client.on('error', (err) => settle('reject', err));
    client.on('close', () => {
      settle('reject', new LineJsonError('closed', `${opts.peer} closed connection before sending response`));
    });
  });
}

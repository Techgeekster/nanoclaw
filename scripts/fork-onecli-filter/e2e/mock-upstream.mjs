// Fork e2e: a throwaway HTTPS origin. Echoes what it received as JSON and
// answers WebSocket upgrades with a frame echo. Self-signed on purpose: the
// throwaway OneCLI lists its names in GATEWAY_SKIP_VERIFY_HOSTS.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';

execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    '/tmp/k.pem',
    '-out',
    '/tmp/c.pem',
    '-days',
    '1',
    '-subj',
    '/CN=mock-upstream',
  ],
  { stdio: 'ignore' },
);
const server = https.createServer(
  { key: fs.readFileSync('/tmp/k.pem'), cert: fs.readFileSync('/tmp/c.pem') },
  (req, res) => {
    const body = JSON.stringify({
      origin: 'mock-upstream',
      host: req.headers.host,
      method: req.method,
      path: req.url,
      headers: req.headers,
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  },
);
server.on('upgrade', (req, socket) => {
  // For the browser-identity checks: what reached the origin on each handshake.
  console.log(`UPGRADE ${JSON.stringify({ path: req.url, headers: req.headers })}`);
  const accept = createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let buffered = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    // Short masked text frames only: enough for the echo check.
    while (buffered.length >= 6) {
      const length = buffered[1] & 0x7f;
      if (length > 125 || buffered.length < 6 + length) return;
      const mask = buffered.subarray(2, 6);
      const payload = Buffer.from(buffered.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]));
      if ((buffered[0] & 0x0f) === 0x8) return socket.end(Buffer.from([0x88, 0x00]));
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
      buffered = buffered.subarray(6 + length);
    }
  });
  socket.on('error', () => {});
});
server.listen(443, () => console.log('mock upstream listening on 443'));

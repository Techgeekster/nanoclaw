// Fork e2e: one WebSocket round trip from the fake agent, through the proxy in
// HTTPS_PROXY, trusting only the CA in NODE_EXTRA_CA_CERTS. Prints the echo.
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

const host = process.argv[2];
// Optional: the request path, and one extra header line (e.g. an Origin, as a browser sends).
const requestPath = process.argv[3] ?? '/socket';
const extra = process.argv[4] ? `${process.argv[4]}\r\n` : '';
const proxy = new URL(process.env.HTTPS_PROXY);
const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString(
  'base64',
);
const fail = (message) => {
  console.log(`WS FAIL ${message}`);
  process.exit(1);
};
setTimeout(() => fail('timeout'), 15000);
const raw = net.connect(Number(proxy.port), proxy.hostname, () => {
  raw.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
});
raw.once('data', (reply) => {
  const status = reply.toString().split('\r\n')[0];
  if (!status.includes(' 200')) fail(`CONNECT ${status}`);
  const socket = tls.connect(
    { socket: raw, servername: host, ca: fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS) },
    () => {
      socket.write(
        `GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n${extra}\r\n`,
      );
    },
  );
  let upgraded = false;
  let received = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
    if (!upgraded) {
      const end = received.indexOf('\r\n\r\n');
      if (end < 0) return;
      const line = received.subarray(0, end).toString().split('\r\n')[0];
      if (!line.includes(' 101')) fail(`upgrade ${line}`);
      upgraded = true;
      received = received.subarray(end + 4);
      const payload = Buffer.from('ping-through-both-hops');
      const mask = randomBytes(4);
      socket.write(
        Buffer.concat([
          Buffer.from([0x81, 0x80 | payload.length]),
          mask,
          Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4])),
        ]),
      );
    }
    if (upgraded && received.length >= 2 && received.length >= 2 + (received[1] & 0x7f)) {
      console.log(`WS OK 101, echo=${received.subarray(2, 2 + (received[1] & 0x7f)).toString()}`);
      process.exit(0);
    }
  });
  socket.on('error', (error) => fail(error.message));
});
raw.on('error', (error) => fail(error.message));

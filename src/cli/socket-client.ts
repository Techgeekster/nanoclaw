/**
 * SocketTransport — client side. Used by the `ncl` binary when running on
 * the host (i.e. invoked from a shell or by Claude in the project).
 *
 * Wire format: line-delimited JSON. One request per connection; the server
 * writes one response and closes.
 */
import path from 'path';

import { DATA_DIR } from '../config.js';
import type { RequestFrame, ResponseFrame } from './frame.js';
import { requestLineJson } from './line-json.js';
import type { Transport } from './transport.js';

export const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');

export class SocketTransport implements Transport {
  constructor(private readonly socketPath: string = DEFAULT_SOCKET_PATH) {}

  async sendFrame(req: RequestFrame): Promise<ResponseFrame> {
    return (await requestLineJson(this.socketPath, req, { peer: 'host' })) as ResponseFrame;
  }
}

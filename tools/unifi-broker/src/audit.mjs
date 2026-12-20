// Append-only, hash-chained JSON-lines audit log.
// Each line: ts, txn, phase, action, caller, mac, reason, result, detail, prev, hash.
// hash = sha256 of the line's JSON without the hash field; prev = previous line's hash.
//
// What the chain does and does not do: it detects accidental damage and naive
// edits. Someone who can write the log file can rebuild the chain. The hashes
// of intent and outcome lines are also written to stderr (journald) as a
// second record; that copy holds only hashes, not the lines themselves.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { isoLocal } from './guards.mjs';
import { logLine } from './log.mjs';

export const GENESIS = '0'.repeat(64);
const FIELDS = ['ts', 'txn', 'phase', 'action', 'caller', 'mac', 'reason', 'result', 'detail', 'prev'];

// Entries kept in memory: every intent and outcome line (few, because real
// writes are rate limited) plus the most recent MAX_OTHER other lines.
export const MAX_OTHER = 500;
// A line longer than this is never held in memory; it is hashed in pieces and
// treated as damage.
export const MAX_LINE_BYTES = 1024 * 1024;
const READ_CHUNK = 256 * 1024;
const NEWLINE = Buffer.of(0x0a);

// Outcome detail for a real attempt whose intent line reached the file but
// whose flush failed, so the create request was never sent. Such an attempt
// does not count toward the rate limit.
export const NOT_SENT_DETAIL = 'audit log flush failed; the create request was not sent';
// Result of the marker line written after an incomplete (torn) line.
export const TORN_RESULT = 'torn_line_ignored';

export function hashEntry(entry) {
  const ordered = {};
  for (const k of FIELDS) ordered[k] = entry[k] ?? null;
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

export function newTxn() {
  return crypto.randomBytes(8).toString('hex');
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isWritePhase = (e) => !!e && (e.phase === 'intent' || e.phase === 'outcome');
const tornDetail = (bytes, hash) => `ignored an incomplete line of ${bytes} bytes, sha256 ${hash}`;

// Incremental chain verifier. Lines are fed one at a time, so memory stays
// bounded by the pruned entry set however large the file is.
//
// Torn lines: exactly one incomplete line is tolerated per file. It is either
// the final bytes of the file with no newline (a crash mid-write), or an
// unparseable line directly followed by a marker entry (result TORN_RESULT)
// that links over it and names its sha256. Any other bad line breaks the chain.
class ChainReader {
  entries = [];
  otherCount = 0;
  chainOk = true;
  prev = GENESIS;
  lineCount = 0;
  torn = null; // { line, bytes, hash, final }
  pending = null; // an unparseable line waiting to see what follows it
  lineNo = 0;

  #keep(e) {
    this.entries.push(e);
    if (!isWritePhase(e)) this.otherCount += 1;
    if (this.otherCount > MAX_OTHER + 100) {
      let drop = this.otherCount - MAX_OTHER;
      this.entries = this.entries.filter((x) => (drop > 0 && !isWritePhase(x) ? (drop -= 1, false) : true));
      this.otherCount = MAX_OTHER;
    }
  }

  #breakPending() {
    if (!this.pending) return;
    this.chainOk = false;
    this.prev = this.pending.hash;
    this.lineCount += 1;
    this.pending = null;
  }

  // An unparseable line (or one too long to hold). final: no newline after it.
  garbage(hash, bytes, final) {
    this.lineNo += 1;
    if (this.torn === null && this.pending === null) {
      this.pending = { line: this.lineNo, hash, bytes, final };
      return;
    }
    this.#breakPending();
    this.chainOk = false;
    this.prev = hash;
    this.lineCount += 1;
  }

  entry(e) {
    this.lineNo += 1;
    if (this.pending) {
      const p = this.pending;
      if (e.prev === this.prev && e.result === TORN_RESULT && typeof e.detail === 'string' && e.detail.includes(p.hash)) {
        this.torn = { line: p.line, bytes: p.bytes, hash: p.hash, final: false };
        this.pending = null;
      } else {
        this.#breakPending();
      }
    }
    if (e.prev !== this.prev || e.hash !== hashEntry(e)) this.chainOk = false;
    this.#keep(e);
    this.prev = typeof e.hash === 'string' ? e.hash : hashEntry(e);
    this.lineCount += 1;
  }

  // Feed one line's raw bytes (without the newline).
  feed(buf, final = false) {
    let e;
    try {
      e = JSON.parse(buf.toString('utf8'));
    } catch {
      e = undefined;
    }
    if (!e || typeof e !== 'object' || Array.isArray(e)) this.garbage(sha256(buf), buf.length, final);
    else this.entry(e);
  }

  finish(needsNewline) {
    if (this.pending) {
      if (this.pending.final && this.torn === null) {
        const p = this.pending;
        this.torn = { line: p.line, bytes: p.bytes, hash: p.hash, final: true };
        this.pending = null;
      } else {
        this.#breakPending();
      }
    }
    return {
      entries: this.entries,
      chainOk: this.chainOk,
      lastHash: this.prev,
      lineCount: this.lineCount,
      torn: this.torn,
      needsNewline,
    };
  }
}

// Verify a log's text. Returns { entries, chainOk, lastHash, lineCount, torn, needsNewline }.
export function parseAndVerify(text) {
  const r = new ChainReader();
  const lines = text.split('\n');
  const last = lines.pop();
  for (const line of lines) r.feed(Buffer.from(line, 'utf8'));
  if (last) r.feed(Buffer.from(last, 'utf8'), true);
  return r.finish(!!last);
}

// Stream a file through the verifier in fixed-size chunks. Returns the parsed
// result and the number of bytes read.
async function readVerified(fh) {
  const r = new ChainReader();
  const buf = Buffer.allocUnsafe(READ_CHUNK);
  let parts = [];
  let partLen = 0;
  let bigHash = null; // set once the current line is longer than MAX_LINE_BYTES
  let total = 0;
  const addPart = (piece) => {
    if (piece.length === 0) return;
    if (bigHash) {
      bigHash.update(piece);
      partLen += piece.length;
      return;
    }
    parts.push(Buffer.from(piece)); // copy: buf is reused
    partLen += piece.length;
    if (partLen > MAX_LINE_BYTES) {
      bigHash = crypto.createHash('sha256');
      for (const p of parts) bigHash.update(p);
      parts = [];
    }
  };
  const endLine = (final) => {
    if (bigHash) r.garbage(bigHash.digest('hex'), partLen, final);
    else r.feed(parts.length === 1 ? parts[0] : Buffer.concat(parts, partLen), final);
    parts = [];
    partLen = 0;
    bigHash = null;
  };
  for (;;) {
    const { bytesRead } = await fh.read(buf, 0, READ_CHUNK, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    const chunk = buf.subarray(0, bytesRead);
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
      if (partLen === 0 && !bigHash && nl - start <= MAX_LINE_BYTES) {
        r.feed(chunk.subarray(start, nl));
      } else {
        addPart(chunk.subarray(start, nl));
        endLine(false);
      }
      start = nl + 1;
    }
    addPart(chunk.subarray(start));
  }
  const needsNewline = partLen > 0;
  if (needsNewline) endLine(true);
  return { parsed: r.finish(needsNewline), bytes: total };
}

// Thrown (before anything is written) when the file on disk no longer matches
// what the broker wrote, so a write must not proceed.
export class AuditIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuditIntegrityError';
  }
}

const MSG_CHAIN = 'The audit log hash chain is broken, so real writes are refused until the owner checks it.';
const MSG_MISSING = 'The audit log file is missing, so the broker stopped writing to it until it is restarted.';
const MSG_REPLACED = 'The audit log file was replaced while the broker was running, so the broker stopped writing to it until it is restarted.';
const MSG_CHANGED = 'The audit log file was changed outside the broker, so the broker stopped writing to it until it is restarted.';
const MSG_PARTIAL = 'A partial line was written to the audit log, so real writes are refused until the broker is restarted.';
const MSG_PARTIAL_HALT = 'A partial line was written to the audit log and could not be closed off, so the broker stopped writing to it until it is restarted.';

async function writeAll(fh, buf, onProgress = () => {}) {
  let written = 0;
  while (written < buf.length) {
    const { bytesWritten } = await fh.write(buf, written, buf.length - written);
    if (!(bytesWritten > 0)) throw new Error('short write to the audit log');
    written += bytesWritten;
    onProgress(written);
  }
}

export class AuditLog {
  #path;
  #entries;
  #otherCount;
  #lastHash;
  #chainOk;
  #lineCount;
  #dev;
  #ino;
  #size;
  #torn;
  #problem = null;
  #halted = false;
  #queue = Promise.resolve();

  constructor(path, parsed, { dev = null, ino = null, size = null } = {}) {
    this.#path = path;
    this.#entries = parsed.entries;
    this.#otherCount = this.#entries.filter((e) => !isWritePhase(e)).length;
    this.#lastHash = parsed.lastHash;
    this.#chainOk = parsed.chainOk;
    this.#lineCount = parsed.lineCount;
    this.#torn = parsed.torn ?? null;
    this.#dev = dev;
    this.#ino = ino;
    this.#size = size;
    if (!parsed.chainOk) this.#problem = MSG_CHAIN;
    this.#prune(true);
  }

  static async open(path) {
    // The only place the file may be created: once, at startup. Later appends
    // never create it, so a file removed while running is noticed.
    const created = await fsp.open(path, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
    await created.close();
    const fh = await fsp.open(path, fs.constants.O_RDONLY);
    let res;
    let st;
    try {
      res = await readVerified(fh);
      st = await fh.stat();
    } finally {
      await fh.close();
    }
    const { parsed, bytes } = res;
    const log = new AuditLog(path, parsed, { dev: st.dev, ino: st.ino, size: bytes });
    if (st.size !== bytes) log.#halt(MSG_CHANGED);
    else if (parsed.needsNewline) await log.#closeTornTail(parsed);
    if (log.#torn) logLine(`WARNING: ignored one incomplete line in the audit log (line ${log.#torn.line}, ${log.#torn.bytes} bytes).`);
    return log;
  }

  // The file ended without a newline: end that line so later lines start on
  // their own, and if it was a torn line, append the marker that names it.
  async #closeTornTail(parsed) {
    try {
      await this.#enqueue(async () => {
        const fh = await this.#openChecked();
        try {
          await writeAll(fh, NEWLINE);
          this.#size += 1;
          await fh.sync();
        } finally {
          await fh.close().catch(() => {});
        }
      });
      if (parsed.torn && parsed.torn.final) {
        await this.append({ txn: newTxn(), phase: 'request', result: TORN_RESULT, detail: tornDetail(parsed.torn.bytes, parsed.torn.hash) });
      }
    } catch (err) {
      if (!this.#halted) this.#halt(MSG_PARTIAL_HALT);
      logLine(`could not close off the incomplete last audit line (${err && err.code ? err.code : 'error'})`);
    }
  }

  // False if the chain was broken at startup or the file has since been
  // changed, replaced or removed outside the broker.
  get chainOk() {
    return this.#chainOk && this.#problem === null;
  }

  // Why real writes are refused, or null.
  get problem() {
    return this.#problem;
  }

  // True once the broker has stopped appending anything (file changed,
  // replaced, missing, or an unterminated partial line). Lasts until restart.
  get halted() {
    return this.#halted;
  }

  // The one tolerated incomplete line found at startup, or null.
  get tornLine() {
    return this.#torn ? { line: this.#torn.line, bytes: this.#torn.bytes } : null;
  }

  get count() {
    return this.#lineCount;
  }

  get entries() {
    return this.#entries.slice();
  }

  #setProblem(message) {
    if (this.#problem === null) {
      this.#problem = message;
      logLine(`WARNING: ${message}`);
    }
  }

  #halt(message) {
    if (this.#halted) return;
    this.#halted = true;
    this.#problem = message;
    logLine(`WARNING: ${message}`);
  }

  // Compare a stat of the audit file with what this process wrote.
  #checkStat(st) {
    if (this.#halted || this.#ino === null) return;
    if (st.dev !== this.#dev || st.ino !== this.#ino) this.#halt(MSG_REPLACED);
    else if (st.size !== this.#size) this.#halt(MSG_CHANGED);
  }

  // Open for appending, then fstat the descriptor itself and compare it with
  // what this process wrote, so the check and the write are on the same file.
  async #openChecked() {
    if (this.#halted) throw new AuditIntegrityError(this.#problem);
    let fh;
    try {
      // No O_CREAT: a missing file is an error, never silently recreated.
      fh = await fsp.open(this.#path, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.#halt(MSG_MISSING);
        throw new AuditIntegrityError(this.#problem);
      }
      throw err;
    }
    try {
      this.#checkStat(await fh.stat());
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
    if (this.#halted) {
      await fh.close().catch(() => {});
      throw new AuditIntegrityError(this.#problem);
    }
    return fh;
  }

  #enqueue(run) {
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => {});
    return p;
  }

  // Queued file check (by path; nothing is written). Resolves to the problem
  // message, or null if intact.
  integrity() {
    return this.#enqueue(async () => {
      if (!this.#halted && this.#ino !== null) {
        try {
          this.#checkStat(await fsp.stat(this.#path));
        } catch {
          this.#halt(MSG_MISSING);
        }
      }
      return this.#problem;
    });
  }

  #prune(force = false) {
    if (this.#otherCount <= MAX_OTHER + (force ? 0 : 100)) return;
    let drop = this.#otherCount - MAX_OTHER;
    const kept = [];
    for (const e of this.#entries) {
      if (drop > 0 && !isWritePhase(e)) {
        drop -= 1;
        continue;
      }
      kept.push(e);
    }
    this.#entries = kept;
    this.#otherCount = MAX_OTHER;
  }

  #build(fields, now) {
    const entry = {
      ts: isoLocal(now),
      txn: fields.txn,
      phase: fields.phase,
      action: fields.action ?? null,
      caller: fields.caller ?? null,
      mac: fields.mac ?? null,
      reason: fields.reason ?? null,
      result: fields.result ?? null,
      detail: fields.detail ?? null,
      prev: this.#lastHash,
    };
    entry.hash = hashEntry(entry);
    return entry;
  }

  #commit(entry, bytes) {
    this.#lastHash = entry.hash;
    this.#entries.push(entry);
    if (!isWritePhase(entry)) this.#otherCount += 1;
    this.#lineCount += 1;
    if (this.#size !== null) this.#size += bytes;
    this.#prune();
    if (isWritePhase(entry)) logLine(`audit ${entry.phase} txn=${entry.txn} result=${entry.result} hash=${entry.hash}`);
  }

  // After a failed or short write left `written` bytes of a line in the file:
  // end that line and append a marker naming it, so the next start tolerates
  // it. If either fails, stop appending anything until restart.
  async #closePartial(fh, partial, now) {
    try {
      await writeAll(fh, NEWLINE);
    } catch {
      this.#halt(MSG_PARTIAL_HALT);
      return;
    }
    this.#size += partial.length + 1;
    const marker = this.#build({ txn: newTxn(), phase: 'request', result: TORN_RESULT, detail: tornDetail(partial.length, sha256(partial)) }, now);
    const mbuf = Buffer.from(JSON.stringify(marker) + '\n', 'utf8');
    let mwritten = 0;
    try {
      await writeAll(fh, mbuf, (n) => (mwritten = n));
    } catch {
      this.#halt(MSG_PARTIAL_HALT);
      return;
    }
    if (mwritten === mbuf.length) this.#commit(marker, mbuf.length);
    await fh.sync().catch(() => {});
    this.#setProblem(MSG_PARTIAL);
  }

  // Append one line with O_APPEND and fsync. Serialised so the chain stays
  // linear. Every append opens the file, checks the open descriptor against
  // what this process wrote, and only then writes. With requireIntact, any
  // earlier problem (such as a chain broken at startup) also stops it. Throws
  // AuditIntegrityError, with nothing written, when it must not proceed.
  append(fields, now = new Date(), { requireIntact = false } = {}) {
    return this.#enqueue(async () => {
      if (this.#halted) throw new AuditIntegrityError(this.#problem);
      const fh = await this.#openChecked();
      if (requireIntact && this.#problem !== null) {
        await fh.close().catch(() => {});
        throw new AuditIntegrityError(this.#problem);
      }
      const entry = this.#build(fields, now);
      const buf = Buffer.from(JSON.stringify(entry) + '\n', 'utf8');
      let written = 0;
      try {
        await writeAll(fh, buf, (n) => (written = n));
      } catch (err) {
        if (written > 0) await this.#closePartial(fh, buf.subarray(0, written), now);
        await fh.close().catch(() => {});
        throw err;
      }
      // The whole line is in the file, so it is part of the chain from here
      // on even if sync or close fails. Those errors still propagate, so a
      // caller about to send the create request stops.
      this.#commit(entry, buf.length);
      let flushErr = null;
      try {
        await fh.sync();
      } catch (err) {
        flushErr = err;
      }
      try {
        await fh.close();
      } catch (err) {
        flushErr ??= err;
      }
      if (flushErr) throw flushErr;
      return entry;
    });
  }

  // Txns whose intent reached the file but whose create request was never sent.
  #notSent() {
    return new Set(this.#entries.filter((e) => e.phase === 'outcome' && e.result === 'failed' && e.detail === NOT_SENT_DETAIL).map((e) => e.txn));
  }

  #realIntents() {
    const notSent = this.#notSent();
    return this.#entries.filter((e) => e.phase === 'intent' && !notSent.has(e.txn));
  }

  // Times of real write attempts: every intent line counts, whether or not an
  // outcome followed, except attempts recorded as never sent.
  realWriteTimes() {
    return this.#realIntents().map((e) => Date.parse(e.ts)).filter(Number.isFinite);
  }

  lastWriteAt() {
    const intents = this.#realIntents();
    return intents.length ? intents[intents.length - 1].ts : null;
  }

  // One entry per txn, newest last. An intent with no outcome reports result "unknown".
  summarize(limit) {
    const byTxn = new Map();
    for (const e of this.#entries) {
      const key = typeof e.txn === 'string' ? e.txn : `line-${byTxn.size}`;
      if (e.phase === 'outcome' && byTxn.has(key)) {
        const s = byTxn.get(key);
        s.result = e.result ?? null;
        s.detail = e.detail ?? null;
        continue;
      }
      byTxn.set(key, {
        at: e.ts ?? null,
        action: e.action ?? null,
        mac: e.mac ?? null,
        caller: e.caller ?? null,
        reason: e.reason ?? null,
        result: e.phase === 'intent' ? 'unknown' : (e.result ?? null),
        detail: e.phase === 'intent' ? 'Intent recorded but no outcome line; check the UniFi app.' : (e.detail ?? null),
      });
    }
    const all = [...byTxn.values()];
    return all.slice(Math.max(0, all.length - limit));
  }
}

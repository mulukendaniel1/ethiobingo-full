// Append-only audit log with an HMAC hash chain.
// Each record's hash covers its own fields AND the previous record's hash, and is
// keyed with PHYSICAL_AUDIT_SECRET. Editing, deleting or reordering a record breaks
// the chain. Anyone without the secret cannot recompute valid hashes.
// Limit: removing the newest records leaves a valid shorter chain. Detecting that
// needs an anchor (seq + hash) stored somewhere else, for example on the daily report.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { redactDeep } from './redact.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export interface AuditEntryInput {
  actorId: string;
  action: string;
  sessionId?: string | null;
  roundId?: string | null;
  payload?: Record<string, unknown>;
}

export interface AuditRecord {
  seq: number;
  at: string;
  actorId: string;
  action: string;
  sessionId: string | null;
  roundId: string | null;
  payload: { [k: string]: Json };
  prevHash: string;
  hash: string;
}

export interface Anchor {
  seq: number;
  hash: string;
}

export class AuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditError';
  }
}

// A store must throw this when a record with the same seq already exists.
export class AuditConflictError extends Error {
  constructor() {
    super('audit seq already exists');
    this.name = 'AuditConflictError';
  }
}

export interface AuditStore {
  last(): Promise<AuditRecord | null>;
  append(record: AuditRecord): Promise<void>;
  readFrom(seq: number, limit: number): Promise<AuditRecord[]>; // ascending by seq
}

export type VerifyResult =
  | { ok: true; count: number; head: Anchor | null }
  | { ok: false; seq: number | null; reason: string };

const ACTOR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ACTION_RE = /^[a-z][a-z0-9_.]{2,63}$/;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_DEPTH = 6;
const MAX_APPEND_ATTEMPTS = 40;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] as Json)}`).join(',')}}`;
}

function assertJsonSafe(value: unknown, depth: number, path: string): void {
  if (depth > MAX_DEPTH) throw new AuditError(`payload${path}: nested too deeply`);
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    // PostgreSQL text cannot hold U+0000, and a NUL in an audit field is never legitimate.
    if (value.includes('\u0000')) throw new AuditError(`payload${path}: contains a NUL character`);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AuditError(`payload${path}: number must be finite`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new AuditError(`payload${path}: integer is not safe`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertJsonSafe(v, depth + 1, `${path}[${i}]`));
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new AuditError(`payload${path}: only plain objects are allowed`);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.length === 0 || k.length > 64 || k.startsWith('$') || k.includes('.') || k.includes('\u0000') || FORBIDDEN_KEYS.has(k)) {
        throw new AuditError(`payload${path}: forbidden key name`);
      }
      assertJsonSafe(v, depth + 1, `${path}.${k}`);
    }
    return;
  }
  throw new AuditError(`payload${path}: unsupported value type`);
}

export function sanitizePayload(payload: Record<string, unknown>): { [k: string]: Json } {
  assertJsonSafe(payload, 0, '');
  const redacted = redactDeep(payload) as { [k: string]: Json };
  if (Buffer.byteLength(canonicalJson(redacted)) > MAX_PAYLOAD_BYTES) throw new AuditError('payload too large');
  return redacted;
}

type Unhashed = Omit<AuditRecord, 'hash'>;

function computeHash(secret: string, r: Unhashed): string {
  const material = JSON.stringify([r.seq, r.at, r.actorId, r.action, r.sessionId, r.roundId, canonicalJson(r.payload), r.prevHash]);
  return createHmac('sha256', secret).update(material).digest('hex');
}

function hashesEqual(a: string, b: string): boolean {
  if (!HASH_RE.test(a) || !HASH_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function isRecordShape(r: unknown): r is AuditRecord {
  if (typeof r !== 'object' || r === null) return false;
  const o = r as Record<string, unknown>;
  const nullableString = (v: unknown) => v === null || typeof v === 'string';
  return (
    Number.isSafeInteger(o.seq) &&
    typeof o.at === 'string' &&
    typeof o.actorId === 'string' &&
    typeof o.action === 'string' &&
    nullableString(o.sessionId) &&
    nullableString(o.roundId) &&
    typeof o.payload === 'object' && o.payload !== null && !Array.isArray(o.payload) &&
    typeof o.prevHash === 'string' &&
    typeof o.hash === 'string'
  );
}

export class AuditLog {
  readonly #store: AuditStore;
  readonly #secret: string;
  readonly #now: () => Date;
  readonly #genesis: string;
  // Appends from one AuditLog instance run one after another, so a process never
  // conflicts with itself. Conflicts only come from OTHER processes sharing the store.
  #queue: Promise<unknown> = Promise.resolve();

  constructor(store: AuditStore, secret: string, opts: { now?: () => Date } = {}) {
    if (typeof secret !== 'string' || secret.length < 32) throw new AuditError('audit secret must be at least 32 characters');
    this.#store = store;
    this.#secret = secret;
    this.#now = opts.now ?? (() => new Date());
    this.#genesis = createHmac('sha256', secret).update('physical-audit-genesis-v1').digest('hex');
  }

  append(input: AuditEntryInput): Promise<AuditRecord> {
    const run = () => this.#appendNow(input);
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined); // one failed append must not block the next
    return result;
  }

  async #appendNow(input: AuditEntryInput): Promise<AuditRecord> {
    if (!ACTOR_RE.test(input.actorId)) throw new AuditError('invalid actorId');
    if (!ACTION_RE.test(input.action)) throw new AuditError('invalid action');
    const sessionId = input.sessionId ?? null;
    const roundId = input.roundId ?? null;
    if (sessionId !== null && !ID_RE.test(sessionId)) throw new AuditError('invalid sessionId');
    if (roundId !== null && !ID_RE.test(roundId)) throw new AuditError('invalid roundId');
    const payload = sanitizePayload(input.payload ?? {});

    for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
      const last = await this.#store.last();
      const base: Unhashed = {
        seq: last ? last.seq + 1 : 1,
        at: this.#now().toISOString(),
        actorId: input.actorId,
        action: input.action,
        sessionId,
        roundId,
        payload,
        prevHash: last ? last.hash : this.#genesis,
      };
      const record: AuditRecord = { ...base, hash: computeHash(this.#secret, base) };
      try {
        await this.#store.append(record);
        return record;
      } catch (err) {
        if (err instanceof AuditConflictError) {
          // another process took this seq: wait a short random time, re-read and retry
          await new Promise<void>((resolve) => setTimeout(resolve, Math.floor(Math.random() * 4 * (attempt + 1))));
          continue;
        }
        throw err;
      }
    }
    throw new AuditError('audit append failed after repeated conflicts');
  }

  async anchor(): Promise<Anchor | null> {
    const last = await this.#store.last();
    return last ? { seq: last.seq, hash: last.hash } : null;
  }

  async verify(opts: { anchor?: Anchor; batch?: number } = {}): Promise<VerifyResult> {
    const batch = opts.batch ?? 500;
    let expectedSeq = 1;
    let prev = this.#genesis;
    let count = 0;
    let head: Anchor | null = null;
    let anchorSeen = false;

    for (;;) {
      const rows = await this.#store.readFrom(expectedSeq, batch);
      if (rows.length === 0) break;
      for (const r of rows) {
        if (!isRecordShape(r)) return { ok: false, seq: expectedSeq, reason: 'malformed record' };
        if (r.seq !== expectedSeq) return { ok: false, seq: expectedSeq, reason: 'record missing or out of order' };
        if (r.prevHash !== prev) return { ok: false, seq: r.seq, reason: 'prevHash does not match the previous record' };
        const { hash, ...rest } = r;
        if (!hashesEqual(computeHash(this.#secret, rest), hash)) {
          return { ok: false, seq: r.seq, reason: 'hash mismatch: record was modified or forged' };
        }
        if (opts.anchor && r.seq === opts.anchor.seq) {
          if (!hashesEqual(r.hash, opts.anchor.hash)) return { ok: false, seq: r.seq, reason: 'anchor hash mismatch' };
          anchorSeen = true;
        }
        prev = r.hash;
        head = { seq: r.seq, hash: r.hash };
        count++;
        expectedSeq++;
      }
    }

    if (opts.anchor && !anchorSeen) {
      return { ok: false, seq: opts.anchor.seq, reason: 'log truncated: the anchored record is missing' };
    }
    return { ok: true, count, head };
  }
}

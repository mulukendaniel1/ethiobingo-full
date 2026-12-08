import { AuditConflictError, type AuditRecord, type AuditStore } from '../../src/lib/audit.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export class MemoryAuditStore implements AuditStore {
  records: AuditRecord[] = [];

  async last() {
    await tick();
    const r = this.records[this.records.length - 1];
    return r ? structuredClone(r) : null;
  }

  async append(record: AuditRecord) {
    await tick();
    if (this.records.some((r) => r.seq === record.seq)) throw new AuditConflictError();
    this.records.push(structuredClone(record));
  }

  async readFrom(seq: number, limit: number) {
    await tick();
    return this.records.filter((r) => r.seq >= seq).slice(0, limit).map((r) => structuredClone(r));
  }
}

// A store that always reports a conflict, to prove the retry loop is bounded.
export class AlwaysConflictStore extends MemoryAuditStore {
  override async append(): Promise<void> {
    throw new AuditConflictError();
  }
}

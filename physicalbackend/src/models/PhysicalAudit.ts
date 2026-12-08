// UNVERIFIED in Phase 2: needs mongoose installed and a MongoDB server to test.
// Application-level append-only guard. For real protection also give the service a
// MongoDB user with insert + find only on physical_audit (see docs/physical-bingo/BACKUP.md).
import mongoose, { Schema, type Model } from 'mongoose';
import { COLLECTIONS } from '../db/collections.ts';
import { AuditConflictError, type AuditRecord, type AuditStore } from '../lib/audit.ts';

const AuditSchema = new Schema(
  {
    seq: { type: Number, required: true, unique: true },
    at: { type: String, required: true },
    actorId: { type: String, required: true },
    action: { type: String, required: true },
    sessionId: { type: String, default: null },
    roundId: { type: String, default: null },
    payload: { type: Schema.Types.Mixed, required: true },
    prevHash: { type: String, required: true },
    hash: { type: String, required: true },
  },
  // minimize:false keeps an empty payload ({}), otherwise the stored record would no longer match its hash
  { collection: COLLECTIONS.audit, versionKey: false, strict: true, minimize: false, timestamps: false },
);

const BLOCKED_OPS = [
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
] as const;
for (const op of BLOCKED_OPS) {
  AuditSchema.pre(op, () => {
    throw new Error('physical_audit is append-only');
  });
}
AuditSchema.pre('save', function () {
  if (!this.isNew) throw new Error('physical_audit is append-only');
});

// Explicit type: the `??` union of Model<any> and the inferred model breaks overload resolution on find()
export const PhysicalAuditModel: Model<AuditRecord> =
  (mongoose.models['PhysicalAudit'] as Model<AuditRecord> | undefined) ??
  mongoose.model<AuditRecord>('PhysicalAudit', AuditSchema);

function toRecord(doc: Record<string, unknown>): AuditRecord {
  return {
    seq: doc['seq'] as number,
    at: doc['at'] as string,
    actorId: doc['actorId'] as string,
    action: doc['action'] as string,
    sessionId: (doc['sessionId'] ?? null) as string | null,
    roundId: (doc['roundId'] ?? null) as string | null,
    payload: doc['payload'] as AuditRecord['payload'],
    prevHash: doc['prevHash'] as string,
    hash: doc['hash'] as string,
  };
}

export class MongoAuditStore implements AuditStore {
  async last(): Promise<AuditRecord | null> {
    const doc = await PhysicalAuditModel.findOne().sort({ seq: -1 }).lean();
    return doc ? toRecord(doc as unknown as Record<string, unknown>) : null;
  }

  async append(record: AuditRecord): Promise<void> {
    try {
      await PhysicalAuditModel.create(record);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new AuditConflictError();
      throw err;
    }
  }

  async readFrom(seq: number, limit: number): Promise<AuditRecord[]> {
    const docs = await PhysicalAuditModel.find({ seq: { $gte: seq } }).sort({ seq: 1 }).limit(limit).lean();
    return docs.map((d) => toRecord(d as unknown as Record<string, unknown>));
  }
}

// UNVERIFIED in Phase 2: needs mongoose installed and a MongoDB server to test.
import mongoose from 'mongoose';
import type { PhysicalConfig } from '../config.ts';

// Connects to the dedicated physical database and refuses to continue if the
// driver ends up on any other database name.
export async function connectPhysicalMongo(cfg: PhysicalConfig): Promise<typeof mongoose.connection> {
  mongoose.set('sanitizeFilter', true);
  mongoose.set('autoIndex', cfg.nodeEnv !== 'production'); // production: create indexes with scripts/createIndexes
  await mongoose.connect(cfg.mongodbUri, {
    dbName: cfg.dbName,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
  });
  const actual = mongoose.connection.name;
  if (actual !== cfg.dbName || !actual.startsWith('physical')) {
    await mongoose.disconnect();
    throw new Error('Connected to an unexpected database name. Refusing to continue.');
  }
  return mongoose.connection;
}

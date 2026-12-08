import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pgConfigured, pgRequired } from './helpers/pgTestDb.ts';

// Set PHYSICAL_REQUIRE_PG_TESTS=1 (npm script test:pg does this on your machine) to turn a missing
// test database into a FAILURE instead of a quiet skip.
test('a PostgreSQL test database is configured when PostgreSQL tests are required', { skip: pgRequired ? false : 'PHYSICAL_REQUIRE_PG_TESTS is not 1' }, () => {
  assert.ok(pgConfigured, 'PHYSICAL_TEST_DATABASE_URL must be set (port 5434, database name ending _test)');
});

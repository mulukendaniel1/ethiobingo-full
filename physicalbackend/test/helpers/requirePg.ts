// Preloaded by `bun run test:pg`. Turns "no PostgreSQL test database" into a failure instead of a skip.
process.env['PHYSICAL_REQUIRE_PG_TESTS'] = '1';

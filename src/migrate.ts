// Runs the one migration, once, on an empty database: `npm run migrate`.
// MIGRATION_DATABASE_URL logs in as the role that will own the tables;
// SERVICE_LOGIN is the service's own login, which gets the grants.
import postgres from 'postgres';
import { migrationSql } from './migration.ts';

const url = process.env.MIGRATION_DATABASE_URL;
const serviceLogin = process.env.SERVICE_LOGIN;
const missing = [!url && 'MIGRATION_DATABASE_URL', !serviceLogin && 'SERVICE_LOGIN'].filter(Boolean);
if (missing.length) {
  console.error(`Set ${missing.join(' and ')}.`);
  process.exit(1);
}

const sql = postgres(url!, { max: 1, onnotice: () => {} });
try {
  const text = migrationSql(serviceLogin!);
  await sql.begin((tx) => tx.unsafe(text));
  console.log(`Created the item and idempotency_key tables, granted to ${serviceLogin}.`);
} catch (error) {
  console.error(`The migration failed and nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}

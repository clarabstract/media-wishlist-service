// The service's one migration: the item table and the command runner's
// idempotency key table, granted to the service's own login.
import { readFileSync } from 'node:fs';
import { IDEMPOTENCY_KEY_TABLE_SQL } from 'service-surfaces-host';

const ITEM_TABLE_SQL = readFileSync(new URL('../db/item.sql', import.meta.url), 'utf8');

/** A login name that can go into the SQL as it is: lower case letters, digits and underscores. */
const PLAIN_LOGIN = /^[a-z_][a-z0-9_]{0,62}$/;

/** The migration's SQL, with `serviceLogin` as the login granted the tables. */
export function migrationSql(serviceLogin: string): string {
  if (!PLAIN_LOGIN.test(serviceLogin)) {
    throw new TypeError('The service login must be lower case letters, digits and underscores, starting with a letter or underscore.');
  }
  return (ITEM_TABLE_SQL + IDEMPOTENCY_KEY_TABLE_SQL).replaceAll(':service_login', serviceLogin);
}

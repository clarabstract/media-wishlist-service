// Startup checks on the database the service connects to, beyond the
// runtime's own (which refuses a login that owns tables or bypasses
// row-level security).
import postgres from 'postgres';

/**
 * `addItem` relies on READ COMMITTED: an add that loses a race waits for the
 * winner, then re-reads and reports TitleTaken. Under a stricter level it
 * would fail with a serialization error instead. Titles are compared
 * character for character as UTF-8, which needs a UTF8 database.
 */
export async function checkDatabase(databaseUrl: string): Promise<void> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    const [isolation] = await sql<{ transaction_isolation: string }[]>`show transaction_isolation`;
    if (isolation?.transaction_isolation !== 'read committed') {
      throw new Error(
        `the service's login runs transactions at isolation level "${isolation?.transaction_isolation}", but the service needs "read committed". Remove default_transaction_isolation from the login's and the database's settings.`,
      );
    }
    const [encoding] = await sql<{ server_encoding: string }[]>`show server_encoding`;
    if (encoding?.server_encoding !== 'UTF8') {
      throw new Error(`the database's encoding is "${encoding?.server_encoding}", but the service needs "UTF8". Create the database with ENCODING 'UTF8' TEMPLATE template0.`);
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
}

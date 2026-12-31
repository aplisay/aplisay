/**
 * Serialise boot DDL across processes even when statements use IF NOT EXISTS. See PR #298.
 * Keep the session advisory lock on a dedicated connection; pooled queries may use a different session.
 *
 * Wait by asking again, never inside pg_advisory_lock(): a statement that waits keeps its snapshot open, and
 * CREATE INDEX CONCURRENTLY in the process that holds the lock waits for every older snapshot to close. The two
 * would wait for each other for ever, and Postgres does not see it as a deadlock.
 */
import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';

// Any fixed 64-bit value: it only has to be the same in every process.
export const BOOT_LOCK_KEY = '4207189273618255201';

const RETRY_MS = 250;

/**
 * Take the boot lock, waiting for another process to finish if it holds it.
 * @param {object} connection pg client config (connectionString, ssl)
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
export async function acquireBootLock(connection, { log } = {}) {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    const tryLock = async () => {
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS held', [BOOT_LOCK_KEY]);
      return Boolean(rows[0]?.held);
    };
    if (!await tryLock()) {
      log?.info?.('another process is running the boot-time schema work; waiting for it to finish');
      do await sleep(RETRY_MS); while (!await tryLock());
    }
  }
  catch (err) {
    await client.end().catch(() => {});
    throw err;
  }
  return {
    async release() {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [BOOT_LOCK_KEY]);
      }
      finally {
        await client.end().catch(() => {});
      }
    },
  };
}

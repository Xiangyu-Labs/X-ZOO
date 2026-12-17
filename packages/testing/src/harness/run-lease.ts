import Redis from 'ioredis';
import pg from 'pg';

/**
 * Warm services are reusable sequentially, not concurrently. A new run must
 * own both *before* touching a template or flushing a worker DB. PostgreSQL
 * templates span an entire cluster; Redis Pub/Sub spans all logical DBs.
 * Use session-scoped ownership so a killed runner leaves no stale lock.
 */
const OWNER = 'shop-test-harness';

export async function claimPostgres(url: string): Promise<() => Promise<void>> {
  // Advisory locks are database scoped. Two different admin URLs on the
  // same cluster must still contend on the same maintenance database.
  const maintenance = new URL(url);
  maintenance.pathname = '/postgres';
  maintenance.searchParams.delete('database');
  const client = new pg.Client({ connectionString: maintenance.href });
  await client.connect();
  try {
    const { rows } = await client.query<{ acquired: boolean }>(
      'select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired',
      [OWNER],
    );
    if (!rows[0]?.acquired)
      throw new Error(
        'PostgreSQL is in use by another test run. Use separate services or run the suites sequentially.',
      );
    return () => client.end();
  } catch (error) {
    await client.end();
    throw error;
  }
}

export async function claimRedis(url: string): Promise<() => void> {
  // A lock key in a worker DB would disappear on FLUSHDB. Name a dedicated
  // connection and check the owners atomically instead: the first transaction
  // sees only itself, all later ones see at least two. No expiry mid-suite.
  const client = new Redis(url, { maxRetriesPerRequest: 1, retryStrategy: () => null });
  try {
    const result = await client.multi().client('SETNAME', OWNER).client('LIST').exec();
    const list = result?.[1]?.[1];
    if (result?.some(([error]) => error) || typeof list !== 'string') {
      throw new Error(
        'Cannot verify exclusive Redis use. The test harness requires CLIENT SETNAME and CLIENT LIST.',
      );
    }
    const owners = list.split('\n').filter((line) => line.split(' ').includes('name=' + OWNER));
    if (owners.length !== 1)
      throw new Error(
        'Redis is in use by another test run. Use separate services or run the suites sequentially.',
      );
    return () => client.disconnect();
  } catch (error) {
    client.disconnect();
    throw error;
  }
}

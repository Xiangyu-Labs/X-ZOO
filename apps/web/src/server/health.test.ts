import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { boundedProbe } from './probe-budget';
import { describe, expect, it, vi } from 'vitest';
import { EXPECTED_MIGRATIONS, expectedMigrations } from './health';

/**
 * The readiness check's migration count comes from the drizzle journal, which
 * the web bundle inlines at build time. These tests pin that it is the journal
 * on disk — not a number somebody has to remember to bump.
 */
describe('readiness / EXPECTED_MIGRATIONS', () => {
  const journalPath = fileURLToPath(
    new URL('../../../../packages/db/migrations/meta/_journal.json', import.meta.url),
  );
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };

  it('OPS-021 — is the number of entries in the journal packages/db ships', () => {
    expect(EXPECTED_MIGRATIONS).toBe(journal.entries.length);
    // A journal whose last entry is not at index length-1 means an entry was
    // removed by hand, which would make a count comparison meaningless.
    expect(journal.entries.at(-1)?.idx).toBe(journal.entries.length - 1);
  });

  it('OPS-021 — follows the journal: one more migration is one more expected', () => {
    const next = { entries: [...journal.entries, { idx: journal.entries.length, tag: 'next' }] };
    expect(expectedMigrations(next)).toBe(EXPECTED_MIGRATIONS + 1);
  });

  it('OPS-021 — health.ts carries no hand-typed count', () => {
    const source = readFileSync(fileURLToPath(new URL('./health.ts', import.meta.url)), 'utf8');
    expect(source).not.toMatch(/EXPECTED_MIGRATIONS\s*=\s*\d/);
  });
});

it('shares one budget with the backlog and frees each slot only after its command finishes', async () => {
  vi.useFakeTimers();
  try {
    const db = {};
    const deadline = Date.now() + 2000;
    let complete!: () => void;
    const slow = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const blocked = boundedProbe(db, 'database', deadline, slow);
    const expired = expect(blocked).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(2001);
    await expired;
    await expect(boundedProbe(db, 'database', Date.now() + 2000, slow)).rejects.toThrow(
      'unavailable',
    );
    await expect(boundedProbe(db, 'backlog', deadline, slow)).rejects.toThrow('unavailable');
    expect(slow).toHaveBeenCalledOnce();
    complete();
    await vi.advanceTimersByTimeAsync(0);
    await expect(boundedProbe(db, 'database', Date.now() + 2000, async () => 1)).resolves.toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

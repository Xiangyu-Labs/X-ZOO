/** Process failure is not an assertion against reviewed behaviour. Require
 * a baseline exit of zero and one real failing assertion for a kill. */
export function runProblem(
  outcome: { timedOut: boolean; exitCode: number | null; report: unknown },
  baseline: boolean,
) {
  if (outcome.timedOut) return 'process timeout';
  if (!outcome.report) return 'missing report';
  if (outcome.exitCode !== 0 && (baseline || outcome.exitCode !== 1))
    return 'abnormal process exit';
  return null;
}

export function mutantVerdict(
  exitCode: number | null,
  matches: readonly { status: string; failureMessages?: string[] }[],
  complete: boolean,
) {
  if (!complete || !matches.length) return 'error';
  const failed = matches.filter((r) => r.status === 'failed');
  if (!failed.length) return exitCode === 0 ? 'SURVIVED' : 'error';
  if (
    exitCode !== 1 ||
    failed.some(
      (r) =>
        !r.failureMessages?.length ||
        r.failureMessages.some(
          (message) =>
            !/(?:\bAssertionError\b|\bexpect\(.+\)\.|^expected\s)/im.test(message) ||
            /timed?\s*out|timeout|ECONNREFUSED|ENOSPC|out of memory|worker exited/i.test(message),
        ),
    )
  )
    return 'error';
  return 'killed';
}

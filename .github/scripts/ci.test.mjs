// Offline smoke tests for the actual workflow commands. No GitHub or Docker calls.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
const prep = resolve('.github/scripts/prepare-images.sh');

function step(name, occurrence = 1) {
  const block = workflow.split('      - name: ' + name + '\n')[occurrence]?.split(/\n      - /)[0];
  const shell = /^ {8}run: \|\n((?: {10}[^\n]*\n|\n)+)/m.exec((block ?? '') + '\n')?.[1];
  assert.ok(shell, 'missing shell step: ' + name);
  return shell;
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'x-zoo-ci-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (name) => join(cwd, name);
  const env = {
    HOME: cwd,
    PATH: cwd + ':/usr/bin:/bin',
    GITHUB_OUTPUT: path('plan'),
    GITHUB_STEP_SUMMARY: path('summary'),
  };
  function stub(name, script) {
    writeFileSync(path(name), '#!/bin/bash\nset -eu\n' + script, { mode: 0o700 });
  }
  function run(shell, inputs, ok = true) {
    const r = spawnSync('bash', ['-c', shell], {
      cwd,
      env: { ...env, ...inputs },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(r.error);
    assert.equal(r.signal, null);
    assert.equal(r.status === 0, ok, r.stderr + r.stdout);
    return r.stdout;
  }
  return { cwd, path, run, stub, env };
}

test('a missing diff and moving code into prose both still run the quick checks', (t) => {
  const { cwd, env, run, path } = fixture(t);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    }).trim();
  const commit = () => {
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  writeFileSync(path('app.ts'), 'test\n');
  const BASE = commit();
  writeFileSync(path('README.md'), 'note\n');
  const docs = commit();
  git('mv', 'app.ts', 'archive.md');
  const moved = commit();
  mkdirSync(path('docs'));
  writeFileSync(path('docs/invariants.md'), 'catalogue\n');
  const catalogue = commit();
  function plan(base, head) {
    return run(step('What runs'), { GITHUB_EVENT_NAME: 'pull_request', BASE: base, HEAD: head });
  }
  assert.match(plan(BASE, docs), /code=false\nfull=false/);
  assert.match(plan(BASE, moved), /code=true\nfull=false/);
  assert.match(plan(moved, catalogue), /code=true\nfull=false/);
  assert.match(plan('missing', docs), /code=true\nfull=false/);
});

test('only a passing merge-group run for this workflow and this SHA avoids a full push run', (t) => {
  const { stub, run } = fixture(t);
  stub('gh', 'echo "$RESPONSE"; exit "$EXIT_CODE"');
  const job = {
    path: '.github/workflows/ci.yml',
    event: 'merge_group',
    head_sha: 'abc',
    conclusion: 'success',
  };
  const plan = (runs, code = 0) =>
    run(step('What runs'), {
      GITHUB_EVENT_NAME: 'push',
      GITHUB_SHA: 'abc',
      GITHUB_REPOSITORY: 'o/r',
      RESPONSE: JSON.stringify({ workflow_runs: runs }),
      EXIT_CODE: String(code),
    });
  assert.match(plan([job]), /code=false\nfull=false/);
  for (const change of [
    { event: 'pull_request' },
    { path: 'other' },
    { head_sha: 'xyz' },
    { conclusion: 'failure' },
  ]) {
    assert.match(plan([{ ...job, ...change }]), /code=true\nfull=true/);
  }
  assert.match(plan([]), /code=true\nfull=true/);
  assert.match(plan([job], 1), /code=true\nfull=true/);
});

test('the required gate fails closed on a missing plan, unexpected skip, cancellation or failure', (t) => {
  const { run } = fixture(t);
  const check = (event, code, full, jobs, ok = true) =>
    run(
      step('Every gate job passed'),
      {
        GITHUB_EVENT_NAME: event,
        NEEDS: JSON.stringify({ changes: { result: 'success', outputs: { code, full } }, ...jobs }),
      },
      ok,
    );
  const pass = { result: 'success' };
  const skip = { result: 'skipped' };
  const quick = {
    static: pass,
    typecheck: pass,
    lint: pass,
    unit: pass,
    shell: pass,
    integration: skip,
  };
  const skipped = Object.fromEntries(Object.keys(quick).map((name) => [name, skip]));
  check('pull_request', 'false', 'false', skipped);
  check('pull_request', 'true', 'false', quick);
  check('push', 'false', 'false', skipped);
  for (const event of ['merge_group', 'push', 'schedule', 'workflow_dispatch']) {
    check(event, 'true', 'true', { ...quick, integration: pass });
    check(event, 'true', 'true', quick, false);
  }
  check('merge_group', 'false', 'false', skipped, false);
  check('pull_request', undefined, 'false', skipped, false);
  check('pull_request', 'true', 'false', { ...quick, changes: { result: 'failure' } }, false);
  for (const result of ['skipped', 'cancelled', 'failure']) {
    check('pull_request', 'true', 'false', { ...quick, unit: { result } }, false);
  }
});

test('50 seeds run exactly once, including the rounds after a failure on another shard', (t) => {
  const { path, run, stub } = fixture(t);
  stub(
    'corepack',
    `
    echo "$*" >> calls
    case " $* " in *" --sequence.seed=1 "*|*" --sequence.seed=36 "*|*" --sequence.seed=40 "*) exit 1 ;; esac
  `,
  );
  const shards = /\n  concurrency-soak:[\s\S]*?\n        shard: \[([^\]]+)\]/
    .exec(workflow)[1]
    .split(',')
    .map(Number);
  for (const shard of shards) {
    const failed = [1, 36, 40].filter((seed) => (seed - 1) % shards.length === shard - 1);
    run(
      step('Shuffled rounds'),
      { SHARD: String(shard), SHARDS: String(shards.length) },
      !failed.length,
    );
    if (failed.length)
      assert.equal(
        readFileSync(path('soak/failures-' + shard + '.txt'), 'utf8'),
        failed.map((seed) => 'round ' + seed + ' FAILED\n').join(''),
      );
  }
  const expected = Array.from(
    { length: 50 },
    (_, i) =>
      'pnpm --filter @shop/core exec vitest run --project int --sequence.seed=' +
      (i + 1) +
      ' --sequence.shuffle concurrency.int.test.ts order.sequence.int.test.ts',
  );
  assert.deepEqual(readFileSync(path('calls'), 'utf8').trim().split('\n').sort(), expected.sort());
  assert.equal(readdirSync(path('soak')).filter((name) => name.endsWith('.log')).length, 50);
  run(step('Shuffled rounds'), { SHARD: '1', SHARDS: '0' }, false);
});

test('browser installs back off between attempts but never after the last failure', (t) => {
  const { path, run, stub } = fixture(t);
  stub('corepack', 'echo install >> attempts; exit 1');
  stub('sleep', 'echo "$1" >> attempts');
  for (const i of [1, 2]) {
    writeFileSync(path('attempts'), '');
    run(step('Install the browser', i), {}, false);
    assert.equal(readFileSync(path('attempts'), 'utf8'), 'install\n15\ninstall\n30\ninstall\n');
  }
});

test('test images: retry only transient failures, cap attempts, and wait for both pulls', (t) => {
  const { path, run, stub } = fixture(t);
  stub('sleep', 'exit 0');
  stub(
    'docker',
    `
    echo "$*" >> pulls
    if [ "$2" = redis:7-alpine ]; then touch redis-started; exit 0; fi
    # The postgres pull cannot complete unless the other pull can start.
    for _ in {1..100}; do [ -e redis-started ] && break; /bin/sleep 0.01; done
    [ -e redis-started ] || exit 1
    if [ "$MODE" = denied ]; then echo 'denied'; exit 1; fi
    if [ "$MODE" = recover ] && [ -e stale ]; then exit 0; fi
    touch stale
    echo 'TLS handshake timeout'
    exit 1
  `,
  );
  for (const [MODE, count] of [
    ['recover', 2],
    ['denied', 1],
    ['timeout', 3],
  ]) {
    writeFileSync(path('pulls'), '');
    run('bash "$PREP" test', { PREP: prep, MODE }, MODE === 'recover');
    const pulls = readFileSync(path('pulls'), 'utf8').trim().split('\n');
    assert.equal(pulls.filter((p) => p === 'pull postgres:17-alpine').length, count);
    assert.equal(pulls.filter((p) => p === 'pull redis:7-alpine').length, 1);
  }
});

test('rehearsal pins both services and rejects a failed load even if pulls succeed', (t) => {
  const { path, run, stub } = fixture(t);
  mkdirSync(path('deploy'));
  copyFileSync('deploy/deployment.env.example', path('deploy/deployment.env.example'));
  stub('docker', 'echo "$*" >> pulls; if [ "$1" = load ]; then cat >/dev/null; exit "$LOAD"; fi');
  stub('zstd', 'exit "$UNPACK"');
  const load = (LOAD, UNPACK, ok) =>
    run('bash "$PREP" rehearsal', { PREP: prep, LOAD, UNPACK }, ok);
  load('0', '0', true);
  const pulls = readFileSync(path('pulls'), 'utf8');
  assert.match(pulls, /^load$/m);
  assert.match(pulls, /^pull registry:2$/m);
  assert.match(pulls, /^pull postgres:.*@sha256:/m);
  assert.match(pulls, /^pull redis:.*@sha256:/m);
  load('1', '0', false);
  load('0', '1', false);
  writeFileSync(path('deploy/deployment.env.example'), '');
  load('0', '0', false);
});

import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, it } from 'node:test'
import {
  commitTaskChanges,
  formatPushLog,
  isPushFailure,
  pushHead,
} from './commit-task.js'

const execFileAsync = promisify(execFile)
const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 })
}

async function initRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'plan-run@test'])
  await git(dir, ['config', 'user.name', 'Plan Run'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
}

async function initBare(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '--bare', '-b', 'main'])
}

async function commitFile(
  cwd: string,
  filename: string,
  contents: string,
  message: string,
): Promise<string> {
  writeFileSync(join(cwd, filename), contents, 'utf8')
  await git(cwd, ['add', filename])
  await git(cwd, ['commit', '-m', message])
  const { stdout } = await git(cwd, ['rev-parse', 'HEAD'])
  return stdout.trim()
}

describe('formatPushLog / isPushFailure', () => {
  it('describes success, skip, and failure', () => {
    equal(
      formatPushLog('t1', { pushed: true, remoteRef: 'origin/main' }),
      't1: pushed → origin/main',
    )
    equal(
      formatPushLog('t1', {
        pushed: false,
        skippedReason: 'no remotes configured',
      }),
      't1: push skipped (no remotes configured)',
    )
    equal(
      formatPushLog('t1', { pushed: false, error: 'rejected' }),
      't1: push failed — rejected',
    )
  })

  it('treats only error results as failures', () => {
    equal(isPushFailure({ pushed: true, remoteRef: 'origin/main' }), false)
    equal(
      isPushFailure({ pushed: false, skippedReason: 'no remotes configured' }),
      false,
    )
    equal(isPushFailure({ pushed: false, error: 'boom' }), true)
  })
})

describe('pushHead', () => {
  it('skips when no remotes are configured', async () => {
    const work = tempDir('plan-push-none-')
    await initRepo(work)
    await commitFile(work, 'a.txt', 'a\n', 'first')

    const result = await pushHead(work)

    deepEqual(result, {
      pushed: false,
      skippedReason: 'no remotes configured',
    })
  })

  it('pushes and sets upstream when origin has no tracking branch', async () => {
    const root = tempDir('plan-push-u-')
    const origin = join(root, 'origin.git')
    const work = join(root, 'work')
    await initBare(origin)
    await initRepo(work)
    await git(work, ['remote', 'add', 'origin', origin])
    const sha = await commitFile(work, 'a.txt', 'a\n', 'first')

    const result = await pushHead(work)

    equal(result.pushed, true)
    equal(result.remoteRef, 'origin/main')
    const { stdout: originSha } = await git(origin, ['rev-parse', 'HEAD'])
    equal(originSha.trim(), sha)
    const { stdout: upstream } = await git(work, [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      '@{u}',
    ])
    equal(upstream.trim(), 'origin/main')
  })

  it('pushes every subsequent commit to the existing upstream', async () => {
    const root = tempDir('plan-push-each-')
    const origin = join(root, 'origin.git')
    const work = join(root, 'work')
    await initBare(origin)
    await initRepo(work)
    await git(work, ['remote', 'add', 'origin', origin])
    const first = await commitFile(work, 'a.txt', 'a\n', 'first')
    ok((await pushHead(work)).pushed)

    const second = await commitFile(work, 'b.txt', 'b\n', 'second')
    const result = await pushHead(work)

    equal(result.pushed, true)
    equal(result.remoteRef, 'origin/main')
    const { stdout: originSha } = await git(origin, ['rev-parse', 'HEAD'])
    equal(originSha.trim(), second)
    const { stdout: log } = await git(origin, ['log', '--format=%H'])
    const shas = log.trim().split('\n')
    equal(shas[0], second)
    equal(shas[1], first)
  })

  it('returns an error on a rejected non-fast-forward push', async () => {
    const root = tempDir('plan-push-rej-')
    const origin = join(root, 'origin.git')
    const work = join(root, 'work')
    const other = join(root, 'other')
    await initBare(origin)
    await initRepo(work)
    await git(work, ['remote', 'add', 'origin', origin])
    await commitFile(work, 'a.txt', 'a\n', 'first')
    ok((await pushHead(work)).pushed)

    await git(root, ['clone', origin, other])
    await git(other, ['config', 'user.email', 'plan-run@test'])
    await git(other, ['config', 'user.name', 'Plan Run'])
    await git(other, ['config', 'commit.gpgsign', 'false'])
    await commitFile(other, 'other.txt', 'x\n', 'other')
    await git(other, ['push'])

    await commitFile(work, 'b.txt', 'b\n', 'divergent')
    const result = await pushHead(work)

    equal(result.pushed, false)
    match(result.error ?? '', /rejected|non-fast-forward|fetch first/i)
  })
})

describe('commitTaskChanges', () => {
  it('does not push on its own', async () => {
    const root = tempDir('plan-commit-nopush-')
    const origin = join(root, 'origin.git')
    const work = join(root, 'work')
    await initBare(origin)
    await initRepo(work)
    await git(work, ['remote', 'add', 'origin', origin])
    await commitFile(work, 'seed.txt', 's\n', 'seed')
    await git(work, ['push', '-u', 'origin', 'HEAD'])

    writeFileSync(join(work, 'task.txt'), 't\n', 'utf8')
    const commit = await commitTaskChanges({
      cwd: work,
      planName: 'sample',
      todo: { id: 't1', content: 'do the thing', status: 'completed' },
    })

    equal(commit.committed, true)
    const { stdout: originSha } = await git(origin, ['rev-parse', 'HEAD'])
    const { stdout: workSha } = await git(work, ['rev-parse', 'HEAD'])
    ok(originSha.trim() !== workSha.trim())
  })
})

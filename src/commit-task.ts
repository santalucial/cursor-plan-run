import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { PlanTodo } from './types.js'

const execFileAsync = promisify(execFile)

const GIT_ENV = {
  ...process.env,
  // Unattended: never hang on a credential prompt.
  GIT_TERMINAL_PROMPT: '0',
}

type GitOptions = {
  timeout?: number
}

async function git(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    env: GIT_ENV,
    maxBuffer: 10 * 1024 * 1024,
    timeout: options.timeout,
  })
}

function execErrorText(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err)
  const { stderr, stdout, message } = err as {
    stderr?: string
    stdout?: string
    message?: string
  }
  return [stderr, stdout, message].filter(Boolean).join('\n').trim() || String(err)
}

export type CommitResult = {
  committed: boolean
  hash?: string
  message?: string
  skippedReason?: string
}

/**
 * Stage all tracked/untracked changes (respecting .gitignore) and create one
 * commit for the completed plan todo. No-op when the tree is clean.
 */
export async function commitTaskChanges(options: {
  cwd: string
  planName: string
  todo: PlanTodo
}): Promise<CommitResult> {
  const { cwd, planName, todo } = options

  const { stdout: status } = await git(cwd, [
    'status',
    '--porcelain',
    '--untracked-files=normal',
  ])
  if (!status.trim()) {
    return { committed: false, skippedReason: 'clean working tree' }
  }

  await git(cwd, ['add', '-A'])

  const { stdout: staged } = await git(cwd, ['diff', '--cached', '--name-only'])
  if (!staged.trim()) {
    return {
      committed: false,
      skippedReason: 'nothing staged after git add (ignored paths only?)',
    }
  }

  const subject = todo.content.replace(/\s+/g, ' ').trim().slice(0, 72)
  const message = [
    `plan(${planName}): ${subject}`,
    '',
    `Todo id: ${todo.id}`,
    'Created by plan-run after task completion.',
  ].join('\n')

  await git(cwd, ['commit', '-m', message])
  const { stdout: hashOut } = await git(cwd, ['rev-parse', '--short', 'HEAD'])
  const hash = hashOut.trim()

  return { committed: true, hash, message }
}

export type PushResult = {
  pushed: boolean
  remoteRef?: string
  skippedReason?: string
  error?: string
}

const PUSH_TIMEOUT_MS = 120_000

/**
 * Push current HEAD so each plan-run commit hits the remote (and CI) on its
 * own. Uses the existing upstream when set; otherwise `git push -u <remote> HEAD`
 * against `origin` or the first configured remote.
 */
export async function pushHead(cwd: string): Promise<PushResult> {
  let remotesOut: string
  try {
    const { stdout } = await git(cwd, ['remote'])
    remotesOut = stdout.trim()
  } catch (err) {
    return { pushed: false, error: execErrorText(err) }
  }

  const remotes = remotesOut.split('\n').map((r) => r.trim()).filter(Boolean)
  if (remotes.length === 0) {
    return { pushed: false, skippedReason: 'no remotes configured' }
  }

  let upstream: string | undefined
  try {
    const { stdout } = await git(cwd, [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      '@{u}',
    ])
    upstream = stdout.trim() || undefined
  } catch {
    upstream = undefined
  }

  try {
    if (upstream) {
      await git(cwd, ['push'], { timeout: PUSH_TIMEOUT_MS })
      return { pushed: true, remoteRef: upstream }
    }

    const remote = remotes.includes('origin') ? 'origin' : remotes[0]!
    await git(cwd, ['push', '-u', remote, 'HEAD'], { timeout: PUSH_TIMEOUT_MS })
    const { stdout: branchOut } = await git(cwd, [
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ])
    const branch = branchOut.trim()
    return {
      pushed: true,
      remoteRef: branch && branch !== 'HEAD' ? `${remote}/${branch}` : remote,
    }
  } catch (err) {
    return { pushed: false, error: execErrorText(err) }
  }
}

export function isPushFailure(result: PushResult): boolean {
  return !result.pushed && Boolean(result.error)
}

export function formatPushLog(label: string, result: PushResult): string {
  if (result.pushed) {
    return `${label}: pushed → ${result.remoteRef}`
  }
  if (result.error) {
    return `${label}: push failed — ${result.error}`
  }
  return `${label}: push skipped (${result.skippedReason ?? 'unknown'})`
}

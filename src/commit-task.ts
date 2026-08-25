import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { PlanTodo } from './types.js'

const execFileAsync = promisify(execFile)

async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  })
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

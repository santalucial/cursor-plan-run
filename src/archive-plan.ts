import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loadPlan } from './parse-plan.js'
import type { CursorPlan } from './types.js'

const execFileAsync = promisify(execFile)

export const ARCHIVED_DIR_NAME = 'archived'

export type ArchivePlanResult =
  | {
      status: 'moved'
      planName: string
      sourcePath: string
      destPath: string
    }
  | {
      status: 'skipped'
      reason:
        | 'not-complete'
        | 'already-archived'
        | 'no-todos'
        | 'missing-file'
    }

export type ArchiveCommitResult = {
  committed: boolean
  hash?: string
  skippedReason?: string
}

export function isPlanComplete(plan: CursorPlan): boolean {
  return (
    plan.todos.length > 0 &&
    plan.todos.every((todo) => todo.status === 'completed')
  )
}

export function isAlreadyArchived(planPath: string): boolean {
  return basename(dirname(planPath)) === ARCHIVED_DIR_NAME
}

const pad2 = (n: number) => String(n).padStart(2, '0')

export function formatPlanArchiveDatePrefix(now: Date = new Date()): string {
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`
}

function formatTimeSuffix(now: Date): string {
  return `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
}

export function archivedPlanDest(
  planPath: string,
  now: Date = new Date(),
): string {
  const dir = dirname(planPath)
  const file = basename(planPath)
  const destDir = join(dir, ARCHIVED_DIR_NAME)
  const datePrefix = formatPlanArchiveDatePrefix(now)
  const preferred = join(destDir, `${datePrefix}-${file}`)
  if (!existsSync(preferred)) return preferred

  const stem = file.replace(/\.plan\.md$/i, '') || file
  return join(destDir, `${datePrefix}-${stem}-${formatTimeSuffix(now)}.plan.md`)
}

/**
 * When every todo is `completed`, move the plan into a sibling `archived/`
 * folder with a local `yyyymmdd-` prefix (e.g. `.cursor/plans/foo.plan.md` →
 * `.cursor/plans/archived/20260826-foo.plan.md`). No-op if the plan is
 * incomplete, already archived, or has no todos.
 */
export function archivePlanIfComplete(
  planPath: string,
  now: Date = new Date(),
): ArchivePlanResult {
  if (!existsSync(planPath)) {
    return { status: 'skipped', reason: 'missing-file' }
  }
  if (isAlreadyArchived(planPath)) {
    return { status: 'skipped', reason: 'already-archived' }
  }

  const plan = loadPlan(planPath)
  if (plan.todos.length === 0) {
    return { status: 'skipped', reason: 'no-todos' }
  }
  if (!isPlanComplete(plan)) {
    return { status: 'skipped', reason: 'not-complete' }
  }

  const destPath = archivedPlanDest(plan.filePath, now)
  mkdirSync(dirname(destPath), { recursive: true })
  renameSync(plan.filePath, destPath)

  return {
    status: 'moved',
    planName: plan.name,
    sourcePath: plan.filePath,
    destPath,
  }
}

/**
 * Stage only the moved plan (deletion + archived copy) and commit. No-op when
 * nothing is staged — e.g. the plan lives outside the git workspace.
 */
export async function commitPlanArchive(options: {
  cwd: string
  planName: string
  sourcePath: string
  destPath: string
}): Promise<ArchiveCommitResult> {
  const { cwd, planName, sourcePath, destPath } = options

  try {
    await execFileAsync('git', ['add', '-A', '--', destPath], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    })
  } catch (err) {
    return {
      committed: false,
      skippedReason:
        err instanceof Error ? err.message : String(err),
    }
  }

  try {
    await execFileAsync('git', ['add', '-u', '--', sourcePath], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    })
  } catch {
    // Source path may be outside the work tree or already untracked.
  }

  const { stdout: staged } = await execFileAsync(
    'git',
    ['diff', '--cached', '--name-only'],
    { cwd, maxBuffer: 10 * 1024 * 1024 },
  )
  if (!staged.trim()) {
    return {
      committed: false,
      skippedReason: 'nothing staged (plan outside git workspace?)',
    }
  }

  const message = [
    `plan(${planName}): archive completed plan`,
    '',
    'Moved to archived/ as yyyymmdd-<name>.plan.md after all todos completed.',
    'Created by plan-run.',
  ].join('\n')

  await execFileAsync('git', ['commit', '-m', message], {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  })
  const { stdout: hashOut } = await execFileAsync(
    'git',
    ['rev-parse', '--short', 'HEAD'],
    { cwd, maxBuffer: 10 * 1024 * 1024 },
  )

  return { committed: true, hash: hashOut.trim() }
}

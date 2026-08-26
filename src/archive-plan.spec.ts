import { deepEqual, equal, match, ok } from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  archivePlanIfComplete,
  archivedPlanDest,
  isAlreadyArchived,
  isPlanComplete,
} from './archive-plan.js'
import { loadPlan } from './parse-plan.js'
import type { CursorPlan, PlanTodoStatus } from './types.js'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plan-archive-'))
  temps.push(dir)
  return dir
}

function writePlan(
  dir: string,
  filename: string,
  statuses: PlanTodoStatus[],
): string {
  const todos = statuses
    .map(
      (status, i) =>
        `  - id: task-${i + 1}\n    content: Do task ${i + 1}\n    status: ${status}`,
    )
    .join('\n')
  const path = join(dir, filename)
  writeFileSync(
    path,
    `---\nname: Sample plan\noverview: Test\ntodos:\n${todos}\n---\n\n# Body\n`,
    'utf8',
  )
  return path
}

function planWith(statuses: PlanTodoStatus[]): CursorPlan {
  return {
    name: 'Sample',
    todos: statuses.map((status, i) => ({
      id: `t${i}`,
      content: `c${i}`,
      status,
    })),
    frontmatter: {},
    body: '',
    filePath: '/tmp/x.plan.md',
  }
}

describe('isPlanComplete', () => {
  it('is true only when every todo is completed', () => {
    equal(isPlanComplete(planWith(['completed', 'completed'])), true)
    equal(isPlanComplete(planWith(['completed', 'pending'])), false)
    equal(isPlanComplete(planWith(['completed', 'error'])), false)
    equal(isPlanComplete(planWith([])), false)
  })
})

describe('isAlreadyArchived', () => {
  it('detects a parent folder named archived', () => {
    equal(isAlreadyArchived('/repo/.cursor/plans/foo.plan.md'), false)
    equal(
      isAlreadyArchived('/repo/.cursor/plans/archived/foo.plan.md'),
      true,
    )
  })
})

describe('archivePlanIfComplete', () => {
  it('moves a fully completed plan into a sibling archived/ folder', () => {
    const dir = tempDir()
    const source = writePlan(dir, 'feature_abc123.plan.md', [
      'completed',
      'completed',
    ])
    const now = new Date(2026, 7, 26, 9, 0, 0)

    const result = archivePlanIfComplete(source, now)

    equal(result.status, 'moved')
    if (result.status !== 'moved') return
    equal(result.sourcePath, source)
    equal(
      result.destPath,
      join(dir, 'archived', '20260826-feature_abc123.plan.md'),
    )
    equal(result.planName, 'Sample plan')
    ok(!existsSync(source))
    ok(existsSync(result.destPath))
    const moved = loadPlan(result.destPath)
    equal(moved.todos.length, 2)
    ok(isPlanComplete(moved))
  })

  it('leaves incomplete plans in place', () => {
    const dir = tempDir()
    const source = writePlan(dir, 'wip.plan.md', ['completed', 'pending'])

    const result = archivePlanIfComplete(source)

    deepEqual(result, { status: 'skipped', reason: 'not-complete' })
    ok(existsSync(source))
    ok(!existsSync(join(dir, 'archived')))
  })

  it('does not nest an already-archived plan', () => {
    const dir = tempDir()
    const archivedDir = join(dir, 'archived')
    mkdirSync(archivedDir)
    const source = writePlan(archivedDir, 'done.plan.md', ['completed'])

    const result = archivePlanIfComplete(source)

    deepEqual(result, { status: 'skipped', reason: 'already-archived' })
    ok(existsSync(source))
  })

  it('skips empty todo lists', () => {
    const dir = tempDir()
    const path = join(dir, 'empty.plan.md')
    writeFileSync(
      path,
      '---\nname: Empty\ntodos: []\n---\n\n# Body\n',
      'utf8',
    )

    deepEqual(archivePlanIfComplete(path), {
      status: 'skipped',
      reason: 'no-todos',
    })
    ok(existsSync(path))
  })

  it('skips a missing file', () => {
    deepEqual(archivePlanIfComplete(join(tempDir(), 'gone.plan.md')), {
      status: 'skipped',
      reason: 'missing-file',
    })
  })

  it('appends a timestamp when the archived name already exists', () => {
    const dir = tempDir()
    const archivedDir = join(dir, 'archived')
    mkdirSync(archivedDir)
    writeFileSync(join(archivedDir, '20260824-dup.plan.md'), 'old\n', 'utf8')
    const source = writePlan(dir, 'dup.plan.md', ['completed'])
    const now = new Date(2026, 7, 24, 15, 16, 30)

    const result = archivePlanIfComplete(source, now)

    equal(result.status, 'moved')
    if (result.status !== 'moved') return
    equal(
      result.destPath,
      join(archivedDir, '20260824-dup-151630.plan.md'),
    )
    ok(existsSync(result.destPath))
    equal(
      readFileSync(join(archivedDir, '20260824-dup.plan.md'), 'utf8'),
      'old\n',
    )
    match(readFileSync(result.destPath, 'utf8'), /Sample plan/)
  })
})

describe('archivedPlanDest', () => {
  it('targets sibling archived/ with a yyyymmdd- prefix', () => {
    const dir = tempDir()
    const source = join(dir, 'x.plan.md')
    const now = new Date(2026, 7, 26, 9, 0, 0)
    equal(
      archivedPlanDest(source, now),
      join(dir, 'archived', '20260826-x.plan.md'),
    )
  })
})

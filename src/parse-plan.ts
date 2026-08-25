import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { CursorPlan, PlanTodo, PlanTodoStatus } from './types.js'

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

const VALID_STATUSES = new Set<PlanTodoStatus>([
  'pending',
  'in-progress',
  'completed',
  'error',
  'cancelled',
])

function asStatus(value: unknown): PlanTodoStatus {
  if (typeof value === 'string' && VALID_STATUSES.has(value as PlanTodoStatus)) {
    return value as PlanTodoStatus
  }
  return 'pending'
}

function parseTodos(raw: unknown): PlanTodo[] {
  if (!Array.isArray(raw)) {
    throw new Error('Plan frontmatter `todos` must be an array')
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Plan todo at index ${index} is not an object`)
    }
    const row = item as Record<string, unknown>
    const id = typeof row['id'] === 'string' ? row['id'] : ''
    const content = typeof row['content'] === 'string' ? row['content'] : ''
    if (!id) throw new Error(`Plan todo at index ${index} is missing id`)
    if (!content) throw new Error(`Plan todo "${id}" is missing content`)
    return {
      id,
      content,
      status: asStatus(row['status']),
    }
  })
}

export function loadPlan(planPath: string): CursorPlan {
  const filePath = resolve(planPath)
  const raw = readFileSync(filePath, 'utf8')
  const match = FRONTMATTER_RE.exec(raw)
  if (!match) {
    throw new Error(
      `Not a Cursor plan file (missing YAML frontmatter): ${filePath}`,
    )
  }

  const frontmatter = parseYaml(match[1] ?? '') as Record<string, unknown>
  if (!frontmatter || typeof frontmatter !== 'object') {
    throw new Error(`Invalid YAML frontmatter in ${filePath}`)
  }

  const name =
    typeof frontmatter['name'] === 'string' ? frontmatter['name'] : ''
  if (!name) {
    throw new Error(`Plan frontmatter is missing required \`name\`: ${filePath}`)
  }

  const overview =
    typeof frontmatter['overview'] === 'string'
      ? frontmatter['overview']
      : undefined

  const isProject =
    typeof frontmatter['isProject'] === 'boolean'
      ? frontmatter['isProject']
      : undefined

  return {
    name,
    overview,
    todos: parseTodos(frontmatter['todos']),
    isProject,
    frontmatter,
    body: match[2] ?? '',
    filePath,
  }
}

export function setTodoStatus(
  plan: CursorPlan,
  todoId: string,
  status: PlanTodoStatus,
): CursorPlan {
  const todos = plan.todos.map((todo) =>
    todo.id === todoId ? { ...todo, status } : todo,
  )
  const frontmatterTodos = Array.isArray(plan.frontmatter['todos'])
    ? (plan.frontmatter['todos'] as Record<string, unknown>[]).map((row) =>
        row['id'] === todoId ? { ...row, status } : row,
      )
    : todos.map((t) => ({ id: t.id, content: t.content, status: t.status }))

  return {
    ...plan,
    todos,
    frontmatter: {
      ...plan.frontmatter,
      todos: frontmatterTodos,
    },
  }
}

export function savePlan(plan: CursorPlan): void {
  const yaml = stringifyYaml(plan.frontmatter, {
    lineWidth: 0,
    defaultKeyType: 'PLAIN',
    defaultStringType: 'PLAIN',
  }).trimEnd()
  const body = plan.body.startsWith('\n') ? plan.body : `\n${plan.body}`
  writeFileSync(plan.filePath, `---\n${yaml}\n---${body}`, 'utf8')
}

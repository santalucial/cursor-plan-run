export type PlanTodoStatus =
  | 'pending'
  | 'in-progress'
  | 'completed'
  | 'error'
  | 'cancelled'

export type PlanTodo = {
  id: string
  content: string
  status: PlanTodoStatus
}

export type CursorPlan = {
  name: string
  overview?: string
  todos: PlanTodo[]
  isProject?: boolean
  /** Raw YAML frontmatter object (preserves unknown keys on write-back). */
  frontmatter: Record<string, unknown>
  /** Markdown body below the frontmatter. */
  body: string
  filePath: string
}

export type RunPlanOptions = {
  planPath: string
  cwd: string
  apiKey: string
  /**
   * Model override. Use `auto-pick` (default) to choose per task from the
   * account catalog. Any other string is passed through as an explicit model id.
   */
  model: string
  /** Only run todos with these statuses (default: pending + in-progress + error). */
  includeStatuses: PlanTodoStatus[]
  /** Skip todos until this id is reached (inclusive). */
  fromId?: string
  dryRun: boolean
  continueOnError: boolean
  /**
   * Update the plan file statuses as tasks run (enables resume).
   * Also appends per-todo `## Plan run notes` before each task commit.
   */
  updatePlanFile: boolean
  /** Create a git commit after each successful task. */
  commitAfterTask: boolean
  /**
   * `git push` after every successful plan-run commit (task, wrap-up, archive).
   * Ignored when `commitAfterTask` is false. Disable with `--no-push` or
   * `PLAN_RUN_PUSH=0`.
   */
  pushAfterCommit: boolean
  /**
   * After all todos complete, run wrap-up Bugbot review + one fixer pass when
   * `### Issues to fix` is non-empty. Disable with `--no-review` or
   * `PLAN_RUN_REVIEW=0`.
   */
  review: boolean
  /**
   * After each successful task agent stop, run `onComplete` from
   * `.plan-run.json` in `cwd` and follow up on the same agent if it fails.
   * Disable with `--no-hooks` or `PLAN_RUN_HOOKS=0`.
   */
  hooks: boolean
}

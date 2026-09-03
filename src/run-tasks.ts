import { Agent, CursorAgentError, type TokenUsage } from '@cursor/sdk'
import { sumTokenUsages, type BotInfo } from './bot-info.js'
import {
  completeHookPromptSection,
  formatHookCommands,
  loadCompleteHook,
  runCompleteHookUntilPass,
  type LoadedCompleteHook,
} from './complete-hook.js'
import {
  commitTaskChanges,
  formatPushLog,
  isPushFailure,
  pushHead,
} from './commit-task.js'
import { ensureRipgrepPath } from './ensure-ripgrep.js'
import { loadPlan, savePlan, setTodoStatus } from './parse-plan.js'
import { loadModelCatalog, resolveModelPick } from './select-model.js'
import {
  appendTodoNotes,
  formatResultTextForLog,
  parseTaskNotes,
  type TaskNotes,
} from './task-notes.js'
import { waitForRunResult } from './wait-run.js'
import type { CursorPlan, PlanTodo, RunPlanOptions } from './types.js'
import {
  planRunLocalOptions,
  WORKSPACE_INTEGRITY_PROMPT,
} from './workspace-integrity.js'
import { maybeRunWrapUpFix, type WrapUpFixResult } from './wrap-up-fix.js'
import {
  captureStartSha,
  maybeRunWrapUpReview,
  type WrapUpReviewResult,
} from './wrap-up-review.js'

export type TaskRunResult = {
  todo: PlanTodo
  agentId?: string
  runId?: string
  selectedModel?: string
  resolvedModel?: string
  usage?: TokenUsage
  commitHash?: string
  status: 'finished' | 'error' | 'cancelled' | 'skipped' | 'dry-run'
  error?: string
  resultText?: string
  /** Parsed `## Task notes` footer (or Done fallback) from resultText. */
  notes?: TaskNotes
}

export type PlanRunOutcome = {
  results: TaskRunResult[]
  review: WrapUpReviewResult
  fix: WrapUpFixResult
}

function selectTodos(plan: CursorPlan, options: RunPlanOptions): PlanTodo[] {
  let todos = plan.todos.filter((todo) =>
    options.includeStatuses.includes(todo.status),
  )

  if (options.fromId) {
    const start = todos.findIndex((todo) => todo.id === options.fromId)
    if (start === -1) {
      throw new Error(
        `No runnable todo with id "${options.fromId}" (check --from and status filters)`,
      )
    }
    todos = todos.slice(start)
  }

  return todos
}

function logResumeState(plan: CursorPlan, runnable: PlanTodo[]): void {
  const runnableIds = new Set(runnable.map((t) => t.id))
  const skippedCompleted = plan.todos.filter(
    (t) => t.status === 'completed' && !runnableIds.has(t.id),
  )
  const filteredOut = plan.todos.filter(
    (t) => t.status !== 'completed' && !runnableIds.has(t.id),
  )
  if (skippedCompleted.length) {
    console.log(
      `resume: skipping ${skippedCompleted.length} completed todo(s): ${skippedCompleted
        .map((t) => t.id)
        .join(', ')}`,
    )
  }
  if (filteredOut.length) {
    console.log(
      `resume: not in status filter: ${filteredOut
        .map((t) => `${t.id}(${t.status})`)
        .join(', ')}`,
    )
  }
  const retrying = runnable.filter(
    (t) => t.status === 'in-progress' || t.status === 'error',
  )
  if (retrying.length) {
    console.log(
      `resume: retrying ${retrying
        .map((t) => `${t.id}(${t.status})`)
        .join(', ')}`,
    )
  }
}

function resolveRunCompleteHook(
  options: RunPlanOptions,
): LoadedCompleteHook | undefined {
  if (!options.hooks) return undefined
  const loaded = loadCompleteHook(options.cwd)
  if (loaded.status === 'invalid') {
    throw new Error(
      `Invalid ${loaded.path}: ${loaded.error}`,
    )
  }
  if (loaded.status !== 'loaded') return undefined
  return loaded.hook
}

function formatCompleteHookLog(
  hook: LoadedCompleteHook | undefined,
  enabled: boolean,
): string {
  if (!enabled) return 'complete hook: disabled'
  if (!hook) return 'complete hook: none'
  return `complete hook: ${formatHookCommands(hook.commands)} (${hook.configPath})`
}

export function buildPrompt(
  plan: CursorPlan,
  todo: PlanTodo,
  options?: { completeHookCommands?: string[] },
): string {
  const overview = plan.overview ? `\n\n## Plan overview\n${plan.overview}` : ''
  const body = plan.body.trim()
    ? `\n\n## Plan context\n${plan.body.trim()}`
    : ''
  const completeCheck = completeHookPromptSection(
    options?.completeHookCommands ?? [],
  )

  return [
    `You are executing one task from Cursor plan "${plan.name}".`,
    `This is a fresh session dedicated only to this task. Complete it fully before stopping.`,
    overview,
    body,
    `\n\n## Current task`,
    `- id: ${todo.id}`,
    `- content: ${todo.content}`,
    '',
    'Implement this task in the current workspace. Follow project conventions and existing docs.',
    WORKSPACE_INTEGRITY_PROMPT,
    ...(completeCheck ? [completeCheck] : []),
    'Do not create git commits — the plan runner commits after this task finishes.',
    'When done, briefly summarize what changed, then end with this footer (exact headings):',
    '',
    '## Task notes',
    '### Done',
    '- …',
    '### Deferred',
    '- none',
    '### Issues',
    '- none',
    '### Suggestions',
    '- none',
    '',
    'If nothing to defer or report under a heading, write `none`. Do not git-commit.',
  ].join('\n')
}

export async function runPlan(
  options: RunPlanOptions,
): Promise<PlanRunOutcome> {
  const rgPath = ensureRipgrepPath()
  if (rgPath) {
    console.log(`ripgrep: ${rgPath}`)
  } else if (!options.dryRun) {
    console.warn(
      'warning: CURSOR_RIPGREP_PATH unset and no bundled rg found — local agent search may fail',
    )
  }

  const completeHook = resolveRunCompleteHook(options)
  let plan = loadPlan(options.planPath)
  const todos = selectTodos(plan, options)

  if (todos.length === 0) {
    console.log('No matching todos to run (nothing to resume).')
    logResumeState(plan, [])
    return {
      results: [],
      review: {
        status: 'skipped',
        wroteSection: false,
        skippedReason: 'no matching todos',
      },
      fix: {
        status: 'skipped',
        wroteSection: false,
        skippedReason: 'no matching todos',
      },
    }
  }

  console.log(
    `Plan: ${plan.name} (${todos.length} task${todos.length === 1 ? '' : 's'} to run)`,
  )
  console.log(`cwd: ${options.cwd}`)
  console.log(
    `model mode: ${options.model === 'auto-pick' ? 'auto-pick (per task)' : `fixed (${options.model})`}`,
  )
  console.log(
    `commit after task: ${options.commitAfterTask ? 'yes' : 'no'}`,
  )
  console.log(
    `push after commit: ${
      options.commitAfterTask && options.pushAfterCommit ? 'yes' : 'no'
    }`,
  )
  console.log(
    `wrap-up review+fix: ${options.review ? 'yes (after all todos complete)' : 'no'}`,
  )
  console.log(formatCompleteHookLog(completeHook, options.hooks))
  logResumeState(plan, todos)
  if (options.dryRun) console.log('dry-run: no agents will be started')

  // Capture before any task agent so wrap-up can review startSha..HEAD.
  const startSha = options.dryRun
    ? undefined
    : await captureStartSha(options.cwd)
  if (startSha) {
    console.log(`run start HEAD: ${startSha}`)
  } else if (!options.dryRun) {
    console.warn(
      'warning: could not capture startSha (git rev-parse HEAD) — wrap-up review will be skipped',
    )
  }

  let catalog: Awaited<ReturnType<typeof loadModelCatalog>> = []
  if (options.apiKey) {
    try {
      catalog = await loadModelCatalog(options.apiKey)
      console.log(`model catalog: ${catalog.length} model(s) available`)
    } catch (err) {
      if (!options.dryRun && options.model === 'auto-pick') {
        throw new Error(
          `Failed to load model catalog for auto-pick: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
      console.warn(
        `warning: could not load model catalog (${
          err instanceof Error ? err.message : String(err)
        }); overrides still work`,
      )
    }
  } else if (options.model === 'auto-pick') {
    console.warn(
      'warning: no CURSOR_API_KEY — auto-pick using empty catalog fallback',
    )
  }

  const results: TaskRunResult[] = []

  for (let i = 0; i < todos.length; i++) {
    const todo = todos[i]!
    const label = `[${i + 1}/${todos.length}] ${todo.id}`
    console.log(`\n${label}: ${todo.content}`)

    const pick = resolveModelPick({
      overrideModel: options.model,
      catalog,
      todo,
      plan,
    })
    console.log(
      `${label}: selected model: ${pick.id}${
        pick.displayName ? ` (${pick.displayName})` : ''
      } — ${pick.reason}`,
    )

    if (options.dryRun) {
      results.push({
        todo,
        selectedModel: pick.id,
        status: 'dry-run',
      })
      continue
    }

    if (options.updatePlanFile) {
      plan = setTodoStatus(plan, todo.id, 'in-progress')
      savePlan(plan)
    }

    const prompt = buildPrompt(plan, todo, {
      completeHookCommands: completeHook?.commands,
    })

    try {
      await using agent = await Agent.create({
        apiKey: options.apiKey,
        model: pick.selection,
        local: planRunLocalOptions(options.cwd),
      })

      const run = await agent.send(prompt)
      console.log(`${label}: started agent ${agent.agentId} run ${run.id}`)
      let { result, resolvedModel, usage } = await waitForRunResult(run, label)
      let ok = result.status === 'finished'
      let hookError: string | undefined

      if (ok && completeHook) {
        const gate = await runCompleteHookUntilPass({
          agent,
          hook: completeHook,
          cwd: options.cwd,
          logPrefix: label,
        })
        usage = sumTokenUsages([usage, gate.usage])
        if (gate.resolvedModel) {
          resolvedModel = gate.resolvedModel
        }
        if (gate.lastResult) {
          result = gate.lastResult
        }
        if (!gate.ok) {
          ok = false
          hookError = gate.error
        }
      }

      const notes = parseTaskNotes(result.result)
      const botInfo: BotInfo = {
        requested: pick.id,
        resolved: resolvedModel ?? pick.id,
        agent: agent.agentId,
        run: result.id,
        usage,
      }

      console.log(
        `${label}: ${ok ? result.status : hookError ? 'error' : result.status}`,
      )
      console.log(formatResultTextForLog(result.result))

      if (options.updatePlanFile) {
        plan = setTodoStatus(plan, todo.id, ok ? 'completed' : 'error')
        // Notes ride in the per-task commit — persist before commitTaskChanges.
        plan = appendTodoNotes(plan, todo.id, notes, botInfo)
        savePlan(plan)
      }

      let commitHash: string | undefined
      if (ok && options.commitAfterTask) {
        try {
          const commit = await commitTaskChanges({
            cwd: options.cwd,
            planName: plan.name,
            todo,
          })
          if (commit.committed) {
            commitHash = commit.hash
            console.log(`${label}: committed ${commit.hash}`)
            if (options.pushAfterCommit) {
              const push = await pushHead(options.cwd)
              if (isPushFailure(push)) {
                console.error(formatPushLog(label, push))
                results.push({
                  todo,
                  agentId: agent.agentId,
                  runId: result.id,
                  selectedModel: pick.id,
                  resolvedModel,
                  usage,
                  commitHash,
                  status: 'error',
                  resultText: result.result,
                  notes,
                  error: `committed but push failed: ${push.error}`,
                })
                if (!options.continueOnError) {
                  console.error(`Stopping after push failure on ${todo.id}`)
                  break
                }
                continue
              }
              console.log(formatPushLog(label, push))
            }
          } else {
            console.log(
              `${label}: commit skipped (${commit.skippedReason ?? 'unknown'})`,
            )
          }
        } catch (commitErr) {
          const message =
            commitErr instanceof Error ? commitErr.message : String(commitErr)
          console.error(`${label}: commit failed — ${message}`)
          if (options.updatePlanFile) {
            plan = setTodoStatus(plan, todo.id, 'error')
            savePlan(plan)
          }
          results.push({
            todo,
            agentId: agent.agentId,
            runId: result.id,
            selectedModel: pick.id,
            resolvedModel,
            usage,
            status: 'error',
            resultText: result.result,
            notes,
            error: `task finished but commit failed: ${message}`,
          })
          if (!options.continueOnError) {
            console.error(`Stopping after commit failure on ${todo.id}`)
            break
          }
          continue
        }
      }

      results.push({
        todo,
        agentId: agent.agentId,
        runId: result.id,
        selectedModel: pick.id,
        resolvedModel,
        usage,
        commitHash,
        status: ok ? result.status : hookError ? 'error' : result.status,
        resultText: result.result,
        notes,
        error: ok
          ? undefined
          : (hookError ??
            result.error?.message ??
            `run status: ${result.status}`),
      })

      if (!ok && !options.continueOnError) {
        console.error(`Stopping after failed task ${todo.id}`)
        break
      }
    } catch (err) {
      const message =
        err instanceof CursorAgentError
          ? `${err.message} (retryable=${String(err.isRetryable)})`
          : err instanceof Error
            ? err.message
            : String(err)

      console.error(`${label}: startup/run failed — ${message}`)
      console.log(`${label}: selected model was: ${pick.id}`)

      if (options.updatePlanFile) {
        plan = setTodoStatus(plan, todo.id, 'error')
        plan = appendTodoNotes(plan, todo.id, parseTaskNotes(undefined), {
          requested: pick.id,
        })
        savePlan(plan)
      }

      results.push({
        todo,
        selectedModel: pick.id,
        resolvedModel: pick.id,
        status: 'error',
        error: message,
      })

      if (!options.continueOnError) {
        console.error(`Stopping after failed task ${todo.id}`)
        break
      }
    }
  }

  // Wrap-up Bugbot review + one fixer pass before archive (caller archives).
  // Review/fixer errors must not throw — archive still proceeds.
  const review = await maybeRunWrapUpReview({
    runOptions: options,
    startSha,
    catalog,
  })
  const fix = await maybeRunWrapUpFix({
    runOptions: options,
    reviewResult: review,
    catalog,
  })

  return { results, review, fix }
}

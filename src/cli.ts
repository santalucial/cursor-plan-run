#!/usr/bin/env node
/**
 * Run Cursor plan todos sequentially, each in a fresh local SDK agent session.
 *
 * Usage:
 *   plan-run path/to/file.plan.md
 *   npx cursor-plan-run -- path/to/file.plan.md
 *   plan-run ~/.cursor/plans/my_plan.plan.md --dry-run
 *   plan-run ./feature.plan.md --from create-plan-skill
 *   plan-run ./feature.plan.md --model composer-2.5
 *
 * Defaults: auto-pick model per task, commit after each success and push that
 * commit, resume by skipping completed todos (re-runs pending / in-progress /
 * error). After each successful task, optional `.plan-run.json` `onComplete`
 * is re-run (follow-up on the same agent on failure). When every todo is
 * completed, run wrap-up Bugbot review + optional fixer (unless --no-review),
 * then move the plan file to a sibling archived/ folder as yyyymmdd-<name>.plan.md.
 *
 * Auth: CURSOR_API_KEY (or key from Cursor.auth / .env).
 * Docs: https://cursor.com/docs/sdk/typescript
 */
import 'dotenv/config'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  archivePlanIfComplete,
  archivedPlanDest,
  commitPlanArchive,
  isAlreadyArchived,
  isPlanComplete,
} from './archive-plan.js'
import {
  formatPushLog,
  isPushFailure,
  pushHead,
} from './commit-task.js'
import { ensureRipgrepPath } from './ensure-ripgrep.js'
import { initPlanRun } from './init.js'
import {
  configuredPhoneChannels,
  notifyPlanFinished,
} from './notify.js'
import { loadPlan } from './parse-plan.js'
import { runPlan, type TaskRunResult } from './run-tasks.js'
import {
  collectSessionUsages,
  formatRunTokenTotal,
  formatTokensLine,
} from './bot-info.js'
import {
  buildFinishNotesExcerpt,
  extractWrapUpCounts,
  parseTaskNotes,
} from './task-notes.js'
import type { PlanTodoStatus, RunPlanOptions } from './types.js'
import type { WrapUpFixResult } from './wrap-up-fix.js'
import type { WrapUpReviewResult } from './wrap-up-review.js'

type CliArgs = {
  planPath?: string
  cwd: string
  model: string
  fromId?: string
  includeStatuses: PlanTodoStatus[]
  dryRun: boolean
  continueOnError: boolean
  updatePlanFile: boolean
  commitAfterTask: boolean
  pushAfterCommit: boolean
  archive: boolean
  notify: boolean
  notifyTest: boolean
  review: boolean
  hooks: boolean
  init: boolean
  force: boolean
  help: boolean
}

/** Resume-friendly defaults: skip completed; retry interrupted/failed. */
const DEFAULT_STATUSES: PlanTodoStatus[] = [
  'pending',
  'in-progress',
  'error',
]

function printHelp(): void {
  console.log(`Usage: plan-run <plan.plan.md> [options]
       npx cursor-plan-run -- <plan.plan.md> [options]

Run each matching todo from a Cursor *.plan.md file in a new local agent session,
waiting for completion before starting the next. Re-run the same command to resume
(completed todos are skipped; in-progress/error are retried). When every todo is
completed, wrap-up Bugbot review + optional fixer run (unless --no-review), then
the plan file is moved to a sibling archived/ folder as yyyymmdd-<name>.plan.md.

Options:
  --cwd <path>              Workspace root for the local agent (default: process.cwd())
  --model <id|auto-pick>    Per-task auto-pick from catalog (default), or fixed model id
  --from <todo-id>          Start at this todo id (inclusive)
  --status <list>           Comma statuses to run (default: pending,in-progress,error)
  --dry-run                 Parse, pick models, and list tasks only
  --continue-on-error       Keep going after a failed task
  --no-update-plan          Do not write status back (disables resume via plan file)
  --no-commit               Do not git-commit after each successful task
  --no-push                 Do not git-push after each commit (commits still happen)
  --no-archive              Keep the plan file in place after all todos complete
  --no-notify               Skip finish sound, banner, and phone relay
  --no-review               Skip wrap-up Bugbot review and fixer after all todos complete
  --no-hooks                Skip .plan-run.json onComplete command after each task
  --notify-test             Send a test desktop + phone alert and exit
  --init                    Install session-sized plan rule, workspace-integrity
                            rule + hooks, and run-plan skill into cwd
  --force                   With --init, overwrite existing rule/skill/hook files
  -h, --help                Show this help

Env:
  CURSOR_API_KEY            Required (https://cursor.com/dashboard/api)
  CURSOR_MODEL              Optional fixed model; same as --model
  CURSOR_RIPGREP_PATH       Optional absolute path to rg (auto-detected if unset)
  PLAN_RUN_NOTIFY=0         Same as --no-notify
  PLAN_RUN_REVIEW=0         Same as --no-review
  PLAN_RUN_HOOKS=0          Same as --no-hooks
  PLAN_RUN_PUSH=0           Same as --no-push
  PLAN_RUN_NTFY_TOPIC       ntfy topic (install the ntfy app, subscribe to this)
  PLAN_RUN_NTFY_SERVER      ntfy server (default https://ntfy.sh)
  PLAN_RUN_NTFY_TOKEN       Optional ntfy access token
  PLAN_RUN_TELEGRAM_CHAT_ID Telegram chat id for a phone ping
  PLAN_RUN_TELEGRAM_BOT_TOKEN  Optional; falls back to TELEGRAM_BOT_TOKEN
`)
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    cwd: process.cwd(),
    model: process.env['CURSOR_MODEL'] ?? 'auto-pick',
    includeStatuses: [...DEFAULT_STATUSES],
    dryRun: false,
    continueOnError: false,
    updatePlanFile: true,
    commitAfterTask: true,
    pushAfterCommit: process.env['PLAN_RUN_PUSH'] !== '0',
    archive: true,
    notify: process.env['PLAN_RUN_NOTIFY'] !== '0',
    notifyTest: false,
    review: process.env['PLAN_RUN_REVIEW'] !== '0',
    hooks: process.env['PLAN_RUN_HOOKS'] !== '0',
    init: false,
    force: false,
    help: false,
  }

  const positional: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') {
      args.help = true
      continue
    }
    if (arg === '--dry-run') {
      args.dryRun = true
      continue
    }
    if (arg === '--continue-on-error') {
      args.continueOnError = true
      continue
    }
    if (arg === '--no-update-plan') {
      args.updatePlanFile = false
      continue
    }
    if (arg === '--no-commit') {
      args.commitAfterTask = false
      continue
    }
    if (arg === '--no-push') {
      args.pushAfterCommit = false
      continue
    }
    if (arg === '--no-archive') {
      args.archive = false
      continue
    }
    if (arg === '--no-notify') {
      args.notify = false
      continue
    }
    if (arg === '--no-review') {
      args.review = false
      continue
    }
    if (arg === '--no-hooks') {
      args.hooks = false
      continue
    }
    if (arg === '--notify-test') {
      args.notifyTest = true
      continue
    }
    if (arg === '--init') {
      args.init = true
      continue
    }
    if (arg === '--force') {
      args.force = true
      continue
    }
    if (arg === '--cwd') {
      args.cwd = resolve(argv[++i] ?? '')
      continue
    }
    if (arg === '--model') {
      args.model = argv[++i] ?? args.model
      continue
    }
    if (arg === '--from') {
      args.fromId = argv[++i]
      continue
    }
    if (arg === '--status') {
      const raw = argv[++i] ?? ''
      args.includeStatuses = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as PlanTodoStatus[]
      continue
    }
    if (arg === '--') {
      continue
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    }
    positional.push(arg)
  }

  args.planPath = positional[0]
  return args
}

async function main(): Promise<number> {
  let cli: CliArgs
  try {
    cli = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    printHelp()
    return 1
  }

  if (cli.notifyTest) {
    const phone = configuredPhoneChannels()
    await notifyPlanFinished({
      ok: true,
      planLabel: 'notify-test',
      summary: 'Test: plan-run desktop + phone alert',
    })
    if (phone.length) {
      console.log(`Sent test notification (Mac + ${phone.join(', ')})`)
    } else {
      console.log(
        'Sent test notification (Mac only). To reach your phone, set PLAN_RUN_NTFY_TOPIC or PLAN_RUN_TELEGRAM_CHAT_ID',
      )
    }
    return 0
  }

  if (cli.init) {
    try {
      const result = initPlanRun({ cwd: cli.cwd, force: cli.force })
      for (const [label, status, path] of [
        ['rule', result.rule, result.rulePath],
        ['integrity rule', result.integrityRule, result.integrityRulePath],
        ['hook script', result.hookScript, result.hookScriptPath],
        ['hook policy', result.hookPy, result.hookPyPath],
        ['hooks.json', result.hooksJson, result.hooksJsonPath],
        ['skill', result.skill, result.skillPath],
      ] as const) {
        if (status === 'written') {
          console.log(`wrote ${label}: ${path}`)
        } else {
          console.log(
            `skipped ${label} (exists, use --force to overwrite): ${path}`,
          )
        }
      }
      return 0
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      return 1
    }
  }

  if (cli.help || !cli.planPath) {
    printHelp()
    return cli.help ? 0 : 1
  }

  const apiKey = process.env['CURSOR_API_KEY']
  if (!apiKey && !cli.dryRun) {
    console.error(
      'CURSOR_API_KEY is required. Create one at https://cursor.com/dashboard/api',
    )
    return 1
  }
  if (!apiKey && cli.dryRun && cli.model === 'auto-pick') {
    console.warn(
      'warning: CURSOR_API_KEY missing — dry-run auto-pick will use fallback heuristics without catalog',
    )
  }

  const options: RunPlanOptions = {
    planPath: resolve(cli.planPath),
    cwd: cli.cwd,
    apiKey: apiKey ?? '',
    model: cli.model,
    includeStatuses: cli.includeStatuses,
    fromId: cli.fromId,
    dryRun: cli.dryRun,
    continueOnError: cli.continueOnError,
    updatePlanFile: cli.updatePlanFile,
    commitAfterTask: cli.commitAfterTask,
    pushAfterCommit: cli.commitAfterTask && cli.pushAfterCommit,
    review: cli.review,
    hooks: cli.hooks,
  }

  // Must run before any Agent.create — SDK ignore scans need an absolute rg path.
  ensureRipgrepPath()

  const planLabel = basename(cli.planPath).replace(/\.plan\.md$/i, '')

  try {
    const { results, review, fix } = await runPlan(options)
    const failed = results.filter((r) => r.status === 'error').length
    const finished = results.filter((r) => r.status === 'finished').length
    const dry = results.filter((r) => r.status === 'dry-run').length
    const commits = results.filter((r) => r.commitHash).length
    let summary = `Done: ${finished} finished, ${failed} failed, ${dry} dry-run, ${commits} commit(s), ${results.length} total`

    // Excerpt before archive so we still read the live plan (wrap-up sections
    // land before archive; leftover counts come from ## Plan run fixes).
    const notesExcerpt = buildRunNotesExcerpt(results, options.planPath)
    if (notesExcerpt) {
      summary = `${summary}\n${notesExcerpt}`
    }

    const archiveNote = await applyArchive(cli, options.planPath)
    if (archiveNote) {
      // Keep count line + excerpt readable; put archive note on the count line.
      const [countLine, ...rest] = summary.split('\n')
      summary = [`${countLine}; ${archiveNote}`, ...rest].join('\n')
    }

    const tokenTotal = formatRunTokenTotal(
      collectSessionUsages({ tasks: results, review, fix }),
    )
    if (tokenTotal) {
      const [countLine, ...rest] = summary.split('\n')
      summary = [countLine, tokenTotal, ...rest].join('\n')
    }

    console.log('\n---')
    console.log(summary)
    for (const r of results) {
      if (r.selectedModel) {
        console.log(formatSessionSummaryLine(r.todo.id, r))
      }
    }
    logWrapUpSession('wrap-up-review', review)
    logWrapUpSession('wrap-up-fix', fix)

    if (cli.notify && !cli.dryRun && results.length > 0) {
      await notifyPlanFinished({
        ok: failed === 0,
        planLabel,
        summary,
        notesExcerpt,
      })
    }
    return failed > 0 ? 2 : 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(message)
    if (cli.notify && !cli.dryRun) {
      await notifyPlanFinished({
        ok: false,
        planLabel,
        summary: message,
      })
    }
    return 1
  }
}

/**
 * Compact non-`none` Deferred/Issues/Suggestions from this run, plus wrap-up
 * review finding / leftover counts when those plan sections exist.
 */
function buildRunNotesExcerpt(
  results: TaskRunResult[],
  planPath: string,
): string | undefined {
  const todoNotes = results
    .filter((r) => r.status !== 'dry-run')
    .map((r) => ({
      todoId: r.todo.id,
      notes: r.notes ?? parseTaskNotes(r.resultText),
    }))

  let extras = {}
  if (existsSync(planPath)) {
    try {
      extras = extractWrapUpCounts(loadPlan(planPath).body)
    } catch {
      // Plan may be unreadable — excerpt still covers task notes.
    }
  }

  return buildFinishNotesExcerpt(todoNotes, extras)
}

function formatSessionSummaryLine(
  id: string,
  session: {
    selectedModel?: string
    resolvedModel?: string
    usage?: TaskRunResult['usage']
    commitHash?: string
    status: string
  },
): string {
  return (
    `  ${id}: model=${session.selectedModel}` +
    (session.resolvedModel ? ` resolved=${session.resolvedModel}` : '') +
    (session.status !== 'dry-run'
      ? ` tokens=${formatTokensLine(session.usage)}`
      : '') +
    (session.commitHash ? ` commit=${session.commitHash}` : '') +
    ` status=${session.status}`
  )
}

function logWrapUpSession(
  id: string,
  session: WrapUpReviewResult | WrapUpFixResult,
): void {
  if (session.status === 'skipped' || !session.selectedModel) return
  console.log(formatSessionSummaryLine(id, session))
}

/**
 * Move a fully completed plan into sibling archived/. Dry-run only logs the
 * destination. Returns a short note for the run summary, or undefined.
 */
async function applyArchive(
  cli: CliArgs,
  planPath: string,
): Promise<string | undefined> {
  if (!cli.archive) return undefined

  if (cli.dryRun) {
    if (!existsSync(planPath) || isAlreadyArchived(planPath)) return undefined
    const plan = loadPlan(planPath)
    if (!isPlanComplete(plan)) return undefined
    const dest = archivedPlanDest(plan.filePath)
    const note = `would archive to ${dest}`
    console.log(`dry-run: ${note}`)
    return note
  }

  const archived = archivePlanIfComplete(planPath)
  if (archived.status !== 'moved') return undefined

  console.log(`archived: ${archived.destPath}`)

  if (cli.commitAfterTask) {
    try {
      const commit = await commitPlanArchive({
        cwd: cli.cwd,
        planName: archived.planName,
        sourcePath: archived.sourcePath,
        destPath: archived.destPath,
      })
      if (commit.committed) {
        console.log(`archived: committed ${commit.hash}`)
        if (cli.pushAfterCommit) {
          const push = await pushHead(cli.cwd)
          if (isPushFailure(push)) {
            console.warn(formatPushLog('archived', push))
          } else {
            console.log(formatPushLog('archived', push))
          }
        }
      } else {
        console.log(
          `archived: commit skipped (${commit.skippedReason ?? 'unknown'})`,
        )
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn(`archived: commit failed — ${message}`)
    }
  }

  return `archived ${archived.destPath}`
}

void main().then((code) => process.exit(code))

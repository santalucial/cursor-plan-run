/**
 * Post-review wrap-up: one fresh fixer agent for `### Issues to fix` only.
 * Appends `## Plan run fixes`, optionally commits + pushes, never blocks archive.
 */
import { Agent, CursorAgentError, type TokenUsage } from '@cursor/sdk'
import { isPlanComplete } from './archive-plan.js'
import { upsertBotInfoInSection, type BotInfo } from './bot-info.js'
import {
  commitTaskChanges,
  formatPushLog,
  isPushFailure,
  pushHead,
} from './commit-task.js'
import { loadPlan, savePlan } from './parse-plan.js'
import { loadModelCatalog, resolveModelPick } from './select-model.js'
import {
  extractHeadingSection,
  formatResultTextForLog,
  hasIssuesToFix,
  truncateNotes,
} from './task-notes.js'
import { waitForRunResult } from './wait-run.js'
import type { CursorPlan, PlanTodo, RunPlanOptions } from './types.js'
import {
  planRunLocalOptions,
  WORKSPACE_INTEGRITY_PROMPT,
} from './workspace-integrity.js'
import type { WrapUpReviewResult } from './wrap-up-review.js'

export const PLAN_RUN_FIXES_HEADING = '## Plan run fixes'

const FIX_TODO: PlanTodo = {
  id: 'wrap-up-fix',
  content: 'address wrap-up review issues',
  status: 'pending',
}

const RECORD_REVIEW_TODO: PlanTodo = {
  id: 'wrap-up-review',
  content: 'record run review',
  status: 'pending',
}

export type WrapUpFixResult = {
  status: 'finished' | 'error' | 'skipped'
  agentId?: string
  runId?: string
  selectedModel?: string
  resolvedModel?: string
  usage?: TokenUsage
  wroteSection: boolean
  commitHash?: string
  error?: string
  skippedReason?: string
}

/**
 * Extract `## Plan run fixes` body from agent result text (without the H2).
 * When the heading is missing, treat the whole trimmed result as the body.
 */
export function extractFixesBodyFromResult(
  resultText: string | undefined | null,
): string {
  const raw = (resultText ?? '').trim()
  if (!raw) {
    return [
      '### Fixed',
      '- none',
      '',
      '### Leftover',
      '- Wrap-up fixer produced no output',
    ].join('\n')
  }
  const section = extractHeadingSection(raw, 2, 'Plan run fixes')
  if (section !== undefined) {
    return section.trim()
  }
  return raw
}

/**
 * Write or replace `## Plan run fixes` at the end of the plan body.
 * Does not touch YAML todos or other H2 sections.
 */
export function appendPlanRunFixes(
  plan: CursorPlan,
  fixesBody: string,
): CursorPlan {
  const { text: capped } = truncateNotes(fixesBody.trim() || '- none')
  const section = `${PLAN_RUN_FIXES_HEADING}\n\n${capped}\n`
  const body = plan.body
  const headingRe = /^## Plan run fixes\s*$/m
  const headingMatch = headingRe.exec(body)

  if (!headingMatch || headingMatch.index === undefined) {
    const trimmed = body.replace(/\s+$/, '')
    const sep = trimmed.length > 0 ? '\n\n' : '\n'
    return { ...plan, body: `${trimmed}${sep}${section}` }
  }

  const headingStart = headingMatch.index
  const afterHeadingStart = headingStart + headingMatch[0].length
  const afterHeading = body.slice(afterHeadingStart)
  const nextH2 = /\n## (?!#)/.exec(afterHeading)
  const afterSection = nextH2 ? afterHeading.slice(nextH2.index) : ''
  const before = body.slice(0, headingStart)

  return {
    ...plan,
    body: `${before}${section.replace(/\n$/, '')}${afterSection.startsWith('\n') ? afterSection : `\n${afterSection}`}`,
  }
}

export function buildWrapUpFixPrompt(options: {
  planPath: string
  cwd: string
}): string {
  const { planPath } = options

  return [
    'You are the wrap-up fixer for an unattended `plan-run` session.',
    'This is a **fresh** session (no chat history with the reviewer). One pass only.',
    '',
    '## Goals',
    '1. Read `## Plan run review` → `### Issues to fix` on the plan.',
    '2. Implement **only** those addressable items (Bugbot findings + plan-coverage Issues).',
    '3. Append `## Plan run fixes` with what landed vs leftover. Do **not** start a new Bugbot.',
    '',
    '## Plan file',
    `Absolute path: ${planPath}`,
    'Read especially `## Plan run review` and its `### Issues to fix` list.',
    'Do **not** flip todo statuses or create new YAML todos.',
    '',
    '## Scope rules',
    '- Implement **only** items under `### Issues to fix`.',
    '- Do **not** expand scope, add features, or chase Suggestions / nits / Deferred-unless-listed-as-Issues.',
    '- Do **not** run a second Bugbot or `/review`.',
    '- Do **not** git commit (the runner commits after you finish).',
    '',
    WORKSPACE_INTEGRITY_PROMPT,
    '',
    '## Project conventions',
    'Follow the project README, architecture docs, and any specs or docs cited by the plan.',
    'Respect existing layer boundaries and conventions in the target repo.',
    '',
    '## Output — `## Plan run fixes`',
    'When done, append (or return) a section with this structure:',
    '',
    '## Plan run fixes',
    '',
    '### Fixed',
    '- …',
    '- If nothing landed: `- none`',
    '',
    '### Leftover',
    '- Anything not fixed (durable ask-the-user list). Do not silently drop items.',
    '- If clean: `- none`',
    '',
    'Prefer editing the plan file at the absolute path to append this H2 at the end of the body.',
    'If you cannot edit the file, put the full `## Plan run fixes` section in your final message.',
    'Do not git commit.',
  ].join('\n')
}

/**
 * Whether the fixer should launch given the review result and current plan body.
 */
export function shouldRunWrapUpFix(
  reviewResult: WrapUpReviewResult,
  planBody: string,
): { run: boolean; reason?: string } {
  if (reviewResult.status === 'skipped') {
    return {
      run: false,
      reason: reviewResult.skippedReason ?? 'review skipped',
    }
  }
  if (!reviewResult.wroteSection) {
    return {
      run: false,
      reason: 'review did not write ## Plan run review',
    }
  }
  if (!hasIssuesToFix(planBody)) {
    return {
      run: false,
      reason: 'no addressable ### Issues to fix',
    }
  }
  return { run: true }
}

/**
 * Run one wrap-up fixer agent. Errors are returned — callers must still archive.
 */
export async function runWrapUpFix(options: {
  planPath: string
  cwd: string
  apiKey: string
  model: string
  updatePlanFile: boolean
  catalog?: Awaited<ReturnType<typeof loadModelCatalog>>
}): Promise<WrapUpFixResult> {
  const { planPath, cwd, apiKey, model, updatePlanFile } = options

  try {
    console.log('\nwrap-up fix: implementing ### Issues to fix')

    let catalog = options.catalog
    if (!catalog) {
      try {
        catalog = await loadModelCatalog(apiKey)
      } catch (err) {
        console.warn(
          `wrap-up fix: could not load model catalog (${
            err instanceof Error ? err.message : String(err)
          }); using override/fallback`,
        )
        catalog = []
      }
    }

    const plan = loadPlan(planPath)
    const pick = resolveModelPick({
      overrideModel: model,
      catalog,
      todo: FIX_TODO,
      plan,
    })
    console.log(
      `wrap-up fix: selected model: ${pick.id}${
        pick.displayName ? ` (${pick.displayName})` : ''
      } — ${pick.reason}`,
    )

    const prompt = buildWrapUpFixPrompt({ planPath, cwd })

    await using agent = await Agent.create({
      apiKey,
      model: pick.selection,
      local: planRunLocalOptions(cwd),
    })

    const run = await agent.send(prompt)
    console.log(`wrap-up fix: started agent ${agent.agentId} run ${run.id}`)
    const { result, resolvedModel, usage } = await waitForRunResult(
      run,
      'wrap-up fix',
    )
    const ok = result.status === 'finished'
    const botInfo: BotInfo = {
      requested: pick.id,
      resolved: resolvedModel ?? pick.id,
      agent: agent.agentId,
      run: result.id,
      usage,
    }

    console.log(`wrap-up fix: ${result.status}`)
    console.log(formatResultTextForLog(result.result))

    let wroteSection = false
    if (updatePlanFile) {
      let current = loadPlan(planPath)
      const existing = extractHeadingSection(current.body, 2, 'Plan run fixes')
      if (existing === undefined) {
        const body = extractFixesBodyFromResult(result.result)
        current = appendPlanRunFixes(current, body)
        wroteSection = true
        console.log('wrap-up fix: wrote ## Plan run fixes from agent result')
      } else {
        wroteSection = true
        console.log('wrap-up fix: ## Plan run fixes already on plan')
      }
      current = upsertBotInfoInSection(current, 'Plan run fixes', botInfo)
      savePlan(current)
    }

    if (!ok) {
      return {
        status: 'error',
        agentId: agent.agentId,
        runId: result.id,
        selectedModel: pick.id,
        resolvedModel,
        usage,
        wroteSection,
        error: result.error?.message ?? `run status: ${result.status}`,
      }
    }

    return {
      status: 'finished',
      agentId: agent.agentId,
      runId: result.id,
      selectedModel: pick.id,
      resolvedModel,
      usage,
      wroteSection,
    }
  } catch (err) {
    const message =
      err instanceof CursorAgentError
        ? `${err.message} (retryable=${String(err.isRetryable)})`
        : err instanceof Error
          ? err.message
          : String(err)

    if (updatePlanFile) {
      try {
        let current = loadPlan(planPath)
        if (
          extractHeadingSection(current.body, 2, 'Plan run fixes') === undefined
        ) {
          current = appendPlanRunFixes(
            current,
            [
              '### Fixed',
              '- none',
              '',
              '### Leftover',
              `- Wrap-up fixer failed: ${message}`,
            ].join('\n'),
          )
          savePlan(current)
        }
      } catch {
        // ignore secondary write failures
      }
    }

    return {
      status: 'error',
      wroteSection: false,
      error: message,
    }
  }
}

async function commitWrapUpIfNeeded(options: {
  cwd: string
  planName: string
  commitAfterTask: boolean
  pushAfterCommit: boolean
  fixRan: boolean
  reviewWroteSection: boolean
}): Promise<string | undefined> {
  if (!options.commitAfterTask) return undefined

  const todo = options.fixRan ? FIX_TODO : RECORD_REVIEW_TODO
  // Only commit a "record run review" when the fixer did not run but review
  // left plan notes (or other dirty files) in the tree.
  if (!options.fixRan && !options.reviewWroteSection) {
    return undefined
  }

  try {
    const commit = await commitTaskChanges({
      cwd: options.cwd,
      planName: options.planName,
      todo,
    })
    if (commit.committed) {
      console.log(
        `wrap-up: committed ${commit.hash} (${todo.content})`,
      )
      if (options.pushAfterCommit) {
        const push = await pushHead(options.cwd)
        if (isPushFailure(push)) {
          console.warn(formatPushLog('wrap-up', push))
        } else {
          console.log(formatPushLog('wrap-up', push))
        }
      }
      return commit.hash
    }
    console.log(
      `wrap-up: commit skipped (${commit.skippedReason ?? 'unknown'})`,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`wrap-up: commit failed — ${message}`)
  }
  return undefined
}

/**
 * After wrap-up review: optionally run the fixer, then commit+push review/fix notes.
 * Never throws — logs and returns (archive proceeds either way).
 */
export async function maybeRunWrapUpFix(options: {
  runOptions: RunPlanOptions
  reviewResult: WrapUpReviewResult
  catalog?: Awaited<ReturnType<typeof loadModelCatalog>>
}): Promise<WrapUpFixResult> {
  const { runOptions, reviewResult, catalog } = options

  if (runOptions.dryRun) {
    return {
      status: 'skipped',
      wroteSection: false,
      skippedReason: 'dry-run',
    }
  }
  if (!runOptions.review) {
    return {
      status: 'skipped',
      wroteSection: false,
      skippedReason: 'review disabled (--no-review / PLAN_RUN_REVIEW=0)',
    }
  }

  let plan: CursorPlan
  try {
    plan = loadPlan(runOptions.planPath)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`wrap-up fix: skipped — cannot load plan (${message})`)
    return {
      status: 'skipped',
      wroteSection: false,
      skippedReason: `cannot load plan: ${message}`,
    }
  }

  if (!isPlanComplete(plan)) {
    return {
      status: 'skipped',
      wroteSection: false,
      skippedReason: 'plan not complete',
    }
  }

  const gate = shouldRunWrapUpFix(reviewResult, plan.body)
  let result: WrapUpFixResult

  if (!gate.run) {
    console.log(`wrap-up fix: skipped — ${gate.reason}`)
    result = {
      status: 'skipped',
      wroteSection: false,
      skippedReason: gate.reason,
    }
  } else {
    try {
      result = await runWrapUpFix({
        planPath: runOptions.planPath,
        cwd: runOptions.cwd,
        apiKey: runOptions.apiKey,
        model: runOptions.model,
        updatePlanFile: runOptions.updatePlanFile,
        catalog,
      })
      if (result.status === 'error') {
        console.error(
          `wrap-up fix: failed — ${result.error ?? 'unknown'} (archive will still proceed)`,
        )
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(
        `wrap-up fix: unexpected failure — ${message} (archive will still proceed)`,
      )
      result = {
        status: 'error',
        wroteSection: false,
        error: message,
      }
    }
  }

  const fixRan = result.status !== 'skipped'
  const commitHash = await commitWrapUpIfNeeded({
    cwd: runOptions.cwd,
    planName: plan.name,
    commitAfterTask: runOptions.commitAfterTask,
    pushAfterCommit: runOptions.pushAfterCommit,
    fixRan,
    reviewWroteSection: reviewResult.wroteSection,
  })

  return commitHash ? { ...result, commitHash } : result
}

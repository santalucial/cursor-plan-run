/**
 * Post-todo wrap-up: plan-vs-diff coverage + Cursor /review Bugbot for this
 * run's SHA range. Writes `## Plan run review` only — does not fix or commit.
 */
import { Agent, CursorAgentError, type TokenUsage } from '@cursor/sdk'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isPlanComplete } from './archive-plan.js'
import { upsertBotInfoInSection, type BotInfo } from './bot-info.js'
import { loadPlan, savePlan } from './parse-plan.js'
import { loadModelCatalog, resolveModelPick } from './select-model.js'
import {
  extractHeadingSection,
  formatResultTextForLog,
  truncateNotes,
} from './task-notes.js'
import { waitForRunResult } from './wait-run.js'
import type { CursorPlan, PlanTodo, RunPlanOptions } from './types.js'
import {
  planRunLocalOptions,
  WORKSPACE_INTEGRITY_PROMPT,
} from './workspace-integrity.js'

const execFileAsync = promisify(execFile)

export const PLAN_RUN_REVIEW_HEADING = '## Plan run review'

const REVIEW_TODO: PlanTodo = {
  id: 'wrap-up-review',
  content: 'Bugbot review of plan run commits vs plan',
  status: 'pending',
}

export type WrapUpReviewResult = {
  status: 'finished' | 'error' | 'skipped'
  startSha?: string
  endSha?: string
  agentId?: string
  runId?: string
  selectedModel?: string
  resolvedModel?: string
  usage?: TokenUsage
  wroteSection: boolean
  error?: string
  skippedReason?: string
}

async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  })
}

/** Capture HEAD before the first task agent (wrap-up reviews startSha..HEAD). */
export async function captureStartSha(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await git(cwd, ['rev-parse', 'HEAD'])
    const sha = stdout.trim()
    return sha.length > 0 ? sha : undefined
  } catch {
    return undefined
  }
}

/**
 * Build a Bugbot `Change Description` from `git diff --name-status A..B`
 * (one block per file). Status letters: A/M/D/R/C → added/modified/deleted/renamed.
 */
export function buildChangeDescriptionFromNameStatus(
  nameStatus: string,
): string {
  const lines = nameStatus
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    return '(no files changed in this range)'
  }

  const blocks: string[] = []
  for (const line of lines) {
    const parts = line.split(/\t/)
    const status = (parts[0] ?? '').trim()
    const letter = status.charAt(0).toUpperCase()
    if (letter === 'R' || letter === 'C') {
      const from = parts[1] ?? '?'
      const to = parts[2] ?? '?'
      blocks.push(
        `${to} (${mapNameStatusKind(letter)} from ${from})`,
      )
    } else {
      const path = parts[1] ?? status
      blocks.push(`${path} (${mapNameStatusKind(letter)})`)
    }
  }
  return blocks.join('\n\n')
}

function mapNameStatusKind(letter: string): string {
  switch (letter) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'M':
      return 'modified'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    default:
      return 'changed'
  }
}

/**
 * Extract `## Plan run review` body from agent result text (without the H2).
 * When the heading is missing, treat the whole trimmed result as the body.
 */
export function extractReviewBodyFromResult(
  resultText: string | undefined | null,
): string {
  const raw = (resultText ?? '').trim()
  if (!raw) {
    return [
      '### Issues to fix',
      '- none',
      '',
      '(wrap-up review agent produced no output)',
    ].join('\n')
  }
  const section = extractHeadingSection(raw, 2, 'Plan run review')
  if (section !== undefined) {
    return section.trim()
  }
  return raw
}

/**
 * Write or replace `## Plan run review` at the end of the plan body.
 * Does not touch YAML todos or other H2 sections.
 */
export function appendPlanRunReview(
  plan: CursorPlan,
  reviewBody: string,
): CursorPlan {
  const { text: capped } = truncateNotes(reviewBody.trim() || '- none')
  const section = `${PLAN_RUN_REVIEW_HEADING}\n\n${capped}\n`
  const body = plan.body
  const headingRe = /^## Plan run review\s*$/m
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

function bugbotSkillPath(): string {
  return join(homedir(), '.cursor', 'skills-cursor', 'review-bugbot', 'SKILL.md')
}

function reviewSkillPath(): string {
  return join(homedir(), '.cursor', 'skills-cursor', 'review', 'SKILL.md')
}

export function buildWrapUpReviewPrompt(options: {
  planPath: string
  cwd: string
  startSha: string
  endSha: string
  logOneline: string
  diffStat: string
  nameStatus: string
  changeDescription: string
}): string {
  const {
    planPath,
    cwd,
    startSha,
    endSha,
    logOneline,
    diffStat,
    nameStatus,
    changeDescription,
  } = options

  return [
    'You are the wrap-up reviewer for an unattended `plan-run` session.',
    'This is a fresh session. Review only — do **not** fix findings, do **not** edit source, do **not** git commit.',
    '',
    WORKSPACE_INTEGRITY_PROMPT,
    '',
    '## Goals',
    '1. Compare this run\'s commits to the plan (outcome, todos, `## Plan run notes`).',
    '2. Run Cursor `/review` **Bugbot** on the run SHA range (not AskQuestion — bugbot already chosen).',
    '3. Append a single `## Plan run review` section to the plan file (or put it in your final message so the runner can persist it).',
    '',
    '## Plan file',
    `Absolute path: ${planPath}`,
    'Read the plan: outcome, YAML todos, and `## Plan run notes`. Do **not** flip todo statuses or create new YAML todos.',
    '',
    '## This run\'s git range',
    `Repository: ${cwd}`,
    `Range: ${startSha}..${endSha}`,
    '',
    '### git log --oneline (precomputed)',
    '```',
    logOneline.trim() || '(empty)',
    '```',
    '',
    '### git diff --stat (precomputed)',
    '```',
    diffStat.trim() || '(empty)',
    '```',
    '',
    '### git diff --name-status (precomputed)',
    '```',
    nameStatus.trim() || '(empty)',
    '```',
    '',
    'You may re-run `git log --oneline`, `git diff --stat`, and `git diff --name-status` for this exact range if needed.',
    '',
    '## Plan coverage',
    'List gaps as Issues / Deferred (coverage only — not style nits). Incomplete todos that look landed but unfinished belong under Issues.',
    '',
    '## Bugbot (`/review-bugbot`)',
    `Read and follow: ${bugbotSkillPath()}`,
    `Do **not** use AskQuestion from ${reviewSkillPath()} (user already chose bugbot).`,
    'Launch exactly one `bugbot` Task with `run_in_background: false`, `description: "Bugbot"`, `subagent_type: "bugbot"`.',
    '',
    'Because this repo often commits **on main**, do **not** use `Diff: branch changes` (merge-base with main is often empty).',
    'Use this exact prompt shape:',
    '',
    '```text',
    `Full Repository Path: ${cwd}`,
    'Diff: natural language',
    'Change Description:',
    changeDescription,
    `Custom Instructions: Review exactly ${startSha}..${endSha} only. Also flag plan todos that landed incomplete.`,
    '```',
    '',
    'If Bugbot fails, follow the skill\'s one-retry rules. If it still cannot complete, record `Bugbot unavailable: <short error>` in the review section (do not invent findings).',
    'If the Task tool is unavailable in this local SDK session, write plan-coverage notes and `Bugbot unavailable: Task tool not available` — still produce `## Plan run review`.',
    '',
    '## Output — `## Plan run review`',
    'Append (or return) a section with this structure:',
    '',
    '## Plan run review',
    '',
    '### Bugbot',
    '- Status line or markdown findings table (Severity | Location | Finding), or unavailable note.',
    '',
    '### Plan coverage',
    '- Bullets for gaps / complete coverage.',
    '',
    '### Issues to fix',
    '- Addressable Bugbot findings + plan-coverage Issues only (not Suggestions, not nits).',
    '- If none: write `- none`',
    '',
    '### Suggestions',
    '- Optional; fixer will ignore these.',
    '- If none: write `- none`',
    '',
    'Prefer editing the plan file at the absolute path to append this H2 at the end of the body.',
    'If you cannot edit the file, put the full `## Plan run review` section in your final message.',
    'Do not fix code. Do not git commit.',
  ].join('\n')
}

async function collectRangeInfo(
  cwd: string,
  startSha: string,
): Promise<{
  endSha: string
  logOneline: string
  diffStat: string
  nameStatus: string
  changeDescription: string
}> {
  const { stdout: endOut } = await git(cwd, ['rev-parse', 'HEAD'])
  const endSha = endOut.trim()
  const range = `${startSha}..${endSha}`

  const [logRes, statRes, nameRes] = await Promise.all([
    git(cwd, ['log', '--oneline', range]).catch(() => ({
      stdout: '',
      stderr: '',
    })),
    git(cwd, ['diff', '--stat', range]).catch(() => ({
      stdout: '',
      stderr: '',
    })),
    git(cwd, ['diff', '--name-status', range]).catch(() => ({
      stdout: '',
      stderr: '',
    })),
  ])

  const nameStatus = nameRes.stdout
  return {
    endSha,
    logOneline: logRes.stdout,
    diffStat: statRes.stdout,
    nameStatus,
    changeDescription: buildChangeDescriptionFromNameStatus(nameStatus),
  }
}

/**
 * Run one wrap-up review agent when the plan is complete and review is enabled.
 * Errors are returned — callers must not fail the process solely because of wrap-up.
 */
export async function runWrapUpReview(options: {
  planPath: string
  cwd: string
  apiKey: string
  model: string
  startSha: string
  updatePlanFile: boolean
  /** Optional preloaded catalog; loaded from API when omitted. */
  catalog?: Awaited<ReturnType<typeof loadModelCatalog>>
}): Promise<WrapUpReviewResult> {
  const { planPath, cwd, apiKey, model, startSha, updatePlanFile } = options

  let endSha = startSha
  try {
    const range = await collectRangeInfo(cwd, startSha)
    endSha = range.endSha

    console.log(`\nwrap-up review: ${startSha.slice(0, 7)}..${endSha.slice(0, 7)}`)

    let catalog = options.catalog
    if (!catalog) {
      try {
        catalog = await loadModelCatalog(apiKey)
      } catch (err) {
        console.warn(
          `wrap-up review: could not load model catalog (${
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
      todo: REVIEW_TODO,
      plan,
    })
    console.log(
      `wrap-up review: selected model: ${pick.id}${
        pick.displayName ? ` (${pick.displayName})` : ''
      } — ${pick.reason}`,
    )

    const prompt = buildWrapUpReviewPrompt({
      planPath,
      cwd,
      startSha,
      endSha: range.endSha,
      logOneline: range.logOneline,
      diffStat: range.diffStat,
      nameStatus: range.nameStatus,
      changeDescription: range.changeDescription,
    })

    await using agent = await Agent.create({
      apiKey,
      model: pick.selection,
      local: planRunLocalOptions(cwd),
    })

    const run = await agent.send(prompt)
    console.log(
      `wrap-up review: started agent ${agent.agentId} run ${run.id}`,
    )
    const { result, resolvedModel, usage } = await waitForRunResult(
      run,
      'wrap-up review',
    )
    const ok = result.status === 'finished'
    const botInfo: BotInfo = {
      requested: pick.id,
      resolved: resolvedModel ?? pick.id,
      agent: agent.agentId,
      run: result.id,
      usage,
    }

    console.log(`wrap-up review: ${result.status}`)
    console.log(formatResultTextForLog(result.result))

    let wroteSection = false
    if (updatePlanFile) {
      // Prefer agent file edit; if section missing, persist from result text.
      let current = loadPlan(planPath)
      const existing = extractHeadingSection(
        current.body,
        2,
        'Plan run review',
      )
      if (existing === undefined) {
        const body = extractReviewBodyFromResult(result.result)
        current = appendPlanRunReview(current, body)
        wroteSection = true
        console.log('wrap-up review: wrote ## Plan run review from agent result')
      } else {
        wroteSection = true
        console.log('wrap-up review: ## Plan run review already on plan')
      }
      current = upsertBotInfoInSection(current, 'Plan run review', botInfo)
      savePlan(current)
    }

    if (!ok) {
      return {
        status: 'error',
        startSha,
        endSha,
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
      startSha,
      endSha,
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

    // Best-effort: leave a review section so the fixer can no-op cleanly.
    if (updatePlanFile) {
      try {
        let current = loadPlan(planPath)
        if (
          extractHeadingSection(current.body, 2, 'Plan run review') ===
          undefined
        ) {
          current = appendPlanRunReview(
            current,
            [
              '### Bugbot',
              `- Bugbot unavailable: ${message}`,
              '',
              '### Plan coverage',
              '- Wrap-up review agent failed before producing coverage notes.',
              '',
              '### Issues to fix',
              '- none',
              '',
              '### Suggestions',
              '- none',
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
      startSha,
      endSha,
      wroteSection: false,
      error: message,
    }
  }
}

/**
 * Gate for callers: run wrap-up review when enabled, not dry-run, plan complete.
 * Never throws — logs and returns a result (or skipped).
 */
export async function maybeRunWrapUpReview(options: {
  runOptions: RunPlanOptions
  startSha: string | undefined
  catalog?: Awaited<ReturnType<typeof loadModelCatalog>>
}): Promise<WrapUpReviewResult> {
  const { runOptions, startSha, catalog } = options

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
  if (!startSha) {
    console.warn(
      'wrap-up review: skipped — could not capture startSha at run start',
    )
    return {
      status: 'skipped',
      wroteSection: false,
      skippedReason: 'no startSha',
    }
  }

  let plan: CursorPlan
  try {
    plan = loadPlan(runOptions.planPath)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`wrap-up review: skipped — cannot load plan (${message})`)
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

  try {
    const result = await runWrapUpReview({
      planPath: runOptions.planPath,
      cwd: runOptions.cwd,
      apiKey: runOptions.apiKey,
      model: runOptions.model,
      startSha,
      updatePlanFile: runOptions.updatePlanFile,
      catalog,
    })
    if (result.status === 'error') {
      console.error(
        `wrap-up review: failed — ${result.error ?? 'unknown'} (archive will still proceed)`,
      )
    }
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(
      `wrap-up review: unexpected failure — ${message} (archive will still proceed)`,
    )
    return {
      status: 'error',
      startSha,
      wroteSection: false,
      error: message,
    }
  }
}

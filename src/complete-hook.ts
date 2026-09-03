/**
 * Per-task completion hook from `.plan-run.json` in the workspace cwd.
 *
 * After a task agent stops, the runner executes `onComplete` (e.g. `npm test`).
 * On failure it sends a follow-up to the same agent with the command output so
 * it can fix issues, then re-runs the command. The task is only successful
 * when the hook passes (or when no hook is configured).
 */
import { exec } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Run, RunResult, TokenUsage } from '@cursor/sdk'
import { preferReportedModel, waitForRunResult } from './wait-run.js'
import { sumTokenUsages } from './bot-info.js'

export const PLAN_RUN_CONFIG_NAME = '.plan-run.json'

const DEFAULT_TIMEOUT_SEC = 300
const DEFAULT_MAX_ATTEMPTS = 2
const MAX_ATTEMPTS_CAP = 10
const OUTPUT_MAX_CHARS = 16 * 1024

export type LoadedCompleteHook = {
  commands: string[]
  timeoutSec: number
  maxAttempts: number
  configPath: string
}

export type HookCommandResult = {
  ok: boolean
  command: string
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  error?: string
}

export type CompleteHookLoad =
  | { status: 'missing' }
  | { status: 'empty'; path: string }
  | { status: 'invalid'; path: string; error: string }
  | { status: 'loaded'; path: string; hook: LoadedCompleteHook }

export type CompleteHookGateResult = {
  ok: boolean
  attempts: number
  lastHook?: HookCommandResult
  lastResult?: RunResult
  resolvedModel?: string
  usage?: TokenUsage
  error?: string
}

export type FollowupAgent = {
  send: (message: string) => Promise<Run>
}

type OnCompleteConfig =
  | string
  | string[]
  | {
      command: string | string[]
      timeoutSec?: number
      maxAttempts?: number
    }

type PlanRunConfigFile = {
  onComplete?: OnCompleteConfig
  hooks?: { onComplete?: OnCompleteConfig }
  timeoutSec?: number
  maxAttempts?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asCommandList(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? [trimmed] : []
  }
  if (Array.isArray(value)) {
    if (!value.every((item) => typeof item === 'string')) return undefined
    return value.map((item) => item.trim()).filter((item) => item.length > 0)
  }
  return undefined
}

function asPositiveInt(value: unknown, fallback: number, cap?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.floor(value)
  if (n < 0) return fallback
  if (cap !== undefined && n > cap) return cap
  return n
}

function parseOnComplete(
  raw: unknown,
  defaults: { timeoutSec: number; maxAttempts: number },
):
  | { ok: true; commands: string[]; timeoutSec: number; maxAttempts: number }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return {
      ok: true,
      commands: [],
      timeoutSec: defaults.timeoutSec,
      maxAttempts: defaults.maxAttempts,
    }
  }

  if (typeof raw === 'string' || Array.isArray(raw)) {
    const commands = asCommandList(raw)
    if (commands === undefined) {
      return { ok: false, error: 'onComplete array must contain only strings' }
    }
    return {
      ok: true,
      commands,
      timeoutSec: defaults.timeoutSec,
      maxAttempts: defaults.maxAttempts,
    }
  }

  if (!isRecord(raw)) {
    return {
      ok: false,
      error: 'onComplete must be a string, string array, or { command }',
    }
  }

  const commands = asCommandList(raw['command'])
  if (commands === undefined) {
    return {
      ok: false,
      error: 'onComplete.command must be a string or string array',
    }
  }

  return {
    ok: true,
    commands,
    timeoutSec: asPositiveInt(
      raw['timeoutSec'],
      defaults.timeoutSec,
    ),
    maxAttempts: asPositiveInt(
      raw['maxAttempts'],
      defaults.maxAttempts,
      MAX_ATTEMPTS_CAP,
    ),
  }
}

/**
 * Read `.plan-run.json` from `cwd`. Missing file is a no-op; invalid JSON or
 * types are `invalid` so the runner can fail closed.
 */
export function loadCompleteHook(cwd: string): CompleteHookLoad {
  const path = join(cwd, PLAN_RUN_CONFIG_NAME)
  if (!existsSync(path)) {
    return { status: 'missing' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (err) {
    return {
      status: 'invalid',
      path,
      error: err instanceof Error ? err.message : String(err),
    }
  }

  if (!isRecord(parsed)) {
    return { status: 'invalid', path, error: 'config must be a JSON object' }
  }

  const file = parsed as PlanRunConfigFile
  if (file.hooks !== undefined && !isRecord(file.hooks)) {
    return { status: 'invalid', path, error: 'hooks must be a JSON object' }
  }

  const defaults = {
    timeoutSec: asPositiveInt(file.timeoutSec, DEFAULT_TIMEOUT_SEC),
    maxAttempts: asPositiveInt(
      file.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
      MAX_ATTEMPTS_CAP,
    ),
  }

  const onComplete =
    file.hooks?.onComplete !== undefined
      ? file.hooks.onComplete
      : file.onComplete
  const parsedHook = parseOnComplete(onComplete, defaults)
  if (!parsedHook.ok) {
    return { status: 'invalid', path, error: parsedHook.error }
  }
  if (parsedHook.commands.length === 0) {
    return { status: 'empty', path }
  }

  return {
    status: 'loaded',
    path,
    hook: {
      commands: parsedHook.commands,
      timeoutSec: parsedHook.timeoutSec,
      maxAttempts: parsedHook.maxAttempts,
      configPath: path,
    },
  }
}

export function formatHookCommands(commands: string[]): string {
  return commands.map((c) => `\`${c}\``).join(' && ')
}

/** Prompt section so the task agent runs the hook command before stopping. */
export function completeHookPromptSection(commands: string[]): string {
  if (commands.length === 0) return ''
  const listed = commands.map((c) => `\`${c}\``).join(', then ')
  return [
    '',
    '## Completion check',
    `After implementing this task, run ${listed} and fix any failures before stopping.`,
    'The plan runner will re-run the same command(s) after you finish. If they fail, you will be asked to fix the issues.',
  ].join('\n')
}

export function truncateHookOutput(
  text: string,
  maxChars: number = OUTPUT_MAX_CHARS,
): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  return `${text.slice(0, maxChars)}\n…(${omitted} more chars truncated)`
}

export function buildCompleteHookFollowup(
  failure: HookCommandResult,
  commands: string[],
): string {
  const listed = commands.map((c) => `\`${c}\``).join(', then ')
  const output = truncateHookOutput(
    [failure.stdout, failure.stderr, failure.error]
      .filter((part) => part && part.trim())
      .join('\n'),
  )
  const exit =
    failure.timedOut
      ? 'timed out'
      : failure.exitCode !== null
        ? `exit ${failure.exitCode}`
        : 'failed'

  return [
    'The plan runner re-ran the completion hook and it failed. Fix the failures, then stop.',
    '',
    `Failed command: \`${failure.command}\` (${exit})`,
    `Required command(s): ${listed}`,
    '',
    'Output:',
    '```',
    output.length > 0 ? output : '(no output)',
    '```',
    '',
    `Re-run ${listed} yourself to verify. Do not git commit.`,
    'When done, briefly summarize what you changed, then end with the same ## Task notes footer as before.',
  ].join('\n')
}

function execErrorFields(err: unknown): {
  code: number | null
  killed: boolean
  stdout: string
  stderr: string
  message: string
} {
  if (!err || typeof err !== 'object') {
    return {
      code: null,
      killed: false,
      stdout: '',
      stderr: '',
      message: String(err),
    }
  }
  const e = err as {
    code?: string | number
    killed?: boolean
    stdout?: string
    stderr?: string
    message?: string
  }
  return {
    code: typeof e.code === 'number' ? e.code : null,
    killed: e.killed === true,
    stdout: typeof e.stdout === 'string' ? e.stdout : '',
    stderr: typeof e.stderr === 'string' ? e.stderr : '',
    message: typeof e.message === 'string' ? e.message : String(err),
  }
}

export function runHookCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<HookCommandResult> {
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: process.env,
      },
      (err, stdout, stderr) => {
        const out = stdout ?? ''
        const errOut = stderr ?? ''
        if (!err) {
          resolve({
            ok: true,
            command,
            exitCode: 0,
            stdout: out,
            stderr: errOut,
            timedOut: false,
          })
          return
        }
        const fields = execErrorFields(err)
        resolve({
          ok: false,
          command,
          exitCode: fields.code,
          stdout: out || fields.stdout,
          stderr: errOut || fields.stderr,
          timedOut: fields.killed,
          error: fields.message,
        })
      },
    )
  })
}

/**
 * Run hook commands in order. Stops at the first failure.
 */
export async function runCompleteHookCommands(
  hook: LoadedCompleteHook,
  cwd: string,
): Promise<HookCommandResult> {
  let last: HookCommandResult | undefined
  for (const command of hook.commands) {
    last = await runHookCommand(command, cwd, hook.timeoutSec * 1000)
    if (!last.ok) return last
  }
  return (
    last ?? {
      ok: true,
      command: hook.commands.join(' && '),
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
    }
  )
}

function logHookResult(logPrefix: string, result: HookCommandResult): void {
  const exit =
    result.timedOut
      ? 'timed out'
      : result.exitCode !== null
        ? `exit ${result.exitCode}`
        : 'failed'
  if (result.ok) {
    console.log(`${logPrefix}: complete hook passed (\`${result.command}\`)`)
    return
  }
  console.error(
    `${logPrefix}: complete hook failed (\`${result.command}\`, ${exit})`,
  )
  const snippet = truncateHookOutput(
    [result.stdout, result.stderr, result.error]
      .filter((part) => part && part.trim())
      .join('\n')
      .trim(),
    4 * 1024,
  )
  if (snippet) {
    console.error(snippet)
  }
}

/**
 * Run the completion hook; on failure, follow up on the same agent up to
 * `maxAttempts` times. Returns `ok: true` only when the hook passes.
 */
export async function runCompleteHookUntilPass(options: {
  agent: FollowupAgent
  hook: LoadedCompleteHook
  cwd: string
  logPrefix: string
  runCommands?: (
    hook: LoadedCompleteHook,
    cwd: string,
  ) => Promise<HookCommandResult>
  waitRun?: typeof waitForRunResult
}): Promise<CompleteHookGateResult> {
  const runCommands = options.runCommands ?? runCompleteHookCommands
  const waitRun = options.waitRun ?? waitForRunResult
  const usages: TokenUsage[] = []
  let lastResult: RunResult | undefined
  let resolvedModel: string | undefined
  let lastHook: HookCommandResult | undefined
  let attempts = 0

  while (true) {
    console.log(
      `${options.logPrefix}: complete hook: ${formatHookCommands(options.hook.commands)}`,
    )
    lastHook = await runCommands(options.hook, options.cwd)
    logHookResult(options.logPrefix, lastHook)
    if (lastHook.ok) {
      return {
        ok: true,
        attempts,
        lastHook,
        lastResult,
        resolvedModel,
        usage: sumTokenUsages(usages),
      }
    }

    if (attempts >= options.hook.maxAttempts) {
      return {
        ok: false,
        attempts,
        lastHook,
        lastResult,
        resolvedModel,
        usage: sumTokenUsages(usages),
        error: `complete hook failed after ${attempts} follow-up(s): \`${lastHook.command}\``,
      }
    }

    attempts += 1
    console.log(
      `${options.logPrefix}: complete hook follow-up ${attempts}/${options.hook.maxAttempts}`,
    )

    try {
      const run = await options.agent.send(
        buildCompleteHookFollowup(lastHook, options.hook.commands),
      )
      const waited = await waitRun(
        run,
        `${options.logPrefix} [hook ${attempts}]`,
      )
      if (waited.usage) usages.push(waited.usage)
      lastResult = waited.result
      const chosen = preferReportedModel(
        waited.resolvedModel ? { id: waited.resolvedModel } : undefined,
        resolvedModel ? { id: resolvedModel } : undefined,
      )
      if (chosen?.id) resolvedModel = chosen.id

      if (waited.result.status !== 'finished') {
        return {
          ok: false,
          attempts,
          lastHook,
          lastResult,
          resolvedModel,
          usage: sumTokenUsages(usages),
          error:
            waited.result.error?.message ??
            `complete hook follow-up status: ${waited.result.status}`,
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        attempts,
        lastHook,
        lastResult,
        resolvedModel,
        usage: sumTokenUsages(usages),
        error: `complete hook follow-up failed: ${message}`,
      }
    }
  }
}

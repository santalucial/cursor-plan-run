import { deepEqual, equal, match } from 'node:assert/strict'
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { Run, RunResult } from '@cursor/sdk'
import { buildPrompt } from './run-tasks.js'
import {
  buildCompleteHookFollowup,
  completeHookPromptSection,
  formatHookCommands,
  loadCompleteHook,
  PLAN_RUN_CONFIG_NAME,
  runCompleteHookCommands,
  runCompleteHookUntilPass,
  runHookCommand,
  truncateHookOutput,
  type HookCommandResult,
  type LoadedCompleteHook,
} from './complete-hook.js'
import type { CursorPlan } from './types.js'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plan-run-hook-'))
  temps.push(dir)
  return dir
}

function writeConfig(cwd: string, body: unknown): string {
  const path = join(cwd, PLAN_RUN_CONFIG_NAME)
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  return path
}

function samplePlan(): CursorPlan {
  return {
    name: 'Sample',
    todos: [{ id: 't1', content: 'Do it', status: 'pending' }],
    frontmatter: {},
    body: '',
    filePath: '/tmp/sample.plan.md',
  }
}

function hook(
  partial: Partial<LoadedCompleteHook> & Pick<LoadedCompleteHook, 'commands'>,
): LoadedCompleteHook {
  return {
    timeoutSec: 30,
    maxAttempts: 2,
    configPath: '/tmp/.plan-run.json',
    ...partial,
  }
}

function failResult(command = 'false'): HookCommandResult {
  return {
    ok: false,
    command,
    exitCode: 1,
    stdout: '',
    stderr: 'boom',
    timedOut: false,
  }
}

function passResult(command = 'true'): HookCommandResult {
  return {
    ok: true,
    command,
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
  }
}

function fakeRun(result: RunResult): Run {
  return {
    id: result.id,
    agentId: 'agent-1',
    status: result.status,
    async *stream() {},
    async wait() {
      return result
    },
  } as Run
}

const finishedRun = fakeRun({
  id: 'run-fix',
  status: 'finished',
  result: '## Task notes\n### Done\n- fixed tests',
} as RunResult)

describe('loadCompleteHook', () => {
  it('returns missing when the config file is absent', () => {
    deepEqual(loadCompleteHook(tempDir()), { status: 'missing' })
  })

  it('loads a string onComplete', () => {
    const cwd = tempDir()
    const path = writeConfig(cwd, { onComplete: 'npm test' })
    const loaded = loadCompleteHook(cwd)
    equal(loaded.status, 'loaded')
    if (loaded.status !== 'loaded') return
    equal(loaded.path, path)
    deepEqual(loaded.hook.commands, ['npm test'])
    equal(loaded.hook.timeoutSec, 300)
    equal(loaded.hook.maxAttempts, 2)
  })

  it('loads hooks.onComplete when nested under hooks', () => {
    const cwd = tempDir()
    writeConfig(cwd, { hooks: { onComplete: 'pnpm test' } })
    const loaded = loadCompleteHook(cwd)
    equal(loaded.status, 'loaded')
    if (loaded.status !== 'loaded') return
    deepEqual(loaded.hook.commands, ['pnpm test'])
  })

  it('prefers hooks.onComplete over a top-level onComplete', () => {
    const cwd = tempDir()
    writeConfig(cwd, {
      onComplete: 'npm test',
      hooks: { onComplete: 'pnpm test' },
    })
    const loaded = loadCompleteHook(cwd)
    equal(loaded.status, 'loaded')
    if (loaded.status !== 'loaded') return
    deepEqual(loaded.hook.commands, ['pnpm test'])
  })

  it('loads a command array and object overrides', () => {
    const cwd = tempDir()
    writeConfig(cwd, {
      onComplete: {
        command: ['pnpm lint', ' pnpm test '],
        timeoutSec: 90,
        maxAttempts: 3,
      },
    })
    const loaded = loadCompleteHook(cwd)
    equal(loaded.status, 'loaded')
    if (loaded.status !== 'loaded') return
    deepEqual(loaded.hook.commands, ['pnpm lint', 'pnpm test'])
    equal(loaded.hook.timeoutSec, 90)
    equal(loaded.hook.maxAttempts, 3)
  })

  it('returns empty when onComplete is omitted or blank', () => {
    const cwd = tempDir()
    const path = writeConfig(cwd, { timeoutSec: 10 })
    deepEqual(loadCompleteHook(cwd), { status: 'empty', path })

    writeConfig(cwd, { onComplete: '   ' })
    deepEqual(loadCompleteHook(cwd), { status: 'empty', path })
  })

  it('returns invalid for bad JSON or types', () => {
    const cwd = tempDir()
    const path = join(cwd, PLAN_RUN_CONFIG_NAME)
    writeFileSync(path, '{', 'utf8')
    const badJson = loadCompleteHook(cwd)
    equal(badJson.status, 'invalid')
    if (badJson.status === 'invalid') equal(badJson.path, path)

    writeConfig(cwd, { onComplete: 12 })
    const badType = loadCompleteHook(cwd)
    equal(badType.status, 'invalid')
    if (badType.status === 'invalid') {
      match(badType.error, /onComplete/)
    }

    writeConfig(cwd, { hooks: 'npm test' })
    const badHooks = loadCompleteHook(cwd)
    equal(badHooks.status, 'invalid')
    if (badHooks.status === 'invalid') {
      match(badHooks.error, /hooks must be a JSON object/)
    }
  })

  it('caps maxAttempts', () => {
    const cwd = tempDir()
    writeConfig(cwd, { onComplete: 'true', maxAttempts: 99 })
    const loaded = loadCompleteHook(cwd)
    equal(loaded.status, 'loaded')
    if (loaded.status !== 'loaded') return
    equal(loaded.hook.maxAttempts, 10)
  })
})

describe('complete hook prompt', () => {
  it('describes the required commands', () => {
    const section = completeHookPromptSection(['npm test', 'pnpm lint'])
    match(section, /Completion check/)
    match(section, /`npm test`/)
    match(section, /`pnpm lint`/)
    equal(completeHookPromptSection([]), '')
  })

  it('is injected into the task prompt when configured', () => {
    const prompt = buildPrompt(samplePlan(), samplePlan().todos[0]!, {
      completeHookCommands: ['npm test'],
    })
    match(prompt, /Completion check/)
    match(prompt, /`npm test`/)
    match(prompt, /plan runner will re-run/)
  })

  it('is omitted from the task prompt when not configured', () => {
    const prompt = buildPrompt(samplePlan(), samplePlan().todos[0]!)
    equal(prompt.includes('Completion check'), false)
  })
})

describe('buildCompleteHookFollowup', () => {
  it('includes the failed command and output', () => {
    const text = buildCompleteHookFollowup(
      {
        ok: false,
        command: 'npm test',
        exitCode: 1,
        stdout: 'FAIL src/foo.spec.ts',
        stderr: '',
        timedOut: false,
      },
      ['npm test'],
    )
    match(text, /Failed command: `npm test` \(exit 1\)/)
    match(text, /FAIL src\/foo.spec.ts/)
    match(text, /Do not git commit/)
  })

  it('labels timeouts', () => {
    const text = buildCompleteHookFollowup(
      {
        ok: false,
        command: 'npm test',
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: true,
      },
      ['npm test'],
    )
    match(text, /timed out/)
  })
})

describe('truncateHookOutput', () => {
  it('appends an omitted-count marker', () => {
    const text = truncateHookOutput('abcdefghij', 4)
    match(text, /^abcd/)
    match(text, /6 more chars truncated/)
  })
})

describe('formatHookCommands', () => {
  it('joins with &&', () => {
    equal(formatHookCommands(['a', 'b']), '`a` && `b`')
  })
})

describe('runHookCommand', () => {
  it('succeeds for a passing command', async () => {
    const result = await runHookCommand('echo ok', tempDir(), 5_000)
    equal(result.ok, true)
    equal(result.exitCode, 0)
    match(result.stdout, /ok/)
  })

  it('captures a non-zero exit', async () => {
    const result = await runHookCommand('false', tempDir(), 5_000)
    equal(result.ok, false)
    equal(result.exitCode, 1)
  })

  it('flags a timeout', async () => {
    const result = await runHookCommand('sleep 5', tempDir(), 80)
    equal(result.ok, false)
    equal(result.timedOut, true)
  })
})

describe('runCompleteHookCommands', () => {
  it('stops at the first failure', async () => {
    const result = await runCompleteHookCommands(
      hook({ commands: ['false', 'echo should-not-run'] }),
      tempDir(),
    )
    equal(result.ok, false)
    equal(result.command, 'false')
  })

  it('runs every command when they pass', async () => {
    const result = await runCompleteHookCommands(
      hook({ commands: ['true', 'true'] }),
      tempDir(),
    )
    equal(result.ok, true)
    equal(result.command, 'true')
  })
})

describe('runCompleteHookUntilPass', () => {
  it('returns ok without a follow-up when the hook passes', async () => {
    let sends = 0
    const gate = await runCompleteHookUntilPass({
      agent: {
        async send() {
          sends += 1
          return finishedRun
        },
      },
      hook: hook({ commands: ['true'], maxAttempts: 2 }),
      cwd: tempDir(),
      logPrefix: 't1',
      runCommands: async () => passResult(),
      async waitRun() {
        throw new Error('waitRun should not run')
      },
    })
    equal(gate.ok, true)
    equal(gate.attempts, 0)
    equal(sends, 0)
  })

  it('follow-ups until the hook passes', async () => {
    let runs = 0
    let sends = 0
    const gate = await runCompleteHookUntilPass({
      agent: {
        async send(message: string) {
          sends += 1
          match(message, /completion hook and it failed/)
          return finishedRun
        },
      },
      hook: hook({ commands: ['false'], maxAttempts: 2 }),
      cwd: tempDir(),
      logPrefix: 't1',
      runCommands: async () => {
        runs += 1
        return runs === 1 ? failResult() : passResult()
      },
      async waitRun(run) {
        return {
          result: await run.wait(),
          resolvedModel: 'composer-2.5',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 2,
          },
        }
      },
    })
    equal(gate.ok, true)
    equal(gate.attempts, 1)
    equal(sends, 1)
    equal(runs, 2)
    equal(gate.resolvedModel, 'composer-2.5')
    equal(gate.usage?.totalTokens, 2)
  })

  it('fails after maxAttempts follow-ups', async () => {
    let sends = 0
    const gate = await runCompleteHookUntilPass({
      agent: {
        async send() {
          sends += 1
          return finishedRun
        },
      },
      hook: hook({ commands: ['false'], maxAttempts: 1 }),
      cwd: tempDir(),
      logPrefix: 't1',
      runCommands: async () => failResult(),
      async waitRun(run) {
        return { result: await run.wait() }
      },
    })
    equal(gate.ok, false)
    equal(gate.attempts, 1)
    equal(sends, 1)
    match(gate.error ?? '', /complete hook failed after 1 follow-up/)
  })

  it('stops when the follow-up agent does not finish', async () => {
    const gate = await runCompleteHookUntilPass({
      agent: {
        async send() {
          return fakeRun({
            id: 'run-err',
            status: 'error',
            error: { message: 'agent crashed' },
          } as RunResult)
        },
      },
      hook: hook({ commands: ['false'], maxAttempts: 2 }),
      cwd: tempDir(),
      logPrefix: 't1',
      runCommands: async () => failResult(),
      async waitRun(run) {
        return { result: await run.wait() }
      },
    })
    equal(gate.ok, false)
    equal(gate.attempts, 1)
    match(gate.error ?? '', /agent crashed/)
  })
})

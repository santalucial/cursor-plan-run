import { deepEqual, equal } from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Run, RunResult, SDKMessage, TokenUsage } from '@cursor/sdk'
import { preferReportedModel, waitForRunResult } from './wait-run.js'

function usage(partial: Partial<TokenUsage> & Pick<TokenUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'>): TokenUsage {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    ...partial,
  }
}

function fakeRun(options: {
  events?: SDKMessage[]
  result: RunResult
  model?: Run['model']
  usage?: Run['usage']
}): Run {
  return {
    id: options.result.id,
    agentId: 'agent-1',
    status: options.result.status,
    model: options.model ?? options.result.model,
    usage: options.usage,
    async *stream() {
      for (const event of options.events ?? []) yield event
    },
    async wait() {
      return options.result
    },
  } as Run
}

async function withCapturedLog<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = []
  const log = console.log
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  }
  try {
    const value = await fn()
    return { value, lines }
  } finally {
    console.log = log
  }
}

describe('preferReportedModel', () => {
  it('prefers a concrete id over auto / auto-smart', () => {
    deepEqual(preferReportedModel({ id: 'auto' }, { id: 'composer-2.5' }), {
      id: 'composer-2.5',
    })
    deepEqual(
      preferReportedModel(
        { id: 'auto-smart', params: [{ id: 'optimize_for', value: 'balanced' }] },
        { id: 'gpt-5' },
      ),
      { id: 'gpt-5' },
    )
  })

  it('keeps the first concrete model', () => {
    deepEqual(
      preferReportedModel({ id: 'composer-2.5' }, { id: 'gpt-5' }),
      { id: 'composer-2.5' },
    )
  })

  it('falls back to auto when that is all that was reported', () => {
    deepEqual(preferReportedModel({ id: 'auto' }, undefined), { id: 'auto' })
  })
})

describe('waitForRunResult', () => {
  it('logs the routed model from system init when result is still auto', async () => {
    const { value, lines } = await withCapturedLog(() =>
      waitForRunResult(
        fakeRun({
          events: [
            {
              type: 'system',
              subtype: 'init',
              agent_id: 'agent-1',
              run_id: 'run-1',
              model: { id: 'composer-2.5' },
            },
          ],
          result: {
            id: 'run-1',
            status: 'finished',
            result: 'ok',
            model: { id: 'auto' },
          },
        }),
        'task',
      ),
    )
    equal(value.resolvedModel, 'composer-2.5')
    equal(lines.includes('task: cursor model: composer-2.5'), true)
    equal(lines.some((l) => l.includes('cursor model: auto')), false)
    equal(lines.includes('task: tokens: (not reported)'), true)
  })

  it('logs result.model when the stream does not report one', async () => {
    const { value, lines } = await withCapturedLog(() =>
      waitForRunResult(
        fakeRun({
          result: {
            id: 'run-1',
            status: 'finished',
            model: {
              id: 'auto-smart',
              params: [{ id: 'optimize_for', value: 'balanced' }],
            },
          },
        }),
        'wrap-up review',
      ),
    )
    equal(value.resolvedModel, 'auto-smart(optimize_for=balanced)')
    equal(
      lines.includes(
        'wrap-up review: cursor model: auto-smart(optimize_for=balanced)',
      ),
      true,
    )
  })

  it('prefers result.usage over run.usage and stream events', async () => {
    const resultUsage = usage({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    })
    const { value, lines } = await withCapturedLog(() =>
      waitForRunResult(
        fakeRun({
          events: [
            {
              type: 'usage',
              agent_id: 'agent-1',
              run_id: 'run-1',
              usage: usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
            },
          ],
          usage: usage({ inputTokens: 9, outputTokens: 9, totalTokens: 18 }),
          result: {
            id: 'run-1',
            status: 'finished',
            usage: resultUsage,
          },
        }),
        'task',
      ),
    )
    deepEqual(value.usage, resultUsage)
    equal(lines.includes('task: tokens: 100 in / 20 out / 120 total'), true)
  })

  it('falls back to run.usage when result.usage is omitted', async () => {
    const runUsage = usage({ inputTokens: 9, outputTokens: 9, totalTokens: 18 })
    const { value } = await withCapturedLog(() =>
      waitForRunResult(
        fakeRun({
          usage: runUsage,
          result: { id: 'run-1', status: 'finished' },
        }),
        'task',
      ),
    )
    deepEqual(value.usage, runUsage)
  })

  it('sums per-turn stream usage events when result and run omit usage', async () => {
    const { value, lines } = await withCapturedLog(() =>
      waitForRunResult(
        fakeRun({
          events: [
            {
              type: 'usage',
              agent_id: 'agent-1',
              run_id: 'run-1',
              usage: usage({
                inputTokens: 10,
                outputTokens: 2,
                totalTokens: 12,
                cacheReadTokens: 1,
                cacheWriteTokens: 1,
              }),
            },
            {
              type: 'usage',
              agent_id: 'agent-1',
              run_id: 'run-1',
              usage: usage({
                inputTokens: 5,
                outputTokens: 3,
                totalTokens: 8,
                cacheReadTokens: 2,
                cacheWriteTokens: 0,
              }),
            },
          ],
          result: { id: 'run-1', status: 'finished' },
        }),
        '[1/3] todo-id',
      ),
    )
    deepEqual(value.usage, {
      inputTokens: 15,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
      totalTokens: 20,
    })
    equal(
      lines.includes(
        '[1/3] todo-id: tokens: 15 in / 5 out / 20 total (cache 3r/1w)',
      ),
      true,
    )
  })
})

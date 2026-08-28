import { deepEqual, equal } from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Run, RunResult, SDKMessage } from '@cursor/sdk'
import { preferReportedModel, waitForRunResult } from './wait-run.js'

function fakeRun(options: {
  events?: SDKMessage[]
  result: RunResult
  model?: Run['model']
}): Run {
  return {
    id: options.result.id,
    agentId: 'agent-1',
    status: options.result.status,
    model: options.model ?? options.result.model,
    async *stream() {
      for (const event of options.events ?? []) yield event
    },
    async wait() {
      return options.result
    },
  } as Run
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
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      const { resolvedModel } = await waitForRunResult(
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
      )
      equal(resolvedModel, 'composer-2.5')
      equal(lines.includes('task: cursor model: composer-2.5'), true)
      equal(lines.some((l) => l.includes('cursor model: auto')), false)
    } finally {
      console.log = log
    }
  })

  it('logs result.model when the stream does not report one', async () => {
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      const { resolvedModel } = await waitForRunResult(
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
      )
      equal(resolvedModel, 'auto-smart(optimize_for=balanced)')
      equal(
        lines.includes(
          'wrap-up review: cursor model: auto-smart(optimize_for=balanced)',
        ),
        true,
      )
    } finally {
      console.log = log
    }
  })
})

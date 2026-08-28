import type { ModelSelection, Run, RunResult, TokenUsage } from '@cursor/sdk'
import { formatTokensLine, sumTokenUsages } from './bot-info.js'
import { formatModelSelection } from './select-model.js'

function isRouterId(id: string): boolean {
  return id === 'auto' || id === 'auto-smart'
}

/**
 * Prefer a concrete routed model over Auto/Router placeholders.
 * First argument wins when both are concrete (or both are routers).
 */
export function preferReportedModel(
  ...models: Array<ModelSelection | undefined>
): ModelSelection | undefined {
  const present = models.filter((m): m is ModelSelection => Boolean(m?.id))
  const concrete = present.find((m) => !isRouterId(m.id))
  return concrete ?? present[0]
}

/**
 * Wait for a run and log the model Cursor actually used plus token usage.
 *
 * The system init event is emitted at the start of a run and often carries the
 * routed underlying model when Auto/Router was requested. `result.model` is
 * the run's resolved selection (sometimes still `auto`).
 *
 * Usage: `result.usage` (cumulative) else `run.usage` else the sum of stream
 * `usage` events (those are per-turn, not cumulative).
 */
export async function waitForRunResult(
  run: Run,
  logPrefix: string,
): Promise<{ result: RunResult; resolvedModel?: string; usage?: TokenUsage }> {
  let fromStream: ModelSelection | undefined
  let announced: string | undefined
  const streamUsages: TokenUsage[] = []

  const announce = (model: ModelSelection | undefined): string | undefined => {
    const formatted = formatModelSelection(model)
    if (!formatted || formatted === announced) return formatted
    announced = formatted
    console.log(`${logPrefix}: cursor model: ${formatted}`)
    return formatted
  }

  const drainStream = (async () => {
    try {
      for await (const event of run.stream()) {
        if (event.type === 'system' && event.model) {
          fromStream = preferReportedModel(fromStream, event.model)
          announce(fromStream)
        }
        if (event.type === 'usage' && event.usage) {
          streamUsages.push(event.usage)
        }
      }
    } catch {
      // Terminal status comes from wait().
    }
  })()

  const result = await run.wait()
  // wait() should close the stream; don't hang if it doesn't.
  await Promise.race([
    drainStream,
    new Promise<void>((resolve) => setTimeout(resolve, 500)),
  ])

  const chosen = preferReportedModel(fromStream, result.model, run.model)
  const resolvedModel = announce(chosen)
  if (!resolvedModel) {
    console.log(`${logPrefix}: cursor model: (not reported)`)
  }

  const usage = result.usage ?? run.usage ?? sumTokenUsages(streamUsages)
  console.log(`${logPrefix}: tokens: ${formatTokensLine(usage)}`)

  return { result, resolvedModel, usage }
}

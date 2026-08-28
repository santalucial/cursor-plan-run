import type { TokenUsage } from '@cursor/sdk'
import type { CursorPlan } from './types.js'

export const BOT_INFO_HEADING = 'Bot info'
export const NOT_REPORTED = '(not reported)'

export type BotInfo = {
  /** Catalog pick / `--model` (`pick.id`, e.g. `auto`). */
  requested: string
  /** Routed id from the runtime; falls back to `requested` when formatting. */
  resolved?: string
  agent?: string
  run?: string
  usage?: TokenUsage
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Human-readable token line, or `(not reported)` when the runtime omitted usage.
 * Cache read/write and reasoning tokens are appended only when present.
 */
export function formatTokensLine(usage: TokenUsage | undefined): string {
  if (!usage) return NOT_REPORTED
  let line = `${usage.inputTokens} in / ${usage.outputTokens} out / ${usage.totalTokens} total`
  const extras: string[] = []
  if (usage.cacheReadTokens || usage.cacheWriteTokens) {
    extras.push(`cache ${usage.cacheReadTokens}r/${usage.cacheWriteTokens}w`)
  }
  if (usage.reasoningTokens) {
    extras.push(`reasoning ${usage.reasoningTokens}`)
  }
  if (extras.length > 0) {
    line += ` (${extras.join('; ')})`
  }
  return line
}

/** Field-wise sum. `undefined` when every input was omitted (does not treat missing as zero). */
export function sumTokenUsages(
  usages: ReadonlyArray<TokenUsage | undefined>,
): TokenUsage | undefined {
  const present = usages.filter((u): u is TokenUsage => u !== undefined)
  if (present.length === 0) return undefined

  const acc: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  }
  let reasoning: number | undefined
  for (const u of present) {
    acc.inputTokens += u.inputTokens
    acc.outputTokens += u.outputTokens
    acc.cacheReadTokens += u.cacheReadTokens
    acc.cacheWriteTokens += u.cacheWriteTokens
    acc.totalTokens += u.totalTokens
    if (u.reasoningTokens !== undefined) {
      reasoning = (reasoning ?? 0) + u.reasoningTokens
    }
  }
  if (reasoning !== undefined) acc.reasoningTokens = reasoning
  return acc
}

/**
 * Collect this-invocation session usages (todos that actually ran, plus wrap-up
 * review/fix when those agents ran). Missing usage stays `undefined`.
 */
export function collectSessionUsages(input: {
  tasks: Array<{ status: string; usage?: TokenUsage }>
  review?: { status: string; usage?: TokenUsage }
  fix?: { status: string; usage?: TokenUsage }
}): Array<TokenUsage | undefined> {
  const sessions: Array<TokenUsage | undefined> = []
  for (const task of input.tasks) {
    if (task.status === 'dry-run' || task.status === 'skipped') continue
    sessions.push(task.usage)
  }
  if (input.review && input.review.status !== 'skipped') {
    sessions.push(input.review.usage)
  }
  if (input.fix && input.fix.status !== 'skipped') {
    sessions.push(input.fix.usage)
  }
  return sessions
}

/**
 * `tokens total: …` for the CLI Done summary, or `undefined` when this
 * invocation had no agent sessions. Missing usage does not zero the rest.
 */
export function formatRunTokenTotal(
  sessions: ReadonlyArray<TokenUsage | undefined>,
): string | undefined {
  if (sessions.length === 0) return undefined
  const present = sessions.filter((u): u is TokenUsage => u !== undefined)
  const omitted = sessions.length - present.length
  let line = `tokens total: ${formatTokensLine(sumTokenUsages(present))}`
  if (omitted > 0) {
    line += ` (${omitted} session${omitted === 1 ? '' : 's'} omitted usage)`
  }
  return line
}

export function formatBotInfo(info: BotInfo, headingLevel: 3 | 4): string {
  const hashes = '#'.repeat(headingLevel)
  return [
    `${hashes} ${BOT_INFO_HEADING}`,
    `- requested: ${info.requested}`,
    `- resolved: ${info.resolved ?? info.requested}`,
    `- agent: ${info.agent ?? NOT_REPORTED}`,
    `- run: ${info.run ?? NOT_REPORTED}`,
    `- tokens: ${formatTokensLine(info.usage)}`,
  ].join('\n')
}

/**
 * Insert or replace `### Bot info` at the start of an H2 section without
 * wiping the rest of that section. Creates the H2 when it is missing.
 */
export function upsertBotInfoInSection(
  plan: CursorPlan,
  h2Title: string,
  info: BotInfo,
): CursorPlan {
  const headingRe = new RegExp(`^## ${escapeRegExp(h2Title)}\\s*$`, 'm')
  const match = headingRe.exec(plan.body)
  const block = formatBotInfo(info, 3)

  if (!match || match.index === undefined) {
    const trimmed = plan.body.replace(/\s+$/, '')
    const sep = trimmed.length > 0 ? '\n\n' : '\n'
    return {
      ...plan,
      body: `${trimmed}${sep}## ${h2Title}\n\n${block}\n`,
    }
  }

  const headingStart = match.index
  const afterHeadingStart = headingStart + match[0].length
  const afterHeading = plan.body.slice(afterHeadingStart)
  const nextH2 = /\n## (?!#)/.exec(afterHeading)
  const inner = nextH2 ? afterHeading.slice(0, nextH2.index) : afterHeading
  const afterSection = nextH2 ? afterHeading.slice(nextH2.index) : ''
  const before = plan.body.slice(0, headingStart)

  const rest = stripBotInfoH3(inner).replace(/^\s+/, '')
  const newInner =
    rest.length > 0 ? `\n\n${block}\n\n${rest}` : `\n\n${block}\n`

  return {
    ...plan,
    body: `${before}## ${h2Title}${newInner}${afterSection}`,
  }
}

function stripBotInfoH3(inner: string): string {
  const botRe = new RegExp(
    `(^|\\n)### ${escapeRegExp(BOT_INFO_HEADING)}\\s*\\n[\\s\\S]*?(?=\\n### |$)`,
  )
  return inner.replace(botRe, (_full, lead: string) => lead)
}
